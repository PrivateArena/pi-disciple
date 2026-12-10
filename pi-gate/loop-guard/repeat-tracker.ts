/**
 * What one actor (the session's own calls, or one child run's nested calls) has already asked.
 *
 * The rule is one sentence: **a read-only call may run {@link LoopConfig.maxRepeats} times while nothing has
 * changed the world, and after that it is answered from the context instead.** Consecutive-identical is not
 * the test — the test is *same question, and no write since the last asking* — so a model that interleaves
 * other reads is still caught, and a model that re-runs a test after an edit is never caught.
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
}

export interface ActorTracker {
	seq: number;
	calls: Map<string, AskedCall>;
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
	firstCallId: string;
	lastCallId: string;
	/** True when this is the first blocked copy: the only one worth telling the human about. */
	firstBlock: boolean;
}

/**
 * Count one read-only call and say whether to block it.
 *
 * Called once per `tool_call` event, and pi runs a batch's `tool_call` handlers strictly in order before any
 * of the batch executes, so eight clones in one message arrive here as eight ordered questions: the first two
 * run, the other six are blocked without ever reaching a shell, a dialog, or the context.
 */
export function countRead(tracker: ActorTracker, key: string, callId: string, config: LoopConfig): RepeatVerdict | undefined {
	tracker.seq++;
	const window = tracker.seq;
	const seen = tracker.calls.get(key);
	if (!seen) {
		prune(tracker, window, config);
		tracker.calls.set(key, { issued: 1, ran: 1, lastSeq: window, firstCallId: callId, lastCallId: callId });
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
		return undefined;
	}
	if (seen.ran >= config.maxRepeats) {
		tracker.blocked++;
		return {
			issued: seen.issued,
			ran: seen.ran,
			ago,
			firstCallId: seen.firstCallId,
			lastCallId: seen.lastCallId,
			firstBlock: seen.issued === config.maxRepeats + 1,
		};
	}
	seen.ran++;
	return undefined;
}

/** A write (or anything that could be one): every earlier answer is now potentially stale, so none of it counts. */
export function noteWrite(tracker: ActorTracker): void {
	tracker.calls.clear();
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
