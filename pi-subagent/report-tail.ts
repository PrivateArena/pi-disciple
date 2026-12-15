/**
 * report-tail.ts — does the *last line* of a report prove the message ended before the thought did?
 *
 * A provider can close a stream in the middle of prose and call it a clean stop. pi's own vocabulary only knows
 * what the provider said: `finish_reason: "stop"` arrives, `stopReason` is `"stop"`, and `classifyReport` is right
 * to believe it — the message was not aborted, not over `max_tokens`, not an error. What it cannot know is that
 * the text stopped with a backtick on the end and a code span half-written, because a sentence about `prometheus`
 * is a perfectly ordinary thing to write, and so is one with no full stop.
 *
 * So this asks one question of the bytes, not of the protocol: **can a complete answer end here?** Only tails that
 * no well-formed report ever produce are flagged — a ``` block left open, a code span the stream stopped inside,
 * a run of hashes with nothing after them — because a false positive spends a whole extra turn on a child that
 * already answered. Everything else is a report: a line ending on a closed code span, a table row, a bare number,
 * a bullet with no full stop, a heading with a title and written siblings, a sentence that ends on a comma
 * (`FINISHED` in the test is that list).
 *
 * ## Who owns which tail
 *
 * The inference engine has its own end-of-turn guard (`fastasfuck serve/engine.cpp::ends_where`), and it is the
 * better instrument for any tail the two of them agree on: a veto there is one more token in the same stream,
 * while a cut here costs a whole new turn on the same session. So the *bets* — `,` `:` `(` `[` `{`, and a heading
 * whose siblings already have bodies — live only there, and were deliberately removed from this file. A bet that
 * survives four vetoes is not going to be settled by a fifth attempt, and `text-end-guard = off` is an operator
 * asking for no veto at all (the like-for-like and sterile runs of AGENTS §4), which a harness must not sneak back
 * in. What stays is what the server's guard cannot reach: a child pointed at a model that has no such thing
 * (`subagent.model`, `model-override.ts`), a stream a provider cut at `max_tokens` and called a stop, and the
 * residue the guard declares in `strix.cut_tail` without being able to fix.
 */

/** How a tail proves itself unfinished: only shapes no finished report has ever used. */
export type CutRule =
	/** a run of hashes with nothing after it: a heading the stream stopped writing */
	| "heading"
	/** an inline code span opened and never closed, or a ``` block the answer never closed */
	| "fence";

export interface CutEvidence {
	rule: CutRule;
	/** Enough of the end to quote back to the child that has to carry on writing it. */
	tail: string;
}

/** What gets quoted in a report header or a continuation prompt. */
export const CUT_TAIL_CHARS = 160;

/** A line that opens or closes a ``` block (with a language tag, or nothing else on it). */
const FENCE_LINE = /^\s*`{3,}/;

/**
 * Is a code span left open on this line? Not "an odd number of backticks": CommonMark closes a span with a run of
 * backticks the SAME length as the one that opened it, so a line ending in `` `` `` has one span open and not two
 * closed, and "`a` `` " is open as well. Runs are matched as they end; a run the line stopped inside is open, because
 * a report cut mid-span ends exactly there. A run of three at the head of a line is fence markup, which the caller
 * judges as a block instead - the same rule the inference engine's guard runs (fastasfuck
 * serve/output_parser.cpp), so the two do not disagree about which half of a report is missing.
 */
function spanLeftOpen(line: string): boolean {
	const open: number[] = []; // run lengths waiting for a run of the same length
	let run = 0;
	let head = true; // nothing but ticks and white space so far: a run of three here is a fence marker
	const flush = () => {
		if (!run) return;
		const len = run;
		run = 0;
		if (head && len >= 3) return; // the block's markup, not a span
		const at = open.indexOf(len);
		if (at >= 0) open.splice(at, 1); // this run closes the one of its length
		else open.push(len);
	};
	for (const ch of line) {
		if (ch === "`") {
			run++;
			continue;
		}
		flush();
		if (ch !== " " && ch !== "\t") head = false;
	}
	flush();
	return open.length > 0 || run > 0;
}

/**
 * Is this report unfinished? `undefined` means the tail is consistent with a complete answer — which is *not* a
 * claim that the answer is right, only that the text has no way of saying it was cut.
 */
export function cutTail(text: string): CutEvidence | undefined {
	const lines = text.split("\n");
	let last = -1;
	for (let i = lines.length - 1; i >= 0; i--) {
		if (lines[i].trim()) {
			last = i;
			break;
		}
	}
	if (last < 0) return undefined;
	// What the lines above the last one established: whether the answer is inside a ``` block right now. Note what
	// is *not* asked here any more — no heading siblings, no punctuation — because the length of a report is not
	// what makes a shape a shape, and a shape no report ends on needs no further proof to be chased.
	let fence = false;
	for (let i = 0; i < last; i++) if (FENCE_LINE.test(lines[i].trim())) fence = !fence;
	const line = lines[last].trim();
	const evidence = (rule: CutRule): CutEvidence => ({ rule, tail: text.trimEnd().slice(-CUT_TAIL_CHARS) });
	// The last line is counted too: it may close the block, or open one that nothing follows.
	if ((FENCE_LINE.test(line) ? !fence : fence) || (!FENCE_LINE.test(line) && spanLeftOpen(line)))
		return evidence("fence");
	// A run of hashes with nothing after it is a heading the stream stopped writing. A heading *with* a title is not,
	// however many siblings it has: that tail is the engine's to veto, at one token instead of one turn.
	return /^#{1,6}$/.test(line) ? evidence("heading") : undefined;
}

/**
 * Join a continuation to the text it continues. No separator is invented: a message that stopped at
 * ``emitted ` `` has to meet its next token directly, and one that stopped after `### 7` meets its title the same
 * way. The rescue prompt asks for exactly this — the rest of the message, not a summary of it.
 */
export function joinContinuation(head: string, continuation: string): string {
	return `${head}${continuation}`;
}
