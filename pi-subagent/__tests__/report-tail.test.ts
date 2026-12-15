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
 * Two shapes fire: a ``` block or an inline span the stream left open, and a run of hashes with nothing after it.
 * Both came from real turns — the main agent's own message ending `The model kept dropping the final `` `, and a
 * child's report whose last bytes were the opener of a block it never filled. Everything the module used to flag on
 * top of those (a comma, a colon, a bracket, a heading with a title and written siblings) is quiet here now, on
 * purpose: that class is the inference engine's veto, which costs a token in the same stream instead of a turn, and
 * which an operator may have switched off. See the "bets" block below and the header of `report-tail.ts`.
 */

import { describe, expect, it } from "vitest";
import { cutTail, CUT_TAIL_CHARS, joinContinuation } from "../report-tail.ts";

describe("cutTail fires on a tail a finished report cannot produce", () => {
	it("fires on a heading cut in the middle of its hashes", () => {
		// A token-level cut: "### 13. Open Risks" with the stream stopped after the marker. No report ends on
		// hashes alone, so this needs no sibling and no length — and the sibling test could not see it: `###` is
		// not a heading line, so only a rule about the shape itself catches it.
		expect(cutTail("Section 12 is written and complete.\n\n###")?.rule).toBe("heading");
		expect(cutTail("Section 12 is written and complete.\n\n#\n")?.rule).toBe("heading");
		expect(cutTail("Everything above it is written.\n\n####")).toMatchObject({ rule: "heading" });
		// Seven hashes is a paragraph in CommonMark, and `#tag` is a word.
		expect(cutTail("The answer is covered.\n####### x")).toBeUndefined();
		expect(cutTail("The flag is #text-end-guard")).toBeUndefined();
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

	it("counts a span the way CommonMark does, not by parity", () => {
		// Six backticks, an even count, one span open. This is the shape that walked past the engine's guard while
		// it was counting, and the reason the rule is a matcher (fastasfuck serve/output_parser.cpp).
		expect(cutTail("`ends_where`, `text_end_guard`, and in ``")?.rule).toBe("fence");
		// A run that closes the run of its own length, and nothing more.
		expect(cutTail("Use ``inline code`` and `a span` here")).toBeUndefined();
		// Two ticks on a line of their own: an opener, not a closed pair.
		expect(cutTail("the delimiter it dropped:\n``")?.rule).toBe("fence");
	});

	it("says nothing about empty or whitespace text", () => {
		expect(cutTail("")).toBeUndefined();
		expect(cutTail("   \n  \n")).toBeUndefined();
	});

	it("quotes the seam it stopped at, bounded", () => {
		const text = `intro\n${"x".repeat(400)}\n\nand the seam it stopped at is \`metrics`;
		const cut = cutTail(text);
		expect(cut?.rule).toBe("fence");
		expect(cut?.tail).toHaveLength(CUT_TAIL_CHARS);
		expect(cut?.tail.endsWith("is `metrics")).toBe(true);
	});
});

/**
 * The tails this module used to chase and stopped chasing, because the inference engine's end-of-turn guard owns
 * them (`fastasfuck serve/engine.cpp::ends_where`: same shapes, same 256-character floor, and a veto that costs one
 * token in the same stream rather than a whole turn here). Two reasons, both measured:
 *
 *  - a bet that survives four vetoes is not settled by a fifth attempt at it, and the veto is tried first;
 *  - `text-end-guard = off` is an operator asking for no veto, which is what the like-for-like and the sterile runs
 *    of AGENTS §4 are. A harness that re-derives the veto would put it back on.
 *
 * The misses are deliberate and they are named: on a child pointed at a model with no such guard (a hosted provider,
 * `subagent.model`, `model-override.ts`) a report may now end on a colon or on a seventh heading and be believed.
 */
describe("the bets belong to the engine's veto, not to a turn", () => {
	const BETS = [
		// A character that continues a sentence. 1598 of 2165 short answers in the local logs ended on a colon
		// before calling a tool: `Review found real issues. Fixing them:` is a finished intent followed by an action.
		"The verdict is,",
		"Two things matter:",
		"…see the note (",
		"print(items[",
		"call runChild(ctx, {",
		// A heading at a level the answer already used, with a title and written siblings: the shape this module was
		// written for, and now the engine's. The newline shapes too — a heading counted as a line of the document
		// must not be its own sibling (the same fix PR #71's review asked for).
		"### 6. Bridge\nNo MCP.\n\n### 7",
		"### 6. Bridge\nNo MCP.\n\n### 7\n",
		"### 1. Hooks\nA vtable.\n\n### 2. Next steps  ",
		"Review found real issues. Fixing them:",
		"# A\ntext\n\n# B",
		// A comment inside a closed block is not a heading, and the first of a level may end an answer.
		"```python\n# count users\n```\n\n# Summary",
		"### 6. MCP\nNo MCP in core.\n\n## 7",
	];
	for (const text of BETS) {
		it(`is quiet about: ${JSON.stringify(text.slice(-28))}`, () => {
			expect(cutTail(text)).toBeUndefined();
		});
	}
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
});

/**
 * A shape needs no length to be a shape. Measured on the short answers in the local logs — 2188 text channels
 * under the old 256-character floor, so every turn that floor ever walked past: exactly one ended on a shape no
 * report ends on, at 29 characters, and it was the cut below. The rest of the short tails were bets, and bets are
 * the block above now.
 */
describe("a shape no report ends on is chased at any length", () => {
	it("fires on the 29-character report that started this", () => {
		expect(cutTail("The model kept dropping the final `")).toMatchObject({ rule: "fence" });
		expect(cutTail("A report about blocks:\n\n```ts\nconst x = 1;")).toMatchObject({ rule: "fence" });
	});

	it("gives up nothing to a report that merely looks like the shape", () => {
		// The same sentence with the span closed is finished, and shorter is not the reason it is believed.
		expect(cutTail("The model kept dropping the final `")).not.toBeUndefined();
		expect(cutTail("The model kept dropping the final `.`")).toBeUndefined();
	});
});

describe("a report that stops on a backtick", () => {
	// The class the operator reports as happening a lot, in the shapes the engine itself answered in.
	const long = "The rule is in the tail, the floor and the line, and the measurement is in the logs. ".repeat(4);
	const cut: Array<[string, string]> = [
		["the last character is a backtick", `${long}and the model stopped on a backtick\``],
		["a run left open after two closed spans", `${long}\`ends_where\`, \`text_end_guard\`, and in \``],
		["two backticks on a line of their own", `${long}the delimiter it dropped:\n\`\``],
		["a span left open in a heading", `${long}### 4. What the \``],
		["a block opened and never closed", `${long}the example:\n\`\`\`cpp\nint x = 1;`],
	];
	const kept: Array<[string, string]> = [
		["a closed pair on a long line", `${long}the rule is in \`ends_where\` and \`text_end_guard\`.\n`],
		["a closed block as the last line", `${long}example:\n\`\`\`cpp\nint x = 1;\n\`\`\`\n`],
		["doubled and single runs, all closed", `${long}Use \`\`inline code\`\` and \`a span\` here\n`],
		["closed spans then a period", `It reads the \`line\`, the \`ticks\` and the \`fence\`.\n`],
	];
	it.each(cut)("%s is a cut", (_name, report) => {
		expect(cutTail(report)?.rule).toBe("fence");
	});
	it.each(kept)("%s is finished", (_name, report) => {
		expect(cutTail(report)).toBeUndefined();
	});
});

describe("joinContinuation", () => {
	it("joins at the seam, inventing no separator", () => {
		// The provider stopped inside a code span; a newline inserted here would be inside the span.
		expect(joinContinuation("the guard reads `parser", ".in_content()`")).toBe("the guard reads `parser.in_content()`");
		// A heading cut before its title: the continuation is the title.
		expect(joinContinuation("done.\n\n###", " 7. Hooks\nThe vtable is complete.")).toBe("done.\n\n### 7. Hooks\nThe vtable is complete.");
	});
});
