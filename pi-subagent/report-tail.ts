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
	/** a markdown heading at a level the answer already used, with no text under it */
	| "heading"
	/** an inline code span opened and never closed, or a ``` block the answer never closed */
	| "fence"
	/** the text ends on a character that continues a sentence: `,` `:` `(` `[` `{` */
	| "continuation";

export interface CutEvidence {
	rule: CutRule;
	/** Enough of the end to quote back to the child that has to carry on writing it. */
	tail: string;
	/**
	 * No finished report ends this way whatever its length, as opposed to an ending that usually means a cut and
	 * sometimes means a sentence (`continuation`, and a heading whose siblings have no bodies either). Decides
	 * whether the length below applies (`continueCut`).
	 */
	certain: boolean;
}

/** What gets quoted in a report header or a continuation prompt. */
export const CUT_TAIL_CHARS = 160;

/**
 * How long a report must be before a *bet* about its tail is worth a turn to finish (`pi-subagent/child.ts`,
 * `owesContinuation`). A shape no report ends on ignores this: see there.
 *
 * Labelling costs nothing and a short answer can be wrong to chase: measured against the inference server, a model
 * asked to carry on from a one-line answer that ended on a comma repeats itself, closes a structure that was never
 * open, or returns the line again. A 40-character report that stops at a comma is cheaper to re-ask for than to
 * spend a turn on — so the seam is still said out loud, and only a report with substance gets the extra turn.
 */
export const CUT_CONTINUE_MIN_CHARS = 256;

/**
 * How much text a continuation must add before it may clear a report's `cut` label (`child.ts`). A sentence is the
 * shortest thing that can finish a cut: "Done." is an answer to the prompt, not the missing body.
 */
export const RESUME_MIN_CHARS = 80;

/** A line that opens or closes a ``` block (with a language tag, or nothing else on it). */
const FENCE_LINE = /^\s*`{3,}/;

/**
 * Characters a sentence does not end on. `-` is deliberately absent: a bullet marker and a minus are not evidence.
 * Nor is `;`, which today's measurement against the inference server settled: a finished answer can be one
 * statement (`free(p);`, `SELECT * FROM users;`), and the veto that kept it open wrote a stray code fence on the end.
 */
const CONTINUATION_TAIL = /[,:([{]$/;

/** The markdown level of a `### heading` line, 1 to 6, or 0 for a line that is not one. */
function headingLevel(line: string): number {
	const match = /^#{1,6}(?=\s)/.exec(line.trim());
	return match ? match[0].length : 0;
}

/**
 * Is this report unfinished? `undefined` means the tail is consistent with a complete answer — which is *not*
 * a claim that the answer is right, only that the text has no way of saying it was cut.
 */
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
	// What the lines *above* the last one established. A cut is a claim about the document, not about a line: a
	// heading only promises text when the answer already has siblings at that level, and `#### 18` — which is how
	// every GSM8K answer ends, and which cost another engine its maths scores (Halogen 0.18.16) — has none.
	let fence = false;
	const levels = new Set<number>();
	for (let i = 0; i < last; i++) {
		const line = lines[i].trim();
		if (FENCE_LINE.test(line)) fence = !fence;
		else {
			// A line inside a block is the block's text: a `# count users` comment in a Python snippet is not a
			// heading of level 1, and counting it made any later `# ` heading look like its sibling.
			const level = fence ? 0 : headingLevel(line);
			if (level) levels.add(level);
		}
	}
	const line = lines[last].trim();
	const evidence = (rule: CutRule, certain: boolean): CutEvidence => ({
		rule,
		tail: text.trimEnd().slice(-CUT_TAIL_CHARS),
		certain,
	});
	// The last line is counted too: it may close the block, or open one that nothing follows.
	if ((FENCE_LINE.test(line) ? !fence : fence) || (!FENCE_LINE.test(line) && spanLeftOpen(line)))
		return evidence("fence", true);
	// A comma, a colon or an open bracket is not how a sentence ends (a semicolon can be: see CONTINUATION_TAIL).
	// Not certain, and measured: of the short answers in the local session logs, 1598 of 2165 that went on to call a
	// tool ended on a colon ("Fixing them:"), which is a finished intent followed by an action.
	if (CONTINUATION_TAIL.test(line)) return evidence("continuation", false);
	// A run of hashes with nothing after it is a heading the stream stopped writing, and no report ends on hashes
	// alone: unlike a whole heading line, this says nothing about what came before.
	if (/^#{1,6}$/.test(line)) return evidence("heading", true);
	const level = headingLevel(line);
	return level > 0 && levels.has(level) ? evidence("heading", false) : undefined;
}

/**
 * Is this cut worth a turn to finish?
 *
 * A shape no report ends on is worth it at any length: an answer of 29 characters that stops inside an inline code
 * span (measured, on the inference engine's own turn) is not a finished thought, and nothing about its length says
 * it is. A bet about a tail is a different trade — a one-line answer asked to continue repeats itself or closes a
 * structure that was never open — so those wait for `CUT_CONTINUE_MIN_CHARS`.
 */
export function owesContinuation(report: string, cut: CutEvidence | undefined): boolean {
	if (!cut) return false;
	return cut.certain || report.length >= CUT_CONTINUE_MIN_CHARS;
}

/**
 * Join a continuation to the text it continues. No separator is invented: a message that stopped at
 * ``emitted ` `` has to meet its next token directly, and one that stopped after `### 7` meets its title the same
 * way. The rescue prompt asks for exactly this — the rest of the message, not a summary of it.
 */
export function joinContinuation(head: string, continuation: string): string {
	return `${head}${continuation}`;
}
