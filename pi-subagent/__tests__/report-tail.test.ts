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
import {
	CUT_CONTINUE_MIN_CHARS,
	cutTail,
	CUT_TAIL_CHARS,
	joinContinuation,
	owesContinuation,
} from "../report-tail.ts";

describe("cutTail fires on a tail a finished report cannot produce", () => {
	it("counts a sibling heading whether or not the cut line ended with a newline", () => {
		// The stream usually writes `\n` before it reaches for the end-of-turn token, so the newline shapes are the
		// common ones — and the C++ side got them wrong at first (review on PR #71): a heading counted as a line of
		// the document must not be its own sibling.
		for (const text of ["### 6. Bridge\nNo MCP.\n\n### 7", "### 6. Bridge\nNo MCP.\n\n### 7\n", "### 6. Bridge\nNo MCP.\n\n### 7\n\n"])
			expect(cutTail(text)?.rule).toBe("heading");
	});

	it("fires on a heading cut in the middle of its hashes", () => {
		// A token-level cut: "### 13. Open Risks" with the stream stopped after the marker. No report ends on
		// hashes alone, so this needs no sibling - and the sibling test could not see it: `###` is not a heading.
		expect(cutTail("Section 12 is written and complete.\n\n###")?.rule).toBe("heading");
		expect(cutTail("Section 12 is written and complete.\n\n#\n")?.rule).toBe("heading");
		// Seven hashes is a paragraph in CommonMark, and `#tag` is a word.
		expect(cutTail("The answer is covered.\n####### x")).toBeUndefined();
		expect(cutTail("The flag is #text-end-guard")).toBeUndefined();
	});

	it("does not mistake a comment in a code block for a heading", () => {
		for (const text of ["```python\n# count users\n```\n\n# Summary", "```python\n# count users\n```\n\n# Summary\n"])
			expect(cutTail(text)).toBeUndefined();
		// A real sibling at the same level still counts.
		expect(cutTail("# A\ntext\n\n# B")?.rule).toBe("heading");
	});

	it("fires on a heading whose siblings already have bodies", () => {
		// The real one: sections 1 to 6 written, the stream closed after the seventh heading.
		// The real shape: the run's report, whose last bytes were the heading of a section it never wrote.
		expect(cutTail('### 1. Hooks\nThe vtable is complete.\n\n…`docs/rpc.md:101` states the bridge "is not MCP".\n\n### 7')?.rule).toBe("heading");
		expect(cutTail("### 1. Hooks\nA vtable.\n\n### 2. Next steps  ")?.rule).toBe("heading");
		// Trailing blank lines do not rescue it: the provider's last bytes were a heading.
		expect(cutTail("### 1. A\ntext\n\n### 2\n\n")?.rule).toBe("heading");
		// A heading is judged by its LEVEL: `## 7` after `### 6.` is still the first level-2 heading of the answer,
		// and the first of a level may be where an answer legitimately ends (`#### 18` is that shape).
		expect(cutTail("### 6. MCP\nNo MCP in core.\n\n## 7")?.rule).toBeUndefined();
	});

	it("fires on a fenced block the answer never closed", () => {
		expect(cutTail("Here is the query:\n```sql\nSELECT * FROM users")?.rule).toBe("fence");
		// The opener alone: nothing after it, and no content in the block either.
		expect(cutTail("The rule is:\n```ts")?.rule).toBe("fence");
		// Closed, with or without a language tag, and whatever the inline-span count of the last line says.
		expect(cutTail("```sql\nSELECT 1;\n```")?.rule).toBeUndefined();
		expect(cutTail("```\nSELECT 1;\n```\n\nThat is the statement.")?.rule).toBeUndefined();
		// Backticks inside a block are not inline spans: counted as a span, the last line above would flag on its
		// own odd count. A *closed* block says nothing either way, which is what this asserts.
		expect(cutTail("```\nthe guard reads `x``\n```")?.rule).toBeUndefined();
		// An open block is unfinished whatever its last line looks like.
		expect(cutTail("Whatever else looks finished\n```\ncode")?.rule).toBe("fence");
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
		expect(cutTail("print(items[")?.rule).toBe("continuation");
		expect(cutTail("call runChild(ctx, {")?.rule).toBe("continuation");
	});

	it("quotes the seam it stopped at, bounded", () => {
		const text = `### 6. MCP\ntext\n\n${"x".repeat(400)}\n\n### 7`;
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
		// A statement is a finished answer. These four were measured on the inference server the day `;` was in the
		// class: keeping it cost a stray code fence on `SELECT * FROM users;`, a `}` on `free(p);`, and twelve bare
		// semicolons on `SELECT true;` — a veto that is wrong does not merely add a token, it writes the next one.
		"SELECT * FROM users;",
		"free(p);",
		"console.log(x);",
		"return 0;",
		// A fenced block closed properly, which is three backticks on the last line and reads as an open span.
		"```sh\ngrep -c finish_reason\n```",
		// A heading in the middle of a report is not the end of one.
		"### 1. Hooks\nThe vtable is complete.",
		// The first heading of its level may be the answer itself. `#### 18` is the GSM8K format, and guarding it
		// is the regression another engine shipped (Halogen 0.18.16: "cost GSM8K-style answers").
		"Janet's daily income is $60, so it is 3 * $60 = $180\n#### 18",
		"#### -3,200",
		"## Report: the one thing that matters\nNothing else was written, and that is the answer.",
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

/**
 * The difference between "no report ends this way" and "a report usually does not end this way", and the one thing
 * it changes: whether a short report gets a turn. Measured on the short answers in the local session logs (2188 text
 * channels under the length floor, every turn the floor has ever walked past): one ended on a certain shape and it
 * was the cut below, and 1598 of the 2165 that went on to call a tool ended on a colon.
 */
describe("certain shapes, and the length a bet needs", () => {
	it("is certain about a span or a block left open, and about hashes with nothing after them", () => {
		expect(cutTail("The model kept dropping the final `")).toMatchObject({ rule: "fence", certain: true });
		expect(cutTail("A report about blocks:\n\n```ts\nconst x = 1;")).toMatchObject({ rule: "fence", certain: true });
		expect(cutTail("Everything above it is written.\n\n####")).toMatchObject({ rule: "heading", certain: true });
	});

	it("is not certain about a tail that a finished short answer really does use", () => {
		expect(cutTail("Review found real issues. Fixing them:")).toMatchObject({ rule: "continuation", certain: false });
		expect(cutTail("### 1. Method\nWritten.\n\n### 2. Result")).toMatchObject({ rule: "heading", certain: false });
	});

	it("finishes a certain tail of any length, and waits for a report on a bet", () => {
		const cut = cutTail("The model kept dropping the final `")!;
		expect(owesContinuation("The model kept dropping the final `", cut)).toBe(true);
		const bet = cutTail("Review found real issues. Fixing them:")!;
		expect(owesContinuation("Review found real issues. Fixing them:", bet)).toBe(false);
		expect(owesContinuation("x".repeat(CUT_CONTINUE_MIN_CHARS) + ", and the rest", bet)).toBe(true);
		expect(owesContinuation("A finished sentence.", undefined)).toBe(false);
	});
});

describe("a report that stops on a backtick", () => {
	// The class the operator reports as happening a lot, in the shapes the engine itself answered in.
	const long = "The rule is in the tail, the floor and the line, and the measurement is in the logs. ".repeat(4);
	const cut: Array<[string, string]> = [
		["the last character is a backtick", `${long}and the model stopped on a backtick\``],
		["a double run after two closed spans", `${long}\`ends_where\`, \`text_end_guard\`, and in \``],
		["two backticks on a line of their own", `${long}the delimiter it dropped:\n\`\``],
		["a span left open in a heading", `${long}### 4. What the \``],
		["a block opened and never closed", `${long}the example:\n\`\`\`cpp\nint x = 1;`],
	];
	const kept: Array<[string, string]> = [
		["a closed pair on a long line", `${long}the rule is in \`ends_where\` and \`text_end_guard\`.\n`],
		["a closed block as the last line", `${long}example:\n\`\`\`cpp\nint x = 1;\n\`\`\`\n`],
		["doubled and single runs, all closed", `${long}Use \`\`inline code\`\` and \`a span\` here\n`],
		["closed spans then a period", "It reads the \`line\`, the \`ticks\` and the \`fence\`.\n"],
	];
	it.each(cut)("%s is a cut", (_name, report) => {
		expect(cutTail(report)?.certain).toBe(true);
	});
	it.each(kept)("%s is finished", (_name, report) => {
		expect(cutTail(report)).toBeUndefined();
	});
});
