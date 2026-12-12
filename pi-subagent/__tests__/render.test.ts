import { describe, expect, it } from "vitest";
import type { Theme } from "@earendil-works/pi-coding-agent";
import type { Usage } from "@earendil-works/pi-ai";
import {
	COLLAPSED_REPORT_LINES,
	formatCallBlock,
	formatDuration,
	formatIdentityLine,
	formatReportBody,
	formatResultBlock,
	formatRunStats,
	formatStatusLine,
	formatStreamLine,
	formatTokenCount,
	renderSubagentCall,
	renderSubagentResult,
	STREAM_LINE_CHARS,
} from "../render.ts";
import { composeResult, progressDetails, uiStatus, cardFields, formatTokens, previewOf, clip, type SubagentDetails } from "../run.ts";
import type { ChildResult } from "../child.ts";

/** Plain-text theme: these tests assert the words, not the colours. */
const theme = { fg: (_color: string, text: string) => text, bold: (text: string) => text } as unknown as Theme;
const usage = (totalTokens: number) => ({ totalTokens } as Usage);

const details = (overrides: Partial<SubagentDetails> = {}): SubagentDetails => ({
	...cardFields(
		{ role: "explore", task: "survey the gate", model: "local/qwen3.8-flash-next (inherited)" },
		{ toolCalls: 3, elapsedMs: 21_000, agentId: "01abc", report: "Findings: the gate lives in pi-gate/policy.ts." },
	),
	status: "completed",
	role: "explore",
	exit: "done",
	turns: 2,
	toolCalls: 3,
	truncated: false,
	elapsedMs: 21_000,
	childSessionId: "01abc",
	childSessionFile: "/tmp/child.jsonl",
	model: "local/qwen3.8-flash-next (inherited)",
	report: "Findings: the gate lives in pi-gate/policy.ts.",
	...overrides,
});

const child = (overrides: Partial<ChildResult> = {}): ChildResult => ({
	text: "Findings: the gate lives in pi-gate/policy.ts.",
	exit: "done",
	turns: 2,
	toolCalls: 3,
	reportSource: "final",
	reminders: 0,
	...overrides,
});

describe("duration and token formatting", () => {
	it("formats sub-minute, minute and hour runs", () => {
		expect(formatDuration(21_000)).toBe("21.0s");
		expect(formatDuration(813_000)).toBe("13m 33s");
		expect(formatDuration(7_380_000)).toBe("2h 3m");
	});

	it("omits a token count the child never reported", () => {
		expect(formatTokenCount(undefined)).toBe("");
		expect(formatTokenCount(usage(0))).toBe("");
		expect(formatTokenCount(usage(4200))).toBe("4.2k token");
		expect(formatTokenCount(usage(420))).toBe("420 token");
	});

	it("builds the parenthetical only from what the run did", () => {
		expect(formatRunStats({ turns: 2, toolCalls: 1 }, usage(4200))).toBe(" (2 turns, 1 tool use, 4.2k token)");
		expect(formatRunStats({ turns: 0, toolCalls: 0 }, undefined)).toBe("");
	});

	it("puts the generation speed beside the token count, never the wall clock's", () => {
		// 240 tokens in 4 s of generating, while the run has been alive for a minute of tool calls.
		const settled = { turns: 2, toolCalls: 1, tokens: "4.2k token", generated: { outputTokens: 240, ms: 4_000 }, elapsedMs: 60_000 };
		expect(formatRunStats(settled, usage(4200))).toBe(" (2 turns, 1 tool use, 4.2k token, 60 t/s)");
		// Nothing counted yet, so nothing to print: an estimated zero is the number a reader believes.
		expect(formatRunStats({ turns: 0, toolCalls: 0, generated: { outputTokens: 4, ms: 60_000 } }, undefined)).toBe("");
	});

	it("names the share of the context window in use, which is not the bill", () => {
		// 4.2k token is what the run has paid for, prompt re-sent every turn included; ctx is how full the window is.
		const run = { turns: 2, toolCalls: 1, tokens: "4.2k token", contextUsage: { tokens: 172_000, contextWindow: 200_000, percent: 86 } };
		expect(formatRunStats(run, usage(4200))).toBe(" (2 turns, 1 tool use, 4.2k token, ctx 86%)");
		expect(formatRunStats({ turns: 2, toolCalls: 1, contextUsage: { tokens: null, contextWindow: 200_000, percent: null } }, undefined)).toBe(" (2 turns, 1 tool use)");
	});

	it("reads the child's streaming text off the channel it is arriving on", () => {
		const live = (stream: SubagentDetails["stream"]) => formatStreamLine({ ...details(), stream }, theme);
		expect(live(undefined)).toBe("");
		expect(live({ turn: 2, ms: 3_000, chars: 40, outputTokens: 10, estimated: true, channel: "thinking", tail: "so the gate is evaluated per fact" }))
			.toBe("thinking: so the gate is evaluated per fact");
		expect(
			live({ turn: 2, ms: 1_000, chars: 30, outputTokens: 8, estimated: true, channel: "toolCall", tool: "bash", tail: '{"command": "npm test"' }),
		).toBe('calling bash: {"command": "npm test"');
		expect(live({ turn: 2, ms: 1_000, chars: 30, outputTokens: 8, estimated: true, channel: "toolCall", tail: "nothing named yet" })).toBe(
			"writing a call: nothing named yet",
		);
		expect(live({ turn: 3, ms: 500, chars: 12, outputTokens: 3, estimated: true, channel: "text", tail: "Findings: the\n  gate lives here" }))
			.toBe("writing: Findings: the gate lives here");
	});

	it("keeps the newest characters of a streaming line, because the old ones proved it is alive already", () => {
		const tail = `preface ${"x".repeat(400)}`;
		const line = formatStreamLine({ ...details(), stream: { turn: 1, ms: 1, chars: 0, outputTokens: 0, estimated: true, channel: "thinking", tail } }, theme);
		// The constant bounds the whole line, label and ellipsis included, so a card can rely on it.
		expect(line.length).toBeLessThanOrEqual(STREAM_LINE_CHARS);
		expect(line.startsWith("thinking: …")).toBe(true);
	});

	it("falls back to the details' own token total, since pi hands a renderer only content and details", () => {
		expect(formatStatusLine(details(), undefined, theme)).toBe("Agent completed in 21.0s (2 turns, 3 tool uses).");
		const counted = { ...details(), tokens: formatTokens(usage(4200)) };
		expect(formatStatusLine(counted, undefined, theme)).toBe("Agent completed in 21.0s (2 turns, 3 tool uses, 4.2k token).");
	});
});

describe("the status sentence", () => {
	it("reads as a sentence when the child finished", () => {
		expect(formatStatusLine(details(), usage(4200), theme)).toBe("Agent completed in 21.0s (2 turns, 3 tool uses, 4.2k token).");
	});

	it("says what is running, and why a run stopped", () => {
		expect(formatStatusLine(details({ status: "running", exit: undefined, elapsedMs: 5000 }), undefined, theme)).toBe(
			"Agent running for 5.0s (2 turns, 3 tool uses)",
		);
		expect(formatStatusLine(details({ status: "stopped", exit: "timeout" }), undefined, theme)).toContain("Agent stopped after 21.0s (timeout)");
		expect(formatStatusLine(details({ status: "error", exit: "error", error: "429 rate limited" }), undefined, theme)).toContain(
			"Agent failed after 21.0s (2 turns, 3 tool uses): 429 rate limited",
		);
	});

	it("names the role, model, agent id and transcript", () => {
		const line = formatIdentityLine(details(), theme);
		expect(line).toContain("role: explore");
		expect(line).toContain("model: local/qwen3.8-flash-next (inherited)");
		expect(line).toContain("Agent ID: 01abc");
		expect(line).toContain("transcript: /tmp/child.jsonl");
		// A child whose level came from the role, or from the clamp, is a child that did not run like its parent.
		expect(line).not.toContain("thinking:");
		expect(formatIdentityLine(details({ thinking: "off" }), theme)).toContain("thinking: off");
		expect(formatIdentityLine(details({ thinking: 'high → xhigh (this model has no "high")' }), theme)).toContain("thinking: high → xhigh");
	});
});

describe("the report body", () => {
	const longReport = Array.from({ length: 60 }, (_, i) => `line ${i + 1}`).join("\n");

	it("shows the head collapsed and the whole report expanded, and says how much is left",
		() => {
			const collapsed = formatReportBody(details(), longReport, false, theme).split("\n");
			expect(collapsed[0]).toBe("line 1");
			expect(collapsed[COLLAPSED_REPORT_LINES - 1]).toBe("line 10");
			expect(collapsed).toHaveLength(COLLAPSED_REPORT_LINES + 1);
			expect(collapsed.at(-1)).toContain("50 more lines");

			// Expanded is the human asking for the rest, so the card prints all of it: no second clip.
			const expanded = formatReportBody(details(), longReport, true, theme).split("\n");
			expect(expanded).toHaveLength(60);
			expect(expanded.at(-1)).toBe("line 60");
			expect(expanded.join("\n")).toBe(longReport);
		},
	);

	it("adds no hint when the whole report fits", () => {
		expect(formatReportBody(details(), "one\ntwo", false, theme)).toBe("one\ntwo");
	});

	it("says so when the child returned no text", () => {
		expect(formatReportBody(details(), "   ", false, theme)).toContain("returned no text");
	});
});

describe("the result block", () => {
	it("leads with the status sentence, then identity, then the child's report", () => {
		const result = composeResult(child(), "explore", 20_000, 21_000, { task: "survey the gate", childSessionId: "01abc" });
		const rendered = formatResultBlock(result.details, result, false, theme);
		expect(rendered).toContain("Agent completed in 21.0s");
		expect(rendered).toContain("role: explore");
		expect(rendered).toContain("Agent ID: 01abc");
		expect(rendered).toContain("Findings:");
	});

	it("renders the report, not the model-facing header, in the card", () => {
		const result = composeResult(child({ text: "Answer." }), "review", 20_000, 1000);
		const rendered = formatResultBlock(result.details, result, true, theme);
		expect(rendered).not.toContain("[subagent review");
		expect(rendered).toContain("Answer.");
	});

	it("says what a running child is doing", () => {
		const running = progressDetails(
			{ turns: 1, toolCalls: 2, lastTool: "bash", elapsedMs: 8000, phase: "calling" },
			{ role: "explore", task: "survey the gate", shimTools: ["read"], nestedCalls: 2 },
		);
		const rendered = formatResultBlock(running, { content: [{ type: "text", text: "subagent running" }], details: running }, false, theme);
		expect(rendered).toContain("Agent running for 8.0s");
		expect(rendered).toContain("last call: bash");
		// The task belongs to the call block above the card, not to the status block: a running child
		// would otherwise print it twice. Frontends still get `details.task`.
		expect(rendered).not.toContain("survey the gate");
	});

	it("shows what the child is writing, and does not say it twice", () => {
		const streaming = progressDetails(
			{
				turns: 1,
				toolCalls: 1,
				lastTool: "bash",
				elapsedMs: 8_000,
				phase: "thinking",
				stream: { turn: 2, ms: 2_000, decodeMs: 2_000, chars: 400, outputTokens: 100, estimated: true, channel: "thinking", tail: "check the deps first" },
			},
			{ role: "explore", task: "survey the gate", shimTools: ["read"], nestedCalls: 1 },
		);
		const rendered = formatResultBlock(streaming, { content: [{ type: "text", text: "subagent running" }], details: streaming }, false, theme);
		expect(rendered).toContain("thinking: check the deps first");
		// The speed is on the status line, not only in `details`: a terminal has nothing else to read it from.
		expect(rendered).toContain("50 t/s");
		expect(rendered).toContain("last call: bash");
		// A call whose arguments are streaming is the same fact as `activity`; one line says it.
		const calling = progressDetails(
			{
				turns: 1,
				toolCalls: 1,
				lastTool: "bash",
				elapsedMs: 8_000,
				phase: "thinking",
				stream: { turn: 2, ms: 400, chars: 20, outputTokens: 5, estimated: true, channel: "toolCall", tool: "bash", tail: '{"command": "npm' },
			},
			{ role: "explore", task: "survey the gate", shimTools: ["read"], nestedCalls: 1 },
		);
		const second = formatResultBlock(calling, { content: [{ type: "text", text: "subagent running" }], details: calling }, false, theme);
		expect(second).toContain('calling bash: {"command": "npm');
		expect(second).not.toContain("last call: bash");
	});

	it("carries the run's speed counters, live and settled",
		() => {
			// The card divides these; `elapsedMs` and `tokens` are the wall clock and the bill, not a speed.
			const running = progressDetails(
				{ turns: 1, toolCalls: 0, elapsedMs: 8_000, phase: "thinking", generated: { outputTokens: 120, ms: 3_000 } },
				{ role: "explore", task: "survey the gate", shimTools: [], nestedCalls: 0 },
			);
			expect(running.generated).toEqual({ outputTokens: 120, ms: 3_000 });
			const settled = composeResult(
				child({ generated: { outputTokens: 200, ms: 4_000 } }),
				"review",
				20_000,
				1_000,
			);
			expect(settled.details.generated).toEqual({ outputTokens: 200, ms: 4_000 });
		});

	it("titles the call with the role, and admits when the role is not the model's",
		() => {
			// The role leads the title: it is the one part a narrow card must not lose to truncation. The
			// prompt goes under it, whole, from the first render of the call.
			expect(formatCallBlock({ role: "explore", task: "survey the gate" }, theme)).toBe("Explore\nsurvey the gate");
			expect(formatCallBlock({ role: "general-purpose", task: "fix the flaky test" }, theme)).toBe("General Purpose\nfix the flaky test");
			// pi renders this while the arguments stream in: a role that has not arrived may still arrive.
			expect(formatCallBlock({}, theme, { argsComplete: false })).toBe("Launch subagent");
			expect(formatCallBlock({ task: "survey the gate" }, theme, { argsComplete: false })).toBe("Launch subagent\nsurvey the gate");
			// Complete arguments and no role: name the role that will actually run, as the human's choice.
			expect(formatCallBlock({}, theme, { argsComplete: true, defaultRole: "explore" })).toBe("Explore (default)");
			expect(formatCallBlock({}, theme, { argsComplete: true })).toContain("(default)");
			// A frontend that renders without a context is a settled call, not a streaming one.
			expect(formatCallBlock({}, theme)).toContain("(default)");
			expect(formatCallBlock({ role: "review" }, theme)).not.toContain("default");
		});

	it("prints the whole prompt under the role, clipped never", () => {
		const long = `Read every file in pi-gate/ and describe\nhow the policy layer resolves a grant,\nthen list ${"the ones that can loop; ".repeat(60)}and say why.`;
		const block = formatCallBlock({ role: "explore", task: long }, theme);
		expect(block.startsWith("Explore\n")).toBe(true);
		expect(block).toBe(`Explore\n${long}`);
		expect(block).not.toContain("…");
		// The card's collapse is the scrollable affordance; the text itself is not cut to fit the title.
		expect(formatCallBlock({ role: "explore", task: "  short task  \n\n" }, theme)).toBe("Explore\nshort task");
	});

	it("marks a defaulted role on the identity line", () => {
		expect(formatIdentityLine(details({ roleDefaulted: true }), theme)).toContain("role: explore (default)");
		expect(formatIdentityLine(details(), theme)).not.toContain("(default)");
	});

	it("the component renders the block", () => {
		const result = composeResult(child(), "explore", 20_000, 21_000);
		const lines = renderSubagentResult(result, { expanded: false, isPartial: false }, theme).render(200).join("\n");
		expect(lines).toContain("Agent completed in 21.0s");
		expect(renderSubagentCall({ role: "explore", task: "survey" }, theme).render(200).join("\n")).toContain("Explore");
	});

	it("falls back to the raw text when there are no details", () => {
		const rendered = renderSubagentResult({ content: [{ type: "text", text: "raw" }], details: undefined }, { expanded: false, isPartial: false }, theme);
		expect(rendered.render(200).join("\n")).toContain("raw");
	});
});

describe("progress details", () => {
	it("carry a full status, not an empty object", () => {
		const update = progressDetails(
			{ turns: 4, toolCalls: 7, lastTool: "bash", elapsedMs: 9000, phase: "calling" },
			{ role: "explore", task: "survey the gate", model: "local/qwen3.8-flash-next (inherited)", shimTools: ["read", "bash"], nestedCalls: 7 },
		);
		expect(update.status).toBe("running");
		expect(update.exit).toBeUndefined();
		expect(update.role).toBe("explore");
		expect(update.activity).toBe("bash");
		expect(update.task).toBe("survey the gate");
		expect(update.model).toContain("inherited");
		expect(update.toolCalls).toBe(7);
		// A running card gets the phase: `activity` names the last tool, which is not the same question.
		expect(update.phase).toBe("calling");
		// A child that thought nothing has no thinking line, rather than an empty one to draw.
		expect(update.reasoning).toBeUndefined();
	});

	it("say what the child is doing, and where its two files are, while it still runs", () => {
		const trail = { turns: [{ turn: 3, text: "grep the policy first, then read the gate" }], truncated: false };
		const stream = { turn: 3, ms: 1_200, chars: 400, outputTokens: 100, estimated: true, channel: "thinking" as const, tail: "then read the gate" };
		const update = progressDetails(
			{
				turns: 3,
				toolCalls: 2,
				lastTool: "bash",
				elapsedMs: 8_000,
				phase: "writing",
				reasoning: trail,
				stream,
				usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 1_500, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
				contextUsage: { tokens: 96_000, contextWindow: 200_000, percent: 48 },
				childSessionFile: "/tmp/agent/sessions/subagent/child.jsonl",
				turnLogFile: "/tmp/pi-subagent/run.jsonl",
			},
			{ role: "explore", task: "survey the gate", shimTools: ["read"], nestedCalls: 2 },
		);
		expect(update.phase).toBe("writing");
		expect(update.reasoning).toEqual(trail);
		// The response in flight, so a webview card can print a speed and the child's words while they arrive.
		expect(update.stream).toEqual(stream);
		// The bill too, and the same figure pre-formatted for a frontend that prints a string: both used to appear
		// only once the run had finished.
		expect(update.usage?.totalTokens).toBe(1_500);
		expect(update.tokens).toBe("1.5k token");
		// And how full the child's window is, live: a child cannot compact, so this is the figure that says how
		// much of the run is left, and it has to arrive before the run ends to be worth anything.
		expect(update.contextUsage).toEqual({ tokens: 96_000, contextWindow: 200_000, percent: 48 });
		// The paths the settled card already shows, while the child is still writing to them.
		expect(update.childSessionFile).toBe("/tmp/agent/sessions/subagent/child.jsonl");
		expect(update.turnLogFile).toBe("/tmp/pi-subagent/run.jsonl");
	});

	it("say the child is thinking before its first tool call", () => {
		const update = progressDetails(
			{ turns: 0, toolCalls: 0, elapsedMs: 0, phase: "thinking" },
			{ role: "explore", task: "t", shimTools: [], nestedCalls: 0 },
		);
		expect(update.activity).toBe("thinking");
		expect(update.phase).toBe("thinking");
		// No debug log, no transcript yet: the fields stay absent rather than being invented as empty paths.
		expect(update.turnLogFile).toBeUndefined();
		expect(update.childSessionFile).toBeUndefined();
	});
});

describe("the frontend card contract", () => {
	it("maps every exit onto a status a frontend has a branch for", () => {
		expect(uiStatus("done")).toBe("completed");
		expect(uiStatus("aborted")).toBe("stopped");
		expect(uiStatus("timeout")).toBe("stopped");
		expect(uiStatus("maxTurns")).toBe("aborted");
		expect(uiStatus("callLimit")).toBe("aborted");
		expect(uiStatus("overflow")).toBe("aborted");
		expect(uiStatus("error")).toBe("error");
	});

	it("settles a result with the fields a card is drawn from", () => {
		const result = composeResult(child(), "explore", 20_000, 21_000, {
			task: "survey the gate",
			model: "local/qwen3.8-flash-next (inherited)",
			childSessionId: "01abc",
		});
		const card = result.details;
		expect(card.status).toBe("completed");
		expect(card.exit).toBe("done");
		expect(card.displayName).toBe("Explore");
		expect(card.subagentType).toBe("explore");
		expect(card.description).toBe("survey the gate");
		expect(card.toolUses).toBe(3);
		expect(card.durationMs).toBe(21_000);
		expect(card.agentId).toBe("01abc");
		expect(card.modelName).toContain("inherited");
		expect(card.preview).toBe("Findings: the gate lives in pi-gate/policy.ts.");
	});

	it("claims no field the run did not earn", () => {
		const running = progressDetails(
			{ turns: 0, toolCalls: 0, elapsedMs: 0, phase: "thinking" },
			{ role: "review", task: "critique", shimTools: [], nestedCalls: 0 },
		);
		expect(running.status).toBe("running");
		expect(running.displayName).toBe("Review");
		expect(running.tokens).toBe("");
		expect(running.agentId).toBeUndefined();
		expect(running.preview).toBeUndefined();
		expect(cardFields({ role: "explore", task: "t" }, { toolCalls: 1, elapsedMs: 1, usage: { totalTokens: 4200 } as Usage }).tokens).toBe("4.2k token");
	});

	it("formats and clips card rows without inflating them", () => {
		expect(formatTokens(undefined)).toBe("");
		expect(formatTokens({ totalTokens: 4200 } as Usage)).toBe("4.2k token");
		expect(formatTokens({ totalTokens: 1_500_000 } as Usage)).toBe("1.5M token");
		expect(previewOf("## Headline\nbody text", 40)).toBe("Headline");
		expect(clip("abcdefghij", 5)).toBe("abcd…");
	});
});

describe("the budget extension on the card", () => {
	it("appends what the human decided, and moves the period to the end", () => {
		const granted = details({ ceiling: { reason: "maxTurns", outcome: "granted", turns: 40, minutes: 10 } });
		expect(formatStatusLine(granted, undefined, theme)).toBe(
			"Agent completed in 21.0s (2 turns, 3 tool uses) — budget extended by the user at the turn limit: +40 turns / +10 min.",
		);
		const refused = details({ status: "aborted", exit: "maxTurns", ceiling: { reason: "maxTurns", outcome: "rejected", turns: 0, minutes: 0 } });
		expect(formatStatusLine(refused, undefined, theme)).toBe(
			"Agent stopped after 21.0s (maxTurns) (2 turns, 3 tool uses) — extension declined by the user at the turn limit.",
		);
	});

	it("says a running child is running on borrowed time", () => {
		const running = details({
			status: "running",
			exit: undefined,
			elapsedMs: 5_000,
			ceiling: { reason: "timeout", outcome: "granted", turns: 20, minutes: 5 },
		});
		expect(formatStatusLine(running, undefined, theme)).toBe(
			"Agent running for 5.0s (2 turns, 3 tool uses) — budget extended by the user at the time budget: +20 turns / +5 min",
		);
	});

	it("stays silent about budgets for an ordinary run", () => {
		expect(formatStatusLine(details(), undefined, theme)).toBe("Agent completed in 21.0s (2 turns, 3 tool uses).");
		expect(formatResultBlock(details(), { content: [{ type: "text", text: "x" }], details: details() }, true, theme)).not.toContain("budget");
	});
});
