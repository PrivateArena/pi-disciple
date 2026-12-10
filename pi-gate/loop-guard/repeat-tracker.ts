/**
 * What one actor (the session's own calls, or one child run's nested calls) has already asked.
 *
 * The rule is one sentence: **a read-only call may run {@link LoopConfig.maxRepeats} times while nothing has
 * changed the world, and after that it is answered from the context instead.** Consecutive-identical is not
 * the test — the test is *same question, and no write since the last asking* — so a model that interleaves
 * other reads is still caught, and a model that re-runs a test after an edit is never caught.
 *
 * One exception, and it is arithmetic rather than judgement: **a call asked again with nothing at all in
 * between gets one run, not two.** Between two back-to-back asks of the same question nothing executed, so
 * the second cannot return anything the first did not, and the only reason `maxRepeats` is above 1 is the
 * model that did not believe an answer it read several turns ago — a reason that does not apply to a clone
 * emitted in the same breath. The audit that set this number out issued 6-8 clones of one command per turn
 * for 13 turns and issued *zero* back-to-back identical calls in its 53 clean turns, so the rule costs a
 * clean run nothing.
 *
 * State is per actor on purpose: a child's greps must not make the parent's identical grep look like a
 * repeat (the child has its own context, and it is the one holding the answer), and two children must not
 * shadow each other.
 */

import type { LoopConfig } from "../config-contract/loop-section.ts";

export interface AskedCall {
	/** Times this question has been *issued* since the last write, including the one being judged. */
	issued: number;
	/** Times it was actually executed (the first `maxRepeats` of them). */
	ran: number;
	lastSeq: number;
	firstCallId: string;
	lastCallId: string;
	/** A notice already went to the human for this streak of blocks (it is reset when the call is allowed). */
	noticed: boolean;
}

export interface ActorTracker {
	seq: number;
	calls: Map<string, AskedCall>;
	/**
	 * Key of the call this actor made *immediately* before — nothing else observed between them, which is what
	 * a clone inside one assistant message looks like from here. Reset by a write, since the world did change.
	 */
	lastKey?: string;
	/** Blocked duplicates in this actor: the number that says "the guard is fighting something". */
	blocked: number;
}

/** Entries per actor before the oldest answer is dropped: a working set, not a history. */
export const CALLS_PER_ACTOR = 64;

export function createActorTracker(): ActorTracker {
	return { seq: 0, calls: new Map(), blocked: 0 };
}

export interface RepeatVerdict {
	/** What {@link AskedCall} says about the question, *after* this call was counted. */
	issued: number;
	ran: number;
	/** How many calls ago the previous asking of the same question was. */
	ago: number;
	/** True when the previous thing this actor did was ask this same question. */
	backToBack: boolean;
	firstCallId: string;
	lastCallId: string;
	/** True when this is the first blocked copy: the only one worth telling the human about. */
	firstBlock: boolean;
}

/**
 * Count one read-only call and say whether to block it.
 *
 * Called once per `tool_call` event, and pi runs a batch's `tool_call` handlers strictly in order before any
 * of the batch executes, so eight clones in one message arrive here as eight ordered questions: the first
 * runs, the other seven are blocked without ever reaching a shell, a dialog, or the context.
 */
export function countRead(tracker: ActorTracker, key: string, callId: string, config: LoopConfig): RepeatVerdict | undefined {
	tracker.seq++;
	const window = tracker.seq;
	const backToBack = tracker.lastKey === key;
	tracker.lastKey = key;
	const seen = tracker.calls.get(key);
	if (!seen) {
		prune(tracker, window, config);
		tracker.calls.set(key, { issued: 1, ran: 1, lastSeq: window, firstCallId: callId, lastCallId: callId, noticed: false });
		return undefined;
	}
	const ago = window - seen.lastSeq;
	seen.issued++;
	seen.lastSeq = window;
	seen.lastCallId = callId;
	if (ago > config.windowCalls) {
		// Out of the window: the model has looked at other things since, and this is a fresh asking, not an echo.
		seen.issued = 1;
		seen.ran = 1;
		seen.firstCallId = callId;
		seen.noticed = false;
		return undefined;
	}
	// A clone asked again with nothing in between gets the one run it can be answered from; a re-ask after
	// the model went and looked at something else keeps its full `maxRepeats`.
	const allowance = backToBack ? 1 : config.maxRepeats;
	if (seen.ran >= allowance) {
		// Counting and announcing are the caller's: a guard that is switched off still keeps this ledger
		// accurate, but it is not blocking anything, so nothing is counted as blocked and no notice is spent.
		return {
			issued: seen.issued,
			ran: seen.ran,
			ago,
			backToBack,
			firstCallId: seen.firstCallId,
			lastCallId: seen.lastCallId,
			firstBlock: !seen.noticed,
		};
	}
	seen.ran++;
	seen.noticed = false;
	return undefined;
}

/** The caller really did block this question, so the human gets told about this one and not about the next. */
export function markBlocked(tracker: ActorTracker, key: string): void {
	tracker.blocked++;
	const entry = tracker.calls.get(key);
	if (entry) entry.noticed = true;
}

/** A write (or anything that could be one): every earlier answer is now potentially stale, so none of it counts. */
export function noteWrite(tracker: ActorTracker): void {
	tracker.calls.clear();
	tracker.lastKey = undefined;
	tracker.seq++;
}

function prune(tracker: ActorTracker, window: number, config: LoopConfig): void {
	if (tracker.calls.size < CALLS_PER_ACTOR) return;
	for (const [key, entry] of tracker.calls) {
		if (window - entry.lastSeq > config.windowCalls) tracker.calls.delete(key);
	}
	while (tracker.calls.size >= CALLS_PER_ACTOR) {
		let oldest: string | undefined;
		let oldestSeq = Number.POSITIVE_INFINITY;
		for (const [key, entry] of tracker.calls) {
			if (entry.lastSeq < oldestSeq) {
				oldest = key;
				oldestSeq = entry.lastSeq;
			}
		}
		if (oldest === undefined) break;
		tracker.calls.delete(oldest);
	}
}
