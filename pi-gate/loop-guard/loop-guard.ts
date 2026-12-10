/**
 * The loop guard: the seam between a `tool_call` and the tracker that knows whether this call has already
 * been answered.
 *
 * Why this lives beside the permission gate instead of inside `pi-subagent`: every call in the session comes
 * through one `tool_call` event, the parent's own and every nested call a child makes through the parent's tool
 * pipeline (see `pi-subagent/shims.ts`). The child session loads no extensions, so anything written under
 * `pi-subagent/` would guard children only and leave the parent free to spiral — and the parent's spirals are
 * the expensive ones, because the parent is the session that keeps running after a child reports. One seam,
 * both actors.
 *
 * Why a block and not a nudge: a blocked call comes back to the model as an error tool result whose text is
 * the reason, which is the one channel a `tool_call` handler has — and it is the channel the model is already
 * reading at that moment. Nothing new has to be injected, and the reason is the note.
 */

import type { LoopConfig } from "../config-contract/loop-section.ts";
import { displaySnippet } from "../render/text.ts";
import type { ToolCallEvent, ToolCallEventResult } from "@earendil-works/pi-coding-agent";
import { callHead, classifyCall } from "./call-effect.ts";
import { callKey } from "./call-identity.ts";
import { countRead, createActorTracker, markBlocked, noteWrite, type ActorTracker } from "./repeat-tracker.ts";

/** Actors kept in memory: the session plus this many child runs, oldest dropped. */
export const ACTOR_LIMIT = 32;

export interface LoopNotice {
	/** What to block the call with. */
	result: ToolCallEventResult;
	/**
	 * One line for the human, present only on the first block of a streak: the rest of the streak belongs to
	 * the transcript, and a notification per call is the noise this guard exists to prevent.
	 */
	notice?: string;
}

export interface LoopGuardState {
	actors: Map<string, ActorTracker>;
	/** `/gatec loop off`, and it never survives a session boundary. */
	offForSession: boolean;
	blocked: number;
	/** Times the guard threw and let the call through instead. The human is told once, not per call. */
	errors: number;
	last?: { who: string; text: string; issued: number; at: number };
}

export function createLoopGuardState(): LoopGuardState {
	return { actors: new Map(), offForSession: false, blocked: 0, errors: 0 };
}

export function resetLoopGuard(state: LoopGuardState): void {
	state.actors.clear();
	state.blocked = 0;
	state.last = undefined;
}

/**
 * Forget every answer, keep the counters: something outside the `tool_call` pipeline may have changed the
 * world, and an answer held across that is a note that would tell the model something untrue. A shell the
 * human ran themselves (`!` in the prompt, a `./regen.sh` between turns) is the case this exists for.
 */
export function noteWorldChanged(state: LoopGuardState): void {
	for (const tracker of state.actors.values()) noteWrite(tracker);
}

/**
 * Who a call belongs to: the session itself, or the child run that asked for it.
 *
 * Nested call ids are `<subagent call>/<n>`, so the root of the id is the run — the same key
 * `handle.ts::subagentOwner` uses to name a child in a dialog.
 */
export function actorOf(event: ToolCallEvent): string {
	if (!event.parentToolCallId) return "session";
	return event.parentToolCallId.split("/")[0] ?? event.parentToolCallId;
}

/**
 * Judge one call. Returns a block when the call is a repeat the context can already answer, and `undefined`
 * for everything else, including every call whose effect the guard cannot prove is a read.
 *
 * The ledger is updated even when `mayBlock` is false, and that is the whole point of the parameter: a guard
 * that stops looking while it is switched off comes back to a session full of writes it never saw, and its
 * first act on being re-enabled is to refuse a genuine question with "nothing since could change the answer".
 * Watching costs a map entry; being wrong costs the model a file it cannot re-read.
 */
export function observeCall(event: ToolCallEvent, config: LoopConfig, state: LoopGuardState, mayBlock = true): LoopNotice | undefined {
	if (!config.enabled) return undefined;
	const who = actorOf(event);
	const tracker = trackerFor(state, who);
	const input = (event.input ?? {}) as Record<string, unknown>;
	if (classifyCall(event.toolName, input, config) === "write") {
		noteWrite(tracker);
		return undefined;
	}
	const key = callKey(event.toolName, input);
	const verdict = countRead(tracker, key, event.toolCallId, config);
	const allowed = mayBlock && config.enabled && !state.offForSession;
	if (!verdict || !allowed) return undefined;
	markBlocked(tracker, key);
	state.blocked++;
	const text = displaySnippet(displayText(event.toolName, input), 90);
	state.last = { who, text, issued: verdict.issued, at: Date.now() };
	return {
		result: { block: true, reason: duplicateCallText(event.toolName, input, verdict, config) },
		// Only the first block of a streak reaches the human: a spiral is one notification and then the
		// transcript, which is where the model reads it.
		...(verdict.firstBlock
			? { notice: `[gate] loop guard: blocked the ${ordinal(verdict.issued)} identical ${event.toolName} call (${text}) — the answer is already in the context. /gatec loop status, /gatec loop off` }
			: {}),
	};
}

function trackerFor(state: LoopGuardState, who: string): ActorTracker {
	const existing = state.actors.get(who);
	if (existing) {
		// Re-insert, so the map order is the recency order the eviction below trusts.
		state.actors.delete(who);
		state.actors.set(who, existing);
		return existing;
	}
	if (state.actors.size >= ACTOR_LIMIT) {
		const oldest = state.actors.keys().next();
		if (!oldest.done) state.actors.delete(oldest.value);
	}
	const tracker = createActorTracker();
	state.actors.set(who, tracker);
	return tracker;
}

/**
 * The note the model reads instead of its result.
 *
 * It is spent from the budget the guard exists to save — the note REPLACES a result, so a long note can cost
 * more than the duplicate it prevented (the shipped `terse` note is 137 bytes against a 296-byte grep
 * result, where the 359-byte first draft was not). Two things it never drops: the count, because a note that
 * reads identically every time hands a repeating model identical text to repeat on — turns 59-66 of the audit
 * that motivated this guard were byte-identical in and out — and the one move that genuinely produces a new
 * answer, which is a different question or a changed world, never an apology. No scolding, and no wording
 * that reads as a permission the model can argue with.
 */
export function duplicateCallText(toolName: string, input: Record<string, unknown>, verdict: { issued: number; ran: number }, config: LoopConfig): string {
	if (config.note === "full") {
		return (
			`Duplicate call blocked: this exact ${callWhat(toolName, input)} has run ${verdict.ran} time(s) here and nothing that could change its answer has run since, ` +
			`so it can only return text you already have. Read that result and use it. ` +
			`To get a different answer, ask a different question — change the path, the pattern, or the flags — ` +
			`or run the write that changes what this one would report.`
		);
	}
	return `Duplicate: asked ${verdict.issued}×, answered ${verdict.ran}× — nothing since could change the answer. Vary the path, pattern or flags, or change what this reads.`;
}

function callWhat(toolName: string, input: Record<string, unknown>): string {
	const head = callHead(toolName, input);
	return head === toolName.toLowerCase() ? `${toolName} call` : `\`${head}\` command`;
}

function displayText(toolName: string, input: Record<string, unknown>): string {
	const command = input.command;
	if (typeof command === "string") return command;
	const path = input.path ?? input.file ?? input.pattern ?? input.query;
	if (typeof path === "string") return `${toolName} ${path}`;
	return toolName;
}

function ordinal(n: number): string {
	if (n === 2) return "2nd";
	if (n === 3) return "3rd";
	if (n < 20) return `${n}th`;
	const last = n % 10;
	if (last === 1) return `${n}st`;
	if (last === 2) return `${n}nd`;
	if (last === 3) return `${n}rd`;
	return `${n}th`;
}

/** What `/gatec status` and `/gatec loop` say about the guard. */
export function loopStatusLines(state: LoopGuardState, config: LoopConfig): string[] {
	const off = state.offForSession ? " (off for this session: /gatec loop on puts it back)" : "";
	const lines = [
		`loop guard: ${config.enabled && !state.offForSession ? "on" : "off"}${off} · a re-ask runs ${config.maxRepeats}x while nothing changes, a clone asked back-to-back once, then it is answered from the context (${config.note} note)`,
		`blocked this session: ${state.blocked} · actors tracked: ${state.actors.size} (${[...state.actors.entries()].map(([who, t]) => `${short(who)}:${t.calls.size} asked/${t.blocked} blocked`).join(", ") || "none yet"})${state.errors ? ` · guard errors: ${state.errors} (calls let through)` : ""}`,
		state.last ? `last blocked: ${state.last.issued}(x) ${state.last.text} [${short(state.last.who)}]` : "last blocked: nothing",
	];
	if (config.readOnlyCommands.length) lines.push(`declared read-only: ${config.readOnlyCommands.join(" · ")}`);
	if (config.mutatingCommands.length) lines.push(`declared writing: ${config.mutatingCommands.join(" · ")}`);
	if (config.excludeTools.length) lines.push(`never judged tools: ${config.excludeTools.join(", ")}`);
	return lines;
}

function short(who: string): string {
	return who === "session" ? "session" : who.slice(-6);
}
