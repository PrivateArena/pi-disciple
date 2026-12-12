/**
 * The context pool: which children may start next, and how big a context window each of them gets
 * (`subagent.parallel`, `subagent.maxConcurrent`, `subagent.poolTokens`, `subagent.minChildContextTokens`).
 *
 * The question this answers is a memory question: on a local-model machine every resident context costs
 * VRAM, and nothing detectable says how much is free — so the human states the children's share of it once
 * (`poolTokens`, e.g. 500k of a 1M machine), and every child is capped so the sum cannot pass it. The pi
 * runtime runs sibling tool calls concurrently, which means several `subagent` calls in one assistant message
 * arrive here together; each claims a slot synchronously, before its first `await`, and the wave is settled
 * once every sibling has claimed — that is what makes "split equally" mean *this message's* children rather
 * than a guess at how many are coming.
 *
 * One wave per message, settled in a `setImmediate` flush: pi calls every sibling's `execute()` in the same
 * synchronous dispatch loop, so each one's synchronous claim lands before the flush runs (microtask
 * continuations cannot interleave a synchronous loop; a timer cannot either). Children admitted in an earlier
 * wave hold a reservation in the pool until their run ends (`releaseShare`, always from a `finally`), and a
 * late child splits only what those reservations left — an equal split of the remainder, which is the honest
 * reading of "as long as they don't exceed the available free memory".
 *
 * Refused, never queued: a call past `maxConcurrent`, a second child whose role can write while one runs, and
 * a child whose share would fall under `minChildContextTokens` each get an error naming the running roster
 * and the knob that would admit them. A silent queue would make the model's one message hang on arithmetic it
 * cannot see; an error teaches the rule instead.
 */

import { hasWritableRun, runningGuards } from "./run-guard.ts";

/** The pool's shape of the config, settled by the caller that read it. */
export interface PoolLimits {
	/** `subagent.parallel`: off means one child at a time, and every window stays native. */
	enabled: boolean;
	maxConcurrent: number;
	/** `subagent.poolTokens`; 0 means no budget, which means no capping. */
	poolTokens: number;
	/** `subagent.minChildContextTokens`: below it a child is refused, not started on a useless window. */
	minChildTokens: number;
}

export interface AdmitRequest {
	/** The parent's tool call id: the reservation key, and the id `releaseShare` takes. */
	callId: string;
	writable: boolean;
	/** The context window of the model the child would run on, before any cap. `0` when no model is known. */
	modelWindow: number;
	signal?: AbortSignal;
}

interface WaveEntry {
	callId: string;
	writable: boolean;
	modelWindow: number;
	signal?: AbortSignal;
	resolve: (share: number | undefined) => void;
	reject: (error: Error) => void;
}

interface PoolState {
	/** callId → tokens reserved against the pool; released when that child's run ends. */
	reserved: Map<string, number>;
	wave: WaveEntry[];
	scheduled: boolean;
}

/**
 * On `globalThis` for the run guard's reason: a `/reload` replaces the module registry, and a reservation
 * held by a child that is still running must survive it — or the reloaded module would hand out the same
 * tokens twice.
 */
const POOL_KEY = Symbol.for("pi-subagent.pool");
type PoolStore = typeof globalThis & { [POOL_KEY]?: PoolState };

function state(): PoolState {
	let store = (globalThis as PoolStore)[POOL_KEY];
	if (!store) {
		store = { reserved: new Map(), wave: [], scheduled: false };
		(globalThis as PoolStore)[POOL_KEY] = store;
	}
	return store;
}

/** The tokens currently reserved by running children — what the next wave must fit inside. */
export function reservedTokens(): number {
	let total = 0;
	for (const tokens of state().reserved.values()) total += tokens;
	return total;
}

/**
 * Ask to start a child: resolves with the context window it should run on, or `undefined` when the pool
 * says nothing (off, or the model's own window is already smaller); rejects with the reason the call must
 * not run. The claim is synchronous — the verdict waits for the wave.
 */
export function admitChild(request: AdmitRequest, limits: PoolLimits): Promise<number | undefined> {
	const store = state();
	return new Promise<number | undefined>((resolve, reject) => {
		const entry: WaveEntry = { ...request, resolve, reject };
		const onAbort = () => {
			const index = store.wave.indexOf(entry);
			if (index >= 0) store.wave.splice(index, 1);
			reject(new Error(`pi-subagent: the call was aborted before the child could start (pool: ${describePool(limits)})`));
		};
		entry.signal?.addEventListener("abort", onAbort, { once: true });
		if (entry.signal?.aborted) onAbort();
		store.wave.push(entry);
		if (!store.scheduled) {
			store.scheduled = true;
			// The flush is a macrotask on purpose: every sibling of this message runs its synchronous claim
			// inside the current dispatch loop, and a macrotask cannot start before that loop yields.
			setImmediate(() => flush(store, limits));
		}
	});
}

/** Give up the reservation. Safe on a call that was refused, and safe to call twice. */
export function releaseShare(callId: string): void {
	state().reserved.delete(callId);
}

/** Test seam: forget the pool between runs (a child that never ends would keep its reservation). */
export function resetPool(): void {
	const store = state();
	store.reserved.clear();
	store.wave.length = 0;
	store.scheduled = false;
}

function describePool(limits: PoolLimits): string {
	return limits.poolTokens > 0 ? `pool ${limits.poolTokens - reservedTokens()} of ${limits.poolTokens} tokens free` : "no context pool configured";
}

function roster(): string {
	return runningGuards()
		.map((guard) => `${guard.role} (call ${guard.callId})`)
		.join(", ");
}

/**
 * Settle one wave: apply the concurrency cap, the one-writable rule, and the split.
 *
 * The cap and the writable rule are judged per entry, in call order, against the children already running
 * plus the ones admitted earlier in this same batch — a message whose third call would pass its cap of two
 * gets the third refused, not left to hang. The split then goes in the same order: `remaining / k` for the k
 * entries left to settle, so the children of one message hold nothing back for a sibling the cap refused
 * (its share was never subtracted), and a child whose model window is smaller than its share spends only
 * the window and leaves the surplus to the ones behind it.
 */
function flush(store: PoolState, limits: PoolLimits): void {
	store.scheduled = false;
	const batch = store.wave.splice(0, store.wave.length);
	if (!batch.length) return;

	let running = runningGuards().length;
	let writableTaken = hasWritableRun() !== undefined;
	let admitted = 0;
	let remaining = Math.max(0, limits.poolTokens - reservedTokens());
	for (let i = 0; i < batch.length; i++) {
		const entry = batch[i]!;
		const left = batch.length - i;
		if (limits.enabled && running + admitted >= limits.maxConcurrent) {
			entry.reject(
				new Error(
					`pi-subagent: at most ${limits.maxConcurrent} children at a time — running: ${roster() || "none"}. ` +
						`Issue fewer calls in one message, or raise subagent.maxConcurrent.`,
				),
			);
			continue;
		}
		if (entry.writable && writableTaken) {
			entry.reject(
				new Error(
					`pi-subagent: one writable child at a time, and one is already running or admitted in this message: ${roster() || "see the other calls"}. ` +
						`Run this task through a read-only role, or after the writable child reports.`,
				),
			);
			continue;
		}
		writableTaken = writableTaken || entry.writable;
		admitted++;
		if (limits.poolTokens <= 0) {
			entry.resolve(undefined);
			continue;
		}
		// The even split of what the already-running children left: `remaining / k` for the k entries of this
		// message still to settle. A refusal spends nothing, so its slice stays in `remaining` for the rest.
		let share = Math.floor(remaining / left);
		if (entry.modelWindow > 0) share = Math.min(share, entry.modelWindow);
		if (share < limits.minChildTokens) {
			// Not admitted: the share it would have taken stays in `remaining` for the children behind it.
			entry.reject(
				new Error(
					`pi-subagent: the context pool has ${remaining} of ${limits.poolTokens} tokens free and this child asks for at least ` +
						`${limits.minChildTokens} (${Math.ceil(remaining / left)} would be its share). Wait for the other children to report, ` +
						`raise subagent.poolTokens or subagent.minChildContextTokens, or run fewer at once.`,
				),
			);
			admitted--;
			continue;
		}
		store.reserved.set(entry.callId, share);
		remaining -= share;
		entry.resolve(share);
	}
}
