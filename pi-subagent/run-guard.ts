/**
 * The run guard: how many children may run at once, and the process-global registry that counts them
 * (plan step 15, widened for `subagent.parallel`).
 *
 * Split out of `run.ts`, which keeps re-exporting its public surface as a facade. This is the only code in
 * the extension that holds process-global mutable state — `globalThis[Symbol.for("pi-subagent.run")]`, a Map
 * keyed by the parent's tool call id — and it shares no constant with the rest of `run.ts`: the guard is about
 * *whether* a child may start, the rest of `run.ts` is about what a finished child hands back. The Map lives on
 * `globalThis`, not in the module, for the shipped reason: a `/reload` replaces the module registry but not
 * the process, and children already running must still be counted, stopped and released by their ids.
 *
 * The cap here is the last line, not the first: `context-pool.ts` settles the wave (limit, writable rule,
 * context share) before a child claims its slot, and `claimGuard` re-checks the cap against the live count so
 * a child that was admitted at the edge of a race still cannot exceed `maxConcurrent`.
 */

import type { RoleId } from "./roles.ts";

export const RUN_GUARD_KEY = Symbol.for("pi-subagent.run");

export interface RunGuard {
	callId: string;
	role: RoleId;
	/** The role came from `subagent.defaultRole`, not from the model. Only the UI cares. */
	defaulted?: boolean;
	startedAt: number;
	/** The role can reach a write tool. At most one writable child runs at a time (`subagent.parallel`). */
	writable?: boolean;
	abort: () => void;
}

type GuardStore = typeof globalThis & { [RUN_GUARD_KEY]?: Map<string, RunGuard> };

function guards(): Map<string, RunGuard> | undefined {
	return (globalThis as GuardStore)[RUN_GUARD_KEY];
}

/** Every child running right now, in the order they started. */
export function runningGuards(): RunGuard[] {
	const store = guards();
	return store ? Array.from(store.values()) : [];
}

/** The oldest running child — what a single-child world (and `/subagentc status` of one run) asks about. */
export function currentGuard(): RunGuard | undefined {
	return runningGuards()[0];
}

/** The writable child running right now, if any — the second-writable rule reads this (`subagent.parallel`). */
export function hasWritableRun(exceptCallId?: string): RunGuard | undefined {
	return runningGuards().find((guard) => guard.writable && guard.callId !== exceptCallId);
}

/**
 * Takes one slot; throws when the batch would exceed `max` or a writable child already runs.
 * The message tells the model what to do instead — waiting, or naming a read-only role.
 */
export function claimGuard(guard: RunGuard, max = 1): never | void {
	let store = guards();
	if (!store) {
		store = new Map();
		(globalThis as GuardStore)[RUN_GUARD_KEY] = store;
	}
	const running = Array.from(store.values());
	if (guard.writable) {
		const writer = running.find((other) => other.writable);
		if (writer) {
			throw new Error(
				`pi-subagent: one writable child at a time — ${writer.role} (call ${writer.callId}) is running with write tools. ` +
					`Run this task through a read-only role, or after that child reports.`,
			);
		}
	}
	if (running.length >= max) throw new Error(limitCleared(running, max));
	store.set(guard.callId, guard);
}

/** The refusal a over-limit call reads: the old single-child sentence at max 1, a roster above one. */
function limitCleared(running: RunGuard[], max: number): string {
	if (running.length === 1 && max === 1) {
		const only = running[0]!;
		return (
			`pi-subagent: one subagent at a time — ${only.role} (call ${only.callId}) has been running for ` +
			`${Math.round((Date.now() - only.startedAt) / 1000)}s. Wait for it to finish or press Esc.`
		);
	}
	const roster = running.map((guard) => `${guard.role} ${Math.round((Date.now() - guard.startedAt) / 1000)}s`).join(", ");
	return (
		`pi-subagent: at most ${max} children at a time — running: ${roster}. ` +
		`Issue fewer calls in one message, or raise subagent.maxConcurrent.`
	);
}

export function releaseGuard(callId: string): void {
	const store = guards();
	if (!store) return;
	store.delete(callId);
	if (!store.size) delete (globalThis as GuardStore)[RUN_GUARD_KEY];
}
