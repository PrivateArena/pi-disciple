/**
 * `report-tail.ts` — the detector that decides a report was stopped mid-thought, and the tails it must keep its
 * mouth shut about.
 *
 * The false-positive half is the whole test. Every firing costs a child a turn it does not need, so the rule is
 * "a complete answer cannot end this way", not "this ending looks untidy": a report that stops on a code span, a
 * table row, a bullet with no full stop or a bare sentence with no punctuation is a report, because plenty of
 * finished ones do exactly that. The accepted miss is a last line that is a well-formed sentence and was still
 * meant to continue — nothing in the bytes says so.
 *
 * The two firings at the top are the real ones, from the run this module was written for: a child's report that
 * ended after `### 7` with six sections unwritten, and the main agent's own turn ending inside an open code span.
 * Both arrived with `stopReason: "stop"`, which is why this is read off the text and not off the protocol.
 */

import { describe, expect, it } from "vitest";
import { cutTail, CUT_TAIL_CHARS, joinContinuation } from "../report-tail.ts";

describe("cutTail fires on a tail a finished report cannot produce", () => {
	it("fires on a heading with nothing under it", () => {
		expect(cutTail('…`docs/rpc.md:101` states the bridge "is not MCP".\n\n### 7')?.rule).toBe("heading");
		// A heading is a promise whatever follows the hashes, and however much trailing whitespace it kept.
		expect(cutTail("Findings below.\n## Next steps  ")?.rule).toBe("heading");
		// Trailing blank lines do not rescue it: the provider's last bytes were a heading.
		expect(cutTail("Findings:\n### 8\n\n")?.rule).toBe("heading");
		expect(cutTail("# 1")?.rule).toBe("heading");
	});

	it("fires on a code span left open", () => {
		expect(cutTail("…so the guard reads `")?.rule).toBe("fence");
		// The real cut: the model was about to name a token and the stream closed inside the span.
		expect(cutTail("the difference is `in_reasoning` or `parser.in_content")?.rule).toBe("fence");
		// An odd count is the test, not "contains a backtick": a line with two closed spans is even.
		expect(cutTail("`a` and `b` and `c")?.rule).toBe("fence");
	});

	it("fires on a character that continues a sentence", () => {
		expect(cutTail("The verdict is,")?.rule).toBe("continuation");
		expect(cutTail("Two things matter:")?.rule).toBe("continuation");
		expect(cutTail("…see the note (")?.rule).toBe("continuation");
		expect(cutTail("- the first one;")?.rule).toBe("continuation");
		expect(cutTail("call runChild(ctx, {")?.rule).toBe("continuation");
	});

	it("quotes the seam it stopped at, bounded", () => {
		const text = `${"x".repeat(400)}\n\n### 7`;
		const cut = cutTail(text);
		expect(cut?.rule).toBe("heading");
		expect(cut?.tail).toHaveLength(CUT_TAIL_CHARS);
		expect(cut?.tail.endsWith("### 7")).toBe(true);
	});
});

describe("cutTail stays quiet about a tail that merely looks untidy", () => {
	// Every one of these is how a finished report really ends. Flagging any of them would cost a turn.
	const FINISHED = [
		// Ends on a closed code span: the commonest "no full stop" ending in an engineering report.
		"The parser lives in `serve/output_parser.cpp`",
		"Verified at `engine.cpp:1671-1676`",
		// Table rows, bullets and bare figures.
		"| context | 241,405 | 470,592 |",
		"- next: run the suite",
		"Total tokens: 10126",
		// A sentence that ends on a closing mark of some kind.
		"the answer is \"no\"",
		"both `stop` and `length` are honest",
		// A dash or an ellipsis the child chose itself, not one the stream stopped on.
		"the rest is the child's own words —",
		"sections 8 to 12 …",
		// A plain sentence with no punctuation at all: nothing in these bytes says unfinished, so nothing claims it.
		"So the child never wrote the rest",
		// A fenced block closed properly, which is three backticks on the last line and reads as an open span.
		"```sh\ngrep -c finish_reason\n```",
		// A heading in the middle of a report is not the end of one.
		"### 1. Hooks\nThe vtable is complete.",
		// A path or an identifier as the last thing said.
		"report: /tmp/x.report.md",
		// A colon inside the last line, which is not the last character.
		"the guard covers: think and call",
	];
	for (const text of FINISHED) {
		it(`does not fire on: ${JSON.stringify(text.slice(-28))}`, () => {
			expect(cutTail(text)).toBeUndefined();
		});
	}

	it("says nothing about empty or whitespace text", () => {
		expect(cutTail("")).toBeUndefined();
		expect(cutTail("   \n  \n")).toBeUndefined();
	});
});

describe("joinContinuation", () => {
	it("joins at the seam, inventing no separator", () => {
		// The provider stopped inside a code span; a newline inserted here would be inside the span.
		expect(joinContinuation("the guard reads `parser", ".in_content()`")).toBe("the guard reads `parser.in_content()`");
		// A heading cut before its title: the continuation is the title.
		expect(joinContinuation("done.\n\n### 7", ". Hooks\nThe vtable is complete.")).toBe("done.\n\n### 7. Hooks\nThe vtable is complete.");
	});
});
