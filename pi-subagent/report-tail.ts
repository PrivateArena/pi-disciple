/**
 * report-tail.ts — does the *last line* of a report prove the message ended before the thought did?
 *
 * A provider can close a stream in the middle of prose and call it a clean stop. pi's own vocabulary only knows
 * what the provider said: `finish_reason: "stop"` arrives, `stopReason` is `"stop"`, and `classifyReport` is right
 * to believe it — the message was not aborted, not over `max_tokens`, not an error. What it cannot know is that
 * the text stopped after `### 7` with six sections left to write, because a heading is a perfectly ordinary thing
 * to write, and so is a sentence with no full stop.
 *
 * So this asks one question of the bytes, not of the protocol: **can a complete answer end here?** Only tails
 * that no well-formed report ever produce are flagged, because a false positive spends a whole extra turn on a
 * child that already answered. A tail that merely looks *unelegant* — a line ending on a code span, a table row,
 * a bare number, a bullet with no full stop — is a report (`FINAL_TAILS` in the test is that list).
 *
 * The complement matters too: this is the only thing that catches a provider-side early end-of-turn, because the
 * transcript, the byte budget and the card all faithfully carry a message the provider ended early. The
 * diagnosis lives in the server (`strix`'s `think_end_guard` covers the think block and a tool call, not prose);
 * what lives here is the decision not to let a parent read half a report as a whole one.
 */

/** How a tail proves itself unfinished. */
export type CutRule =
	/** the last thing written is a markdown heading, which announces text that never came */
	| "heading"
	/** an inline code span opened and never closed: ``… the guard reads `engine`` */
	| "fence"
	/** the text ends on a character that continues a sentence: `,` `:` `;` `(` `[` `{` */
	| "continuation";

export interface CutEvidence {
	rule: CutRule;
	/** Enough of the end to quote back to the child that has to carry on writing it. */
	tail: string;
}

/** What gets quoted in a report header or a continuation prompt. */
export const CUT_TAIL_CHARS = 160;

/** A code-span opener, but not a line that is nothing but a closing fence (` ``` `), which is real text. */
const FENCE_ONLY = /^\s*`{3,}\s*$/;

/** Characters a sentence does not end on. `-` is deliberately absent: a bullet marker and a minus are not evidence. */
const CONTINUATION_TAIL = /[,:;([{}]$/;

/** The tail of the answer, with the whitespace a stream might have left on it. */
function lastLine(text: string): string {
	const lines = text.split("\n");
	for (let i = lines.length - 1; i >= 0; i--) {
		const line = lines[i].trimEnd();
		if (line.trim()) return line;
	}
	return "";
}

/**
 * Is this report unfinished? `undefined` means the tail is consistent with a complete answer — which is *not*
 * a claim that the answer is right, only that the text has no way of saying it was cut.
 */
export function cutTail(text: string): CutEvidence | undefined {
	const line = lastLine(text);
	if (!line) return undefined;
	const evidence = (rule: CutRule): CutEvidence => ({ rule, tail: text.trimEnd().slice(-CUT_TAIL_CHARS) });
	// A heading is a promise: `### 7` says "a section follows". A report that finished never ends on one.
	if (/^#{1,6}\s/.test(line)) return evidence("heading");
	// An odd number of backticks on the last line means a code span opened and the stream closed inside it —
	// the same test the inference server uses for its own sentence-end check (`ends_sentence`).
	if (!FENCE_ONLY.test(line) && (line.match(/`/g)?.length ?? 0) % 2 === 1) return evidence("fence");
	// A comma, a colon or an open bracket is not how a sentence ends.
	return CONTINUATION_TAIL.test(line.trim()) ? evidence("continuation") : undefined;
}

/**
 * Join a continuation to the text it continues. No separator is invented: a message that stopped at
 * ``emitted ` `` has to meet its next token directly, and one that stopped after `### 7` meets its title the same
 * way. The rescue prompt asks for exactly this — the rest of the message, not a summary of it.
 */
export function joinContinuation(head: string, continuation: string): string {
	return `${head}${continuation}`;
}
