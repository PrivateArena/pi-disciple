/**
 * The wiring in `index.ts` — the only place the "allow everything" switch actually lives.
 *
 * `handle.ts` is tested against a state object it owns; the real extension builds a *fresh* `GateState`
 * per `tool_call`, so the switch survives only through the `allowAllChanged` → closure round trip. That
 * hop is what a human clicks and then judges by the next call, so it is covered here end to end.
 */

import { afterEach, describe, expect, it } from "vitest";
import type { ExtensionAPI, ExtensionContext, ToolCallEvent, ToolResultEvent } from "@earendil-works/pi-coding-agent";
import piGate from "../index.ts";
import { clearPolicyCache } from "../policy.ts";
import { gateDoc, makeFixture, writeGlobalConfig, type Fixture } from "./fixture.ts";
import { CHOICES } from "../prompt.ts";

let fixture: Fixture | undefined;

/** Dialog option indices, as the human counts them. */
const ONCE = CHOICES.indexOf("once");
const ALLOW_REASON = CHOICES.indexOf("allow_reason");
const ALL_SESSION = CHOICES.indexOf("all_session");
const ALL_TIMED = CHOICES.indexOf("all_timed");

interface StubPi {
	pi: ExtensionAPI;
	emit: (event: string, ctx: ExtensionContext, payload: object) => Promise<unknown>;
	commands: Map<string, { handler: (args: string, ctx: ExtensionContext) => Promise<void> }>;
	statuses: (string | undefined)[];
	notices: string[];
}

function stubPi(): StubPi {
	const handlers = new Map<string, Array<(event: never, ctx: ExtensionContext) => Promise<unknown>>>();
	const commands = new Map<string, { handler: (args: string, ctx: ExtensionContext) => Promise<void> }>();
	const statuses: (string | undefined)[] = [];
	const notices: string[] = [];
	const pi = {
		on: (event: string, handler: (event: never, ctx: ExtensionContext) => Promise<unknown>) => {
			handlers.set(event, [...(handlers.get(event) ?? []), handler]);
			return () => undefined;
		},
		registerFlag: () => undefined,
		getFlag: () => false,
		registerCommand: (name: string, command: { handler: (args: string, ctx: ExtensionContext) => Promise<void> }) => commands.set(name, command),
		getActiveTools: () => ["bash", "read", "edit"],
		getAllTools: () => [{ name: "bash" }, { name: "read" }, { name: "edit" }],
		setActiveTools: () => undefined,
	} as unknown as ExtensionAPI;
	return {
		pi,
		commands,
		statuses,
		notices,
		emit: async (event, ctx, payload) => {
			let result: unknown;
			for (const handler of handlers.get(event) ?? []) result = await handler(payload as never, ctx);
			return result;
		},
	};
}

function stubCtx(choice: number, log: { titles: string[] }, stub: StubPi): ExtensionContext {
	return {
		cwd: fixture?.cwd ?? "/repo",
		mode: "tui",
		hasUI: true,
		signal: new AbortController().signal,
		isProjectTrusted: () => true,
		ui: {
			select: async (title: string, options: string[]) => {
				log.titles.push(title);
				return options[choice];
			},
			input: async () => "x",
			editor: async () => undefined,
			notify: (message: string) => stub.notices.push(message),
			setStatus: (_key: string, text?: string) => stub.statuses.push(text),
		},
	} as unknown as ExtensionContext;
}

const call = (toolName: string, input: Record<string, unknown>, callId: string): ToolCallEvent =>
	({ type: "tool_call", toolCallId: callId, toolName, input }) as ToolCallEvent;

const ASK_ALL: unknown = { "*": "ask", path: { "*": "allow" }, bash: { "*": "ask" }, external_directory: "ask" };

/** Boot the real extension on a temp agent dir + project, and start one session. */
async function boot(permission: unknown = ASK_ALL, guard?: unknown, supervisor?: unknown): Promise<{ stub: StubPi; log: { titles: string[] } }> {
	fixture = makeFixture();
	const gate: Record<string, unknown> = guard === undefined && supervisor === undefined
		? gateDoc(permission).gate
		: { enabled: true, reviewLog: false, promptTimeoutMs: 0, permission };
	if (guard !== undefined) gate.guard = guard;
	if (supervisor !== undefined) gate.supervisor = supervisor;
	writeGlobalConfig(fixture, { gate });
	clearPolicyCache();
	const stub = stubPi();
	piGate(stub.pi);
	const log = { titles: [] as string[] };
	await stub.emit("session_start", stubCtx(ONCE, log, stub), { type: "session_start" });
	return { stub, log };
}

/** One gated tool call, answered with `choice`. */
async function answer(stub: StubPi, log: { titles: string[] }, choice: number, event: ToolCallEvent): Promise<unknown> {
	return stub.emit("tool_call", stubCtx(choice, log, stub), event);
}

afterEach(() => {
	fixture?.cleanup();
	fixture = undefined;
	clearPolicyCache();
});

describe("extension wiring keeps the switch it was given", () => {
	it("delivers an allow-with-reason note on that call's result, through the registered tool_result handler", async () => {
		const { stub, log } = await boot();
		expect(await answer(stub, log, ALLOW_REASON, call("bash", { command: "git commit -m x" }, "c1"))).toBeUndefined();
		expect(log.titles).toHaveLength(1);

		const result = { type: "tool_result", toolCallId: "c1", toolName: "bash", input: {}, content: [{ type: "text", text: "committed" }], isError: false } as unknown as ToolResultEvent;
		const patched = (await stub.emit("tool_result", stubCtx(ONCE, log, stub), result)) as { content?: { text?: string }[] };
		expect(patched?.content?.map((part) => part.text)).toEqual(["Allowed by user with note: x", "committed"]);

		const other = { ...result, toolCallId: "c2" } as unknown as ToolResultEvent;
		expect(await stub.emit("tool_result", stubCtx(ONCE, log, stub), other)).toBeUndefined();
	});

	it("carries allow-everything across calls, to calls that are not the one it was clicked on", async () => {
		const { stub, log } = await boot();
		await answer(stub, log, ALL_SESSION, call("bash", { command: "git commit -m x" }, "c1"));
		expect(log.titles).toHaveLength(1);
		expect(stub.notices.join("\n")).toContain("allow-everything is ON");

		for (const [id, command] of [["c2", "npm publish"], ["c3", "npx vitest run"], ["c4", "rm -rf build"], ["c5", "cat /etc/hosts"]] as const) {
			expect(await answer(stub, log, ONCE, call("bash", { command }, id))).toBeUndefined();
		}
		expect(await answer(stub, log, ONCE, call("edit", { path: "src/a.ts" }, "c6"))).toBeUndefined();
		expect(log.titles).toHaveLength(1);
		expect(stub.statuses.at(-1)).toContain("allow-everything: session");
	});

	it("silences even the gate's own config while everything is allowed, and asks again once it is off", async () => {
		const { stub, log } = await boot();
		await answer(stub, log, ALL_SESSION, call("bash", { command: "ls" }, "c1"));
		expect(log.titles).toHaveLength(1);

		for (const [id, command] of [
			["c2", `cat ${fixture?.agentDir}/settings.json`],
			["c3", `echo x > ${fixture?.agentDir}/extensions/pi-disciple/config.json`],
			["c4", `echo x > ${fixture?.cwd}/.git/hooks/pre-commit`],
			["c5", "cat /etc/hosts"],
		] as const) {
			expect(await answer(stub, log, ONCE, call("bash", { command }, id))).toBeUndefined();
		}
		expect(log.titles).toHaveLength(1);
		expect(stub.statuses.at(-1)).toContain("allow-everything: session");

		await stub.commands.get("gatec")?.handler("allow off", stubCtx(ONCE, log, stub));
		await answer(stub, log, ONCE, call("bash", { command: "git status" }, "c6"));
		expect(log.titles).toHaveLength(2);
	});

	it("never lets a protected path end the mode: one click, then a whole overnight run without a dialog", async () => {
		// The reported failure: "after Allow everything for this session, a few tool calls later the dialog
		// comes back" — a protected path forced a second dialog, whose only choices looked like the fix.
		const { stub, log } = await boot();
		await answer(stub, log, ALL_SESSION, call("bash", { command: "npm test" }, "c0"));
		expect(log.titles).toHaveLength(1);

		const calls: Array<[string, string]> = [
			["p1", `cat ${fixture?.agentDir}/extensions/pi-disciple/config.json`],
			["p2", `sed -n 1,20p ${fixture?.agentDir}/git/github.com/PrivateArena/pi-disciple/package.json`],
			["p3", "git status"],
			["p4", `find ${fixture?.agentDir}/extensions -maxdepth 2`],
			["p5", "npx vitest run"],
			["p6", `echo x > ${fixture?.agentDir}/settings.json`],
			["p7", "ls ~/.pi/agent/bin"],
			["p8", `cat ${fixture?.agentDir}/auth.json`],
		];
		for (const [id, command] of calls) {
			expect(await answer(stub, log, ONCE, call("bash", { command }, id)), command).toBeUndefined();
		}
		expect(log.titles).toHaveLength(1);
		expect(stub.notices.filter((n) => n.includes("allow-everything is ON"))).toHaveLength(1);
	});

	it("closes the timed window on its own", async () => {
		const { stub, log } = await boot();
		await answer(stub, log, ALL_TIMED, call("bash", { command: "ls" }, "c1"));
		expect(log.titles).toHaveLength(1);
		expect(await answer(stub, log, ONCE, call("bash", { command: "pwd" }, "c2"))).toBeUndefined();
		expect(log.titles).toHaveLength(1);
		expect(stub.statuses.at(-1)).toMatch(/allow-everything: \d+s/);
	});

	it("clears the switch on a new session", async () => {
		const { stub, log } = await boot();
		await answer(stub, log, ALL_SESSION, call("bash", { command: "ls" }, "c1"));
		expect(log.titles).toHaveLength(1);
		await stub.emit("session_start", stubCtx(ONCE, log, stub), { type: "session_start", reason: "new" });
		await answer(stub, log, ONCE, call("bash", { command: "pwd" }, "c2"));
		expect(log.titles).toHaveLength(2);
	});

	it("turns the switch back off from /gatec allow off", async () => {
		const { stub, log } = await boot();
		await answer(stub, log, ALL_SESSION, call("bash", { command: "ls" }, "c1"));
		expect(log.titles).toHaveLength(1);
		await stub.commands.get("gatec")?.handler("allow off", stubCtx(ONCE, log, stub));
		await answer(stub, log, ONCE, call("bash", { command: "pwd" }, "c2"));
		expect(log.titles).toHaveLength(2);
	});

	it("shows the full call in the dialog title, never a truncation marker", async () => {
		const { stub, log } = await boot();
		const command = `echo ${"p".repeat(400)} && cat pi-gate/prompt.ts && echo ${"q".repeat(400)}`;
		await answer(stub, log, ONCE, call("bash", { command }, "c1"));
		expect(log.titles[0]).toContain(command);
		expect(log.titles[0]).not.toContain("truncated");
	});
});

// ---------------------------------------------------------------------------
// the output guard, through the real wiring
// ---------------------------------------------------------------------------

const LEAK = "<tool_call>\n<\n</function>\n</tool_call>";

/** The turn a broken emission ends: an assistant message, no tool call, and the run would stop there. */
const leakedTurn = (entryId: string) => ({
	type: "turn_end",
	turnIndex: 2,
	outcome: "completed",
	toolResults: [],
	messageEntryId: entryId,
	toolResultEntryIds: [],
	entries: [],
	continue: false,
	context: { contextEntries: [], contextMessages: [], llmMessages: [], pendingMessages: [], canContinue: false },
	message: {
		role: "assistant",
		content: [{ type: "thinking", thinking: "Now I will write the file." }, { type: "text", text: LEAK }],
		api: "openai-completions",
		provider: "local",
		model: "qwen3.8-flash-next",
		stopReason: "stop",
		usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
		timestamp: 0,
	},
});

describe("the guard runs from the extension's own turn_end handler", () => {
	it("appends the reminder and asks for another turn, and says so in the footer", async () => {
		const { stub } = await boot();
		const result = (await stub.emit("turn_end", stubCtx(ONCE, { titles: [] }, stub), leakedTurn("m1"))) as {
			entries?: { type: string; customType: string; content: { text: string }[] }[];
			continue?: boolean;
		};
		expect(result.continue).toBe(true);
		expect(result.entries?.[0]?.type).toBe("custom_message");
		expect(result.entries?.[0]?.customType).toBe("pi-gate.malformed-tool-call");
		expect(result.entries?.[0]?.content[0]?.text).toMatch(/Malformed tool call/);
		expect(stub.notices.join("\n")).toMatch(/reminded the agent/);
		expect(stub.statuses.at(-1)).toMatch(/guard: 1 reminder/);
	});

	it("leaves a real answer alone, and a turn that ran tools", async () => {
		const { stub } = await boot();
		const quiet = { ...leakedTurn("m2"), message: { ...leakedTurn("m2").message, content: [{ type: "text", text: "Done: 41 tests pass." }] } };
		expect(await stub.emit("turn_end", stubCtx(ONCE, { titles: [] }, stub), quiet)).toBeUndefined();
		expect(await stub.emit("turn_end", stubCtx(ONCE, { titles: [] }, stub), { ...leakedTurn("m3"), toolResults: [{ role: "toolResult" }] })).toBeUndefined();
		expect(stub.notices.join("\n")).not.toMatch(/reminded/);
	});

	it("spends its budget and then stops, until a real tool call refills it", async () => {
		const { stub, log } = await boot(ASK_ALL, { maxReminders: 1 });
		expect(await stub.emit("turn_end", stubCtx(ONCE, log, stub), leakedTurn("a"))).toBeTruthy();
		expect(await stub.emit("turn_end", stubCtx(ONCE, log, stub), leakedTurn("b"))).toBeUndefined();
		expect(stub.notices.join("\n")).toMatch(/budget spent/);

		await answer(stub, log, ONCE, call("bash", { command: "ls" }, "c1"));
		expect(await stub.emit("turn_end", stubCtx(ONCE, log, stub), leakedTurn("c"))).toBeTruthy();
	});

	it("is switched off with the rest of the gate, and by its own key", async () => {
		const off = await boot();
		await off.stub.commands.get("gatec")?.handler("off", stubCtx(ONCE, off.log, off.stub));
		expect(await off.stub.emit("turn_end", stubCtx(ONCE, off.log, off.stub), leakedTurn("m1"))).toBeUndefined();

		const disabled = await boot(ASK_ALL, { enabled: false });
		expect(await disabled.stub.emit("turn_end", stubCtx(ONCE, disabled.log, disabled.stub), leakedTurn("m2"))).toBeUndefined();
		expect(disabled.stub.notices.join("\n")).not.toMatch(/tool call/);
	});

	it("answers /gatec guard: the state, a session action, and a rule switched off", async () => {
		const { stub, log } = await boot();
		const command = stub.commands.get("gatec")!;

		await command.handler("guard", stubCtx(ONCE, log, stub));
		await command.handler("guard notify", stubCtx(ONCE, log, stub));
		expect(await stub.emit("turn_end", stubCtx(ONCE, log, stub), leakedTurn("m1"))).toBeUndefined();
		expect(stub.notices.join("\n")).toMatch(/noticed/);

		await command.handler("guard remind", stubCtx(ONCE, log, stub));
		await command.handler("guard disable call-tag", stubCtx(ONCE, log, stub));
		await command.handler("guard disable call-fragment", stubCtx(ONCE, log, stub));
		expect(await stub.emit("turn_end", stubCtx(ONCE, log, stub), leakedTurn("m2"))).toBeUndefined();

		await command.handler("guard default", stubCtx(ONCE, log, stub));
		expect(await stub.emit("turn_end", stubCtx(ONCE, log, stub), leakedTurn("m3"))).toBeTruthy();

		await command.handler("guard disable nope", stubCtx(ONCE, log, stub));
		expect(stub.notices.join("\n")).toMatch(/no guard rule named "nope"/);
	});

	it("reports a bad guard config on the same path as every other config problem", async () => {
		const { stub, log } = await boot(ASK_ALL, { action: "yell" });
		expect(stub.notices.join("\n")).toMatch(/gate\.guard\.action/);
		expect(await stub.emit("turn_end", stubCtx(ONCE, log, stub), leakedTurn("m1"))).toBeTruthy();
	});

	it("lists the guard in /gatec status", async () => {
		const { stub, log } = await boot(ASK_ALL, { rules: [{ id: "mine", pattern: "*" }], disableRules: ["tool-name-tag"] });
		let shown = "";
		const ctx = stubCtx(ONCE, log, stub);
		ctx.ui.editor = async (_title: string, body?: string) => {
			shown = body ?? "";
			return undefined;
		};
		await stub.commands.get("gatec")?.handler("status", ctx);
		expect(shown).toMatch(/guard: remind/);
		expect(shown).toMatch(/rules: .*call-tag/);
		expect(shown).toMatch(/switched off: tool-name-tag/);
		expect(shown).toMatch(/mine \*/);
	});
});


const stalledTurn = (entryId: string, text?: string) => ({
	...leakedTurn(entryId),
	message: {
		...leakedTurn(entryId).message,
		content: [
			{ type: "thinking", thinking: "I'll inspect the current writer and then run the tests." },
			...(text === undefined ? [] : [{ type: "text", text }]),
		],
	},
});

const dualTurn = (entryId: string) => ({
	...leakedTurn(entryId),
	message: {
		...leakedTurn(entryId).message,
		content: [{ type: "thinking", thinking: "<tool_call>\n<\n</function>\n</tool_call>" }],
	},
});

describe("the supervisor runs from the extension's own turn_end handler", () => {
	it("appends a continuation for thinking without a visible answer", async () => {
		const { stub } = await boot(ASK_ALL, undefined, { checkShortText: false });
		const result = (await stub.emit("turn_end", stubCtx(ONCE, { titles: [] }, stub), stalledTurn("s1"))) as {
			entries?: { type: string; customType: string; content: { text: string }[] }[];
			continue?: boolean;
		};
		expect(result.continue).toBe(true);
		expect(result.entries?.[0]?.customType).toBe("pi-gate.supervisor-continuation");
		expect(result.entries?.[0]?.content[0]?.text).toMatch(/Continue from where it left off/);
		expect(stub.statuses.at(-1)).toMatch(/supervisor: 1 continuation/);
	});

	it("catches short narration but leaves a final summary alone", async () => {
		const { stub } = await boot(ASK_ALL, undefined, { checkThinkingOnly: false });
		const narration = (await stub.emit("turn_end", stubCtx(ONCE, { titles: [] }, stub), stalledTurn("s2", "I'll inspect src/config.ts."))) as { continue?: boolean };
		expect(narration.continue).toBe(true);
		const summary = await stub.emit("turn_end", stubCtx(ONCE, { titles: [] }, stub), stalledTurn("s3", "Done: 41 tests pass."));
		expect(summary).toBeUndefined();
	});

	it("gives the malformed-call guard precedence", async () => {
		const { stub } = await boot();
		const result = (await stub.emit("turn_end", stubCtx(ONCE, { titles: [] }, stub), leakedTurn("s4"))) as { entries?: { customType: string }[] };
		expect(result.entries?.[0]?.customType).toBe("pi-gate.malformed-tool-call");
	});

	it("answers /gatec supervisor off and remind for the session", async () => {
		const { stub, log } = await boot(ASK_ALL, undefined, { checkShortText: false });
		const command = stub.commands.get("gatec")!;
		await command.handler("supervisor off", stubCtx(ONCE, log, stub));
		expect(await stub.emit("turn_end", stubCtx(ONCE, log, stub), stalledTurn("s5"))).toBeUndefined();
		await command.handler("supervisor remind", stubCtx(ONCE, log, stub));
		const resumed = await stub.emit("turn_end", stubCtx(ONCE, log, stub), stalledTurn("s6"));
		expect(resumed).toBeTruthy();
	});

	it("does not let the supervisor override guard notify", async () => {
		const { stub, log } = await boot(ASK_ALL, { action: "notify" }, { checkShortText: false });
		const result = await stub.emit("turn_end", stubCtx(ONCE, log, stub), dualTurn("s7"));
		expect(result).toBeUndefined();
		expect(stub.notices.join("\n")).toMatch(/noticed/);
		expect(stub.notices.join("\n")).not.toMatch(/asked the agent to continue/);
	});

	it("does not let the supervisor override an exhausted guard budget", async () => {
		const { stub, log } = await boot(ASK_ALL, { maxReminders: 0 }, { checkShortText: false });
		const result = await stub.emit("turn_end", stubCtx(ONCE, log, stub), dualTurn("s8"));
		expect(result).toBeUndefined();
		expect(stub.notices.join("\n")).toMatch(/reminder budget spent/);
		expect(stub.notices.join("\n")).not.toMatch(/asked the agent to continue/);
	});
});
