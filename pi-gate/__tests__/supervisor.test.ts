import { afterEach, describe, expect, it } from "vitest";
import type { ExtensionContext, TurnEndEvent } from "@earendil-works/pi-coding-agent";

import {
	DEFAULT_SUPERVISOR_CONFIG,
	mergeSupervisorConfigs,
	parseSupervisorConfig,
	type SupervisorConfig,
	type SupervisorShortTextConfig,
} from "../schema.ts";
import { clearPolicyCache, loadPolicy, type Policy } from "../policy.ts";
import { detectSuddenStop } from "../supervisor/detection.ts";
import { type SupervisorMessageShape } from "../supervisor/message.ts";
import { createSupervisorBudget, refillSupervisorBudget } from "../supervisor/session-budget.ts";
import { superviseTurnEnd } from "../supervisor/turn-end-pipeline.ts";
import { makeFixture, writeGlobalConfig, type Fixture } from "./fixture.ts";

let fixture: Fixture | undefined;

function config(shortText: Partial<SupervisorShortTextConfig> = {}, extra: Partial<SupervisorConfig> = {}): SupervisorConfig {
	return {
		...DEFAULT_SUPERVISOR_CONFIG,
		...extra,
		shortText: { ...DEFAULT_SUPERVISOR_CONFIG.shortText, ...shortText },
		disableRules: extra.disableRules ?? [],
		rules: extra.rules ?? [],
		allowPatterns: extra.allowPatterns ?? [],
		stopReasons: extra.stopReasons ?? [...DEFAULT_SUPERVISOR_CONFIG.stopReasons],
	};
}

function shape(text = "", thinking = "", hasThinking = thinking.length > 0, hasToolCall = false): SupervisorMessageShape {
	return { text, thinking, hasThinking, hasToolCall };
}

function detect(text: string, thinking = "", shortText: Partial<SupervisorShortTextConfig> = {}, extra: Partial<SupervisorConfig> = {}) {
	return detectSuddenStop({ shape: shape(text, thinking), config: config(shortText, extra) });
}

describe("supervisor: sudden-stop detectors", () => {
	it("catches thinking that ended without a visible answer", () => {
		const hit = detect("", "I'll inspect src/config.ts and then run the tests.");
		expect(hit?.rules).toContain("thinking-only");
	});

	it("does not treat an empty message with no thinking as a sudden stop", () => {
		expect(detect("")).toBeUndefined();
	});

	it("catches short narration without requiring a thinking block", () => {
		expect(detect("I'll inspect src/config.ts.")?.rules).toContain("short-text");
	});

	it("requires narration by default, so an arbitrary short answer is left alone", () => {
		expect(detect("OK.")).toBeUndefined();
	});

	it("does not chase a short final summary", () => {
		expect(detect("Done: 41 tests pass.", "I checked the work.")).toBeUndefined();
		expect(detect("Now I have finished the task.")).toBeUndefined();
		expect(detect("Testing is complete.")).toBeUndefined();
	});

	it("does not chase short prose addressed to the human", () => {
		// Each of these opens the way a stalled turn opens but states a finished answer or a next step for the user.
		const closings = [
			"Next time, run npm test to verify.",
			"Now the loader honors both scopes.",
			"Then reload with /gatec reload.",
			"First, the gate reads the merged config.",
			"Now everything is set up correctly.",
			"Next: the header carries the byte count.",
			"Let me know if you want the docs trimmed.",
			"I'll summarize: the fix lives in config.ts.",
		];
		for (const text of closings) expect(detect(text), text).toBeUndefined();
	});

	it("vetoes a question ending on a narration-shaped message", () => {
		// "i should" is narration; the question mark says the turn ended on purpose, waiting for the human.
		expect(detect("I should rerun the probe?")).toBeUndefined();
		expect(detect("I need to rerun it, or ship?")).toBeUndefined();
	});

	it("still catches stalls written as future intent", () => {
		expect(detect("I'll inspect the current src/config.ts writer.")?.rules).toContain("short-text");
		expect(detect("I will run the tests and report.")?.rules).toContain("short-text");
		expect(detect("Let me check the wiring first.")?.rules).toContain("short-text");
		expect(detect("Reading the config file now.")?.rules).toContain("short-text");
		expect(detect("Now I need to verify the merge.")?.rules).toContain("short-text");
	});

	it("lets an explicit empty finalPatterns list disable the summary veto", () => {
		expect(detect("Now I have finished the task.", "", { finalPatterns: [] })?.rules).toContain("short-text");
	});

	it("does not chase a long answer", () => {
		expect(detect(`I'll inspect ${"the file ".repeat(40)}`, "I need to inspect the file.")).toBeUndefined();
	});

	it("can require thinking to reduce false positives", () => {
		expect(detect("I'll inspect src/config.ts.", "", { requireThinking: true })).toBeUndefined();
		expect(detect("I'll inspect src/config.ts.", "I need to inspect it.", { requireThinking: true })?.rules).toContain("short-text");
	});

	it("supports word limits and a minimum thinking length", () => {
		expect(detect("I'll inspect the file.", "", { maxChars: 0, maxWords: 3 })).toBeUndefined();
		expect(detect("I'll inspect the file.", "x", { minThinkingChars: 20 })).toBeUndefined();
	});

	it("honours disabled built-ins and custom rules", () => {
		expect(detect("", "I'll inspect it.", {}, { disableRules: ["thinking-only"] })).toBeUndefined();
		const hit = detect("A custom stopping shape.", "", {}, { rules: [{ id: "mine", pattern: "*custom stopping*", advice: "Finish the step." }] });
		expect(hit?.rules).toContain("mine");
		expect(hit?.advice).toBe("Finish the step.");
	});

	it("lets allowPatterns veto every detector", () => {
		expect(detect("I'll inspect it.", "", {}, { allowPatterns: ["*inspect*"] })).toBeUndefined();
	});
});

function turnEnd(over: Partial<TurnEndEvent> & { text?: string; thinking?: string; hasThinking?: boolean } = {}): TurnEndEvent {
	const content: unknown[] = [];
	if (over.hasThinking === true || over.thinking !== undefined) content.push({ type: "thinking", thinking: over.thinking ?? "" });
	if (over.text !== undefined) content.push({ type: "text", text: over.text });
	return {
		type: "turn_end",
		turnIndex: 3,
		outcome: "completed",
		toolResults: [],
		messageEntryId: "entry-1",
		toolResultEntryIds: [],
		entries: [],
		continue: false,
		context: { contextEntries: [], contextMessages: [], llmMessages: [], pendingMessages: [], canContinue: false },
		message: {
			role: "assistant",
			content,
			api: "openai-completions",
			provider: "local",
			model: "qwen3.8-flash-next",
			stopReason: "stop",
			usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
			timestamp: 0,
		},
		...over,
	} as unknown as TurnEndEvent;
}

function supervisorPolicy(supervisor: unknown): Policy {
	fixture = makeFixture();
	writeGlobalConfig(fixture, { gate: { enabled: true, permission: { "*": "allow" }, supervisor } });
	clearPolicyCache();
	return loadPolicy(fixture.cwd, true, fixture.agentDir);
}

function context(notices: string[]): ExtensionContext {
	return {
		cwd: fixture?.cwd ?? "/repo",
		mode: "tui",
		hasUI: true,
		signal: new AbortController().signal,
		isProjectTrusted: () => true,
		ui: { notify: (message: string) => notices.push(message), setStatus: () => undefined, select: async () => undefined, editor: async () => undefined },
	} as unknown as ExtensionContext;
}

function run(policy: Policy, event: TurnEndEvent, budget = createSupervisorBudget()) {
	const notices: string[] = [];
	const logged: unknown[] = [];
	const result = superviseTurnEnd(event, context(notices), { policy, budget }, {
		supervisorLog: async (_path: string, entry: unknown) => void logged.push(entry),
		logPath: () => "/tmp/supervisor.jsonl",
	});
	return { result, notices, logged, budget };
}

describe("supervisor: turn_end pipeline", () => {
	afterEach(() => {
		fixture?.cleanup();
		fixture = undefined;
		clearPolicyCache();
	});

	it("appends the configured continuation and asks for another turn", () => {
		const policy = supervisorPolicy({ checkShortText: false, prompt: "Continue the unfinished task." });
		const { result, logged, budget } = run(policy, turnEnd({ thinking: "I'll inspect the file." }));
		expect(result?.continue).toBe(true);
		expect(result?.entries?.[0]).toMatchObject({ type: "custom_message", customType: "pi-gate.supervisor-continuation", display: true });
		expect(JSON.stringify(result?.entries?.[0])).toContain("Continue the unfinished task.");
		expect(budget.continuations).toBe(1);
		expect(logged).toHaveLength(1);
	});

	it("does not remind the same message twice", () => {
		const policy = supervisorPolicy({ checkShortText: false });
		const budget = createSupervisorBudget();
		expect(run(policy, turnEnd({ thinking: "I'll inspect it." }), budget).result?.continue).toBe(true);
		expect(run(policy, turnEnd({ thinking: "I'll inspect it." }), budget).result).toBeUndefined();
	});

	it("spends its budget and is refilled by a real tool call", () => {
		const policy = supervisorPolicy({ checkShortText: false, maxContinuations: 1 });
		const budget = createSupervisorBudget();
		expect(run(policy, turnEnd({ thinking: "I'll inspect it.", messageEntryId: "one" }), budget).result?.continue).toBe(true);
		const spent = run(policy, turnEnd({ thinking: "I'll inspect it.", messageEntryId: "two" }), budget);
		expect(spent.result).toBeUndefined();
		expect(spent.logged[0]).toMatchObject({ action: "budget-spent" });
		expect(spent.notices.join("\n")).not.toMatch(/asked the agent to continue/);
		expect(spent.notices.join("\n")).toMatch(/budget spent/);
		refillSupervisorBudget(budget);
		expect(run(policy, turnEnd({ thinking: "I'll inspect it.", messageEntryId: "three" }), budget).result?.continue).toBe(true);
	});

	it("notify reports without continuing and off disables detection", () => {
		const policy = supervisorPolicy({ checkShortText: false, action: "notify" });
		const notified = run(policy, turnEnd({ thinking: "I'll inspect it." }));
		expect(notified.result).toBeUndefined();
		expect(notified.logged[0]).toMatchObject({ action: "notify", kind: "sudden-stop" });
		const off = run(supervisorPolicy({ checkShortText: false, enabled: false }), turnEnd({ thinking: "I'll inspect it." }));
		expect(off.result).toBeUndefined();
		expect(off.logged).toHaveLength(0);
	});

	it("skips tool results, aborts, other stop reasons, and pending messages", () => {
		const policy = supervisorPolicy({ checkShortText: false });
		expect(run(policy, turnEnd({ thinking: "I'll inspect it.", toolResults: [{}] as never })).result).toBeUndefined();
		expect(run(policy, turnEnd({ thinking: "I'll inspect it.", outcome: "aborted" })).result).toBeUndefined();
		expect(run(policy, turnEnd({ thinking: "I'll inspect it.", message: { ...turnEnd().message, stopReason: "toolUse" } as never })).result).toBeUndefined();
		const pending = turnEnd({ thinking: "I'll inspect it." });
		pending.context = { ...pending.context, pendingMessages: [{} as never], canContinue: true };
		expect(run(policy, pending).result).toBeUndefined();
	});

	it("preserves non-continuation boundary drafts", () => {
		const policy = supervisorPolicy({ checkShortText: false });
		const result = run(policy, turnEnd({ thinking: "I'll inspect it.", entries: [{ type: "custom" }] as never })).result;
		expect(result?.continue).toBe(true);
		expect(result?.entries).toHaveLength(2);
	});
});

describe("supervisor: config", () => {
	it("parses written keys only and accepts the continue action alias", () => {
		const errors: string[] = [];
		const parsed = parseSupervisorConfig({ action: "continue", maxContinuations: 4, shortText: { maxChars: 90 } }, "test", errors);
		expect(errors).toEqual([]);
		expect(parsed).toEqual({ action: "remind", maxContinuations: 4, shortText: { maxChars: 90 } });
	});

	it("reports bad values without discarding valid keys", () => {
		const errors: string[] = [];
		const parsed = parseSupervisorConfig({ enabled: "yes", maxContinuations: -1, prompt: "", stopReasons: "stop" }, "test", errors);
		expect(parsed.enabled).toBeUndefined();
		expect(parsed.maxContinuations).toBeUndefined();
		expect(parsed.prompt).toBeUndefined();
		expect(parsed.stopReasons).toBeUndefined();
		expect(errors).toHaveLength(4);
	});

	it("does not turn invalid list entries into explicit empty safety lists", () => {
		const errors: string[] = [];
		const parsed = parseSupervisorConfig({ stopReasons: [null], shortText: { finalPatterns: [null] } }, "test", errors);
		expect(parsed.stopReasons).toBeUndefined();
		expect(parsed.shortText?.finalPatterns).toBeUndefined();
		expect(errors).toHaveLength(2);
		const merged = mergeSupervisorConfigs([{ stopReasons: ["stop"] }, parsed]);
		expect(merged.stopReasons).toEqual(["stop"]);
	});

	it("keeps explicit empty lists and merges layers with later scalar wins", () => {
		const merged = mergeSupervisorConfigs([
			{ maxContinuations: 3, allowPatterns: ["*global*"], stopReasons: ["stop"] },
			{ maxContinuations: 1, allowPatterns: ["*project*"], stopReasons: [], shortText: { maxChars: 80 } },
		]);
		expect(merged.maxContinuations).toBe(1);
		expect(merged.allowPatterns).toEqual(["*global*", "*project*"]);
		expect(merged.stopReasons).toEqual([]);
		expect(merged.shortText.maxChars).toBe(80);
	});
});
