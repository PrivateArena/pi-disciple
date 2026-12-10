/**
 * The loop guard (`pi-gate/loop-guard/`): who it may answer from the context, who it must not touch, and the
 * one place in `index.ts` where a duplicate is stopped before it can cost a dialog or a context window.
 *
 * The case that produced it: a child run issued the same `grep -rn "per.folder…" crates/` on 13 turns in a
 * row, eight copies per turn, and every copy ran and returned the same 296 bytes. The point of these tests is
 * that the third copy never happens, and that nothing else in a run notices.
 */

import { afterEach, describe, expect, it } from "vitest";
import type { ExtensionAPI, ExtensionContext, ToolCallEvent } from "@earendil-works/pi-coding-agent";
import piGate from "../index.ts";
import { clearPolicyCache } from "../policy.ts";
import { gateDoc, makeFixture, writeGlobalConfig, type Fixture } from "./fixture.ts";
import { DEFAULT_LOOP_CONFIG, mergeLoopConfigs, parseLoopConfig } from "../config-contract/loop-section.ts";
import { callHead, classifyCall } from "../loop-guard/call-effect.ts";
import { callKey, collapseSpacing } from "../loop-guard/call-identity.ts";
import { countRead, createActorTracker, noteWrite } from "../loop-guard/repeat-tracker.ts";
import { actorOf, createLoopGuardState, observeCall } from "../loop-guard/loop-guard.ts";
import { CHOICES } from "../prompt.ts";
import type { LoopConfig } from "../config-contract/loop-section.ts";

const LOOP: LoopConfig = { ...DEFAULT_LOOP_CONFIG };

const bash = (command: string): Record<string, unknown> => ({ command });
const effect = (toolName: string, input: Record<string, unknown>, config: LoopConfig = LOOP): string => classifyCall(toolName, input, config);

afterEach(() => {
	clearPolicyCache();
});

describe("what a call does to the world", () => {
	it("calls a plain read a read", () => {
		expect(effect("read", { path: "a.rs" })).toBe("read");
		expect(effect("grep", { pattern: "x" })).toBe("read");
		expect(effect("bash", bash('grep -rn "per.folder\\|remember.*view" crates/ | head -10'))).toBe("read");
		expect(effect("bash", bash("cd /repo && git status --short"))).toBe("read");
		expect(effect("bash", bash("cat a.txt | wc -l"))).toBe("read");
		expect(effect("bash", bash("git log --oneline -5"))).toBe("read");
		expect(effect("bash", bash("cargo metadata --format-version 1"))).toBe("read");
		expect(effect("bash", bash("npm ls --depth 0"))).toBe("read");
	});

	it("calls anything that can write a write, and anything it cannot prove a write too", () => {
		expect(effect("bash", bash("git commit -m x"))).toBe("write");
		expect(effect("bash", bash("grep x crates/ > hits.txt"))).toBe("write");
		expect(effect("bash", bash("echo hi > /dev/null"))).toBe("read");
		expect(effect("bash", bash("find . -name x -delete"))).toBe("write");
		expect(effect("bash", bash("tail -f build.log"))).toBe("write");
		expect(effect("bash", bash("grep x $(ls /tmp) crates/"))).toBe("write");
		expect(effect("bash", bash("awk '{print $1}' notes.md"))).toBe("write");
		expect(effect("bash", bash("python3 -c 'print(1)'"))).toBe("write");
		expect(effect("bash", bash("sort -o out.txt in.txt"))).toBe("write");
		expect(effect("write", { path: "a.rs", content: "x" })).toBe("write");
		expect(effect("edit", { path: "a.rs" })).toBe("write");
		expect(effect("subagent", { role: "explore", task: "survey x" })).toBe("write");
		expect(effect("mcp__github__list_issues", {})).toBe("write");
	});

	it("asks the human's lists first, in both directions", () => {
		const config: LoopConfig = { ...LOOP, readOnlyCommands: ["zcodegraph *"], mutatingCommands: ["sort *"] };
		expect(effect("bash", bash("zcodegraph -a files"), config)).toBe("read");
		expect(effect("bash", bash("sort in.txt"), config)).toBe("write");
		// A declared reader is still checked for the flags that turn it into a writer.
		expect(effect("bash", bash("zcodegraph -a files -delete"), config)).toBe("read");
		// ...which is what `mutatingCommands` is for.
		const belt: LoopConfig = { ...LOOP, readOnlyCommands: ["jq *"], mutatingCommands: ["jq -w *"] };
		expect(effect("bash", bash("jq -w . a.json"), belt)).toBe("write");
		// A bare name means the command and its arguments, so it is not silently inert.
		const bare: LoopConfig = { ...LOOP, readOnlyCommands: parseLoopConfig({ readOnlyCommands: ["mytool"] }, "x", []).readOnlyCommands ?? [] };
		expect(effect("bash", bash("mytool --check"), bare)).toBe("read");
		// A tool the human excluded is never judged, and its repeats reset the ledger.
		expect(effect("bash", bash("grep x crates/"), { ...LOOP, excludeTools: ["bash"] })).toBe("write");
	});

	it("names a call by the command the human would recognise", () => {
		expect(callHead("bash", bash("cd /repo && grep -rn x crates/"))).toBe("grep");
		expect(callHead("bash", bash("git status --short"))).toBe("git status");
		expect(callHead("read", { path: "a.rs" })).toBe("read");
	});
});

describe("the identity of a call", () => {
	it("is the same question in any argument order", () => {
		expect(callKey("read", { path: "a.rs", offset: 10 })).toBe(callKey("read", { offset: 10, path: "a.rs" }));
	});

	it("is not the same question when a quoted pattern changes its spacing", () => {
		expect(collapseSpacing('grep  -rn   "a  b" crates/')).toBe('grep -rn "a  b" crates/');
		expect(callKey("bash", bash('grep "a  b" x'))).not.toBe(callKey("bash", bash('grep "a b" x')));
	});

	it("re-flows a command's layout but not a path's", () => {
		expect(callKey("bash", bash("grep  x\ncrates/"))).toBe(callKey("bash", bash("grep x crates/")));
		expect(callKey("read", { path: "a  b.rs" })).not.toBe(callKey("read", { path: "a b.rs" }));
	});
});

describe("the ledger one actor keeps", () => {
	it("runs a read maxRepeats times, then answers it from the context", () => {
		const tracker = createActorTracker();
		// The first two asking are free: they run, so there is no verdict to hand back.
		expect(countRead(tracker, "k", "c1", LOOP)).toBeUndefined();
		expect(countRead(tracker, "k", "c2", LOOP)).toBeUndefined();
		const third = countRead(tracker, "k", "c3", LOOP);
		expect(third).toMatchObject({ ran: 2, issued: 3, ago: 1, firstBlock: true });
		expect(countRead(tracker, "k", "c4", LOOP)).toMatchObject({ issued: 4, ran: 2, firstBlock: false });
	});

	it("counts interleaved reads, because a different grep between two identical ones changed nothing", () => {
		const tracker = createActorTracker();
		expect(countRead(tracker, "a", "c1", LOOP)).toBeUndefined();
		expect(countRead(tracker, "b", "c2", LOOP)).toBeUndefined();
		expect(countRead(tracker, "a", "c3", LOOP)).toBeUndefined();
		expect(countRead(tracker, "b", "c4", LOOP)).toBeUndefined();
		// `a` has now run twice with only reads in between: the third asking is answered from the context.
		expect(countRead(tracker, "a", "c5", LOOP)).toMatchObject({ ago: 2, issued: 3, ran: 2 });
	});

	it("a write retires every earlier answer", () => {
		const tracker = createActorTracker();
		countRead(tracker, "a", "c1", LOOP);
		countRead(tracker, "a", "c2", LOOP);
		expect(countRead(tracker, "a", "c3", LOOP)).toBeDefined();
		noteWrite(tracker);
		expect(countRead(tracker, "a", "c4", LOOP)).toBeUndefined();
	});

	it("out of the window is a fresh question", () => {
		const tight: LoopConfig = { ...LOOP, windowCalls: 2 };
		const tracker = createActorTracker();
		countRead(tracker, "a", "c1", tight);
		for (let i = 0; i < 5; i++) countRead(tracker, `k${i}`, `s${i}`, tight);
		expect(countRead(tracker, "a", "c9", tight)).toBeUndefined();
	});

	it("keeps a working set, not a history", () => {
		const tracker = createActorTracker();
		for (let i = 0; i < 200; i++) countRead(tracker, `k${i}`, `c${i}`, LOOP);
		expect(tracker.calls.size).toBeLessThanOrEqual(64);
	});
});

describe("observeCall", () => {
	const call = (command: string, callId: string, parent?: string): ToolCallEvent =>
		({ type: "tool_call", toolCallId: callId, toolName: "bash", input: { command }, parentToolCallId: parent }) as unknown as ToolCallEvent;
	const GREP = 'grep -rn "per.folder\\|remember.*view" crates/ | head -10';

	it("lets eight clones run twice and blocks six", () => {
		const state = createLoopGuardState();
		const blocks = Array.from({ length: 8 }, (_, i) => observeCall(call(GREP, `c${i}`), LOOP, state));
		expect(blocks.slice(0, 2)).toEqual([undefined, undefined]);
		expect(blocks.slice(2).every((b) => b?.result.block === true)).toBe(true);
		expect(blocks[2]?.notice).toContain("3rd identical bash call");
		expect(state.blocked).toBe(6);
	});

	it("tells the model what to do instead of scolding it", () => {
		const state = createLoopGuardState();
		Array.from({ length: 3 }, (_, i) => observeCall(call(GREP, `c${i}`), LOOP, state));
		const reason = String((observeCall(call(GREP, "c3"), LOOP, state)?.result as { reason?: string }).reason);
		expect(reason).toContain("Duplicate call blocked");
		expect(reason).toContain("has run 2 time(s)");
		expect(reason).toContain("change the path, the pattern, or the flags");
		expect(reason.length).toBeLessThan(480);
	});

	it("the run that started this: 13 turns × 8 clones of one grep", () => {
		// Verbatim from <agentDir>/sessions/…/subagent/2026-12-10T05-30-19-147Z_…jsonl, turns 54-66: the same
		// 157-byte command 104 times, every copy executed, each returning the same 296 bytes, +1.5k context
		// tokens per turn, until the harness's own nested-call ceiling ended the run.
		const command =
			'cd /media/jang/home/Deve/zen-man-rs && grep -rn "per.folder\\|remember.*view\\|folder.*view.*memor\\|view.*folder.*memor" crates/ | head -10';
		const state = createLoopGuardState();
		let ran = 0;
		let blocked = 0;
		let firstTurnBlocks = 0;
		let n = 0;
		for (let turn = 0; turn < 13; turn++) {
			for (let clone = 0; clone < 8; clone++) {
				n++;
				const verdict = observeCall({ type: "tool_call", toolCallId: `call_${n}`, toolName: "bash", input: { command } } as ToolCallEvent, LOOP, state);
				if (verdict) {
					blocked++;
					if (turn === 0) firstTurnBlocks++;
				} else ran++;
			}
		}
		expect(ran).toBe(2);
		expect(blocked).toBe(102);
		expect(firstTurnBlocks).toBe(6);
	});

	it("never blocks a call that could have written something", () => {
		const state = createLoopGuardState();
		const command = "cargo test 2>&1 | tail -20";
		for (let i = 0; i < 6; i++) expect(observeCall(call(command, `t${i}`), LOOP, state)).toBeUndefined();
	});

	it("a write between two identical reads buys the read another run", () => {
		const state = createLoopGuardState();
		for (let i = 0; i < 3; i++) observeCall(call(GREP, `c${i}`), LOOP, state);
		expect(observeCall(call("edit a.rs", "w1"), LOOP, state)).toBeUndefined();
		expect(observeCall(call(GREP, "c4"), LOOP, state)).toBeUndefined();
	});

	it("one child's greps are not the session's", () => {
		const state = createLoopGuardState();
		const child = (id: string) => call(GREP, id, "SUBCALL/7");
		expect(actorOf(child("a"))).toBe("SUBCALL");
		for (let i = 0; i < 2; i++) expect(observeCall(child(`c${i}`), LOOP, state)).toBeUndefined();
		// The child has now spent its two runs, so the next is blocked, and the session's own first asking is free.
		expect(observeCall(child("c3"), LOOP, state)?.result.block).toBe(true);
		expect(observeCall(call(GREP, "p1"), LOOP, state)).toBeUndefined();
		expect(state.actors.size).toBe(2);
	});
});

describe("gate.loop config", () => {
	const errors = (): string[] => [];

	it("reads its own keys and complains about someone else's", () => {
		const bag = errors();
		const parsed = parseLoopConfig({ enabled: false, maxRepeats: 4, windowCalls: 60, excludeTools: ["Task"] }, "gate.loop", bag);
		expect(parsed).toEqual({ enabled: false, maxRepeats: 4, windowCalls: 60, excludeTools: ["task"] });
		expect(bag).toEqual([]);
		const bad = errors();
		parseLoopConfig({ maxRepeats: 0 }, "gate.loop", bad);
		parseLoopConfig({ windowCalls: "many" }, "gate.loop", bad);
		expect(bad).toHaveLength(2);
	});

	it("caps the window and says so", () => {
		const bag = errors();
		const parsed = parseLoopConfig({ windowCalls: 100000 }, "gate.loop", bag);
		expect(parsed.windowCalls).toBe(512);
		expect(bag[0]).toContain("capped at 512");
	});

	it("layers: a scalar is last-file-wins, a list is added to", () => {
		const merged = mergeLoopConfigs([
			{ maxRepeats: 5, readOnlyCommands: ["zcodegraph *"] },
			{ maxRepeats: 1, readOnlyCommands: ["zworkspace *"], mutatingCommands: ["sed *"] },
		]);
		expect(merged.maxRepeats).toBe(1);
		expect(merged.readOnlyCommands).toEqual(["zcodegraph *", "zworkspace *"]);
		expect(merged.mutatingCommands).toEqual(["sed *"]);
		expect(merged.enabled).toBe(DEFAULT_LOOP_CONFIG.enabled);
	});

	it("a file that names nothing else keeps every shipped default", () => {
		expect(mergeLoopConfigs([])).toEqual(DEFAULT_LOOP_CONFIG);
		expect(mergeLoopConfigs([parseLoopConfig({ enabled: false }, "x", errors())]).enabled).toBe(false);
	});
});

// ---------------------------------------------------------------------------
// The wiring: the guard is asked before the permission pipeline is.

let fixture: Fixture | undefined;

interface StubPi {
	pi: ExtensionAPI;
	emit: (event: string, ctx: ExtensionContext, payload: object) => Promise<unknown>;
	titles: string[];
	notices: string[];
}

function stubPi(): StubPi {
	const handlers = new Map<string, Array<(event: never, ctx: ExtensionContext) => Promise<unknown>>>();
	const stub: StubPi = {
		pi: {
			on: (event: string, handler: (event: never, ctx: ExtensionContext) => Promise<unknown>) => {
				handlers.set(event, [...(handlers.get(event) ?? []), handler]);
				return () => undefined;
			},
			registerFlag: () => undefined,
			getFlag: () => false,
			registerCommand: () => undefined,
			getActiveTools: () => ["bash", "read"],
			getAllTools: () => [{ name: "bash" }, { name: "read" }],
			setActiveTools: () => undefined,
		} as unknown as ExtensionAPI,
		titles: [],
		notices: [],
		emit: async (event, ctx, payload) => {
			let result: unknown;
			for (const handler of handlers.get(event) ?? []) result = await handler(payload as never, ctx);
			return result;
		},
	};
	return stub;
}

function stubCtx(): ExtensionContext {
	return {
		cwd: fixture?.cwd ?? "/repo",
		mode: "tui",
		hasUI: true,
		signal: new AbortController().signal,
		isProjectTrusted: () => true,
		ui: {
			// Everything asks, so a dialog is proof the guard let the call through.
			select: async (title: string, options: string[]) => {
				stubPointer?.titles.push(title);
				return options[CHOICES.indexOf("once")];
			},
			notify: (message: string) => stubPointer?.notices.push(message),
			input: async () => "x",
			setStatus: () => undefined,
			editor: async () => undefined,
		},
	} as unknown as ExtensionContext;
}

let stubPointer: StubPi | undefined;

async function boot(loop: unknown): Promise<StubPi> {
	fixture = makeFixture();
	writeGlobalConfig(fixture, { gate: { ...gateDoc({ "*": "ask" }).gate, loop } });
	clearPolicyCache();
	const stub = stubPi();
	stubPointer = stub;
	piGate(stub.pi);
	await stub.emit("session_start", stubCtx(), { type: "session_start" });
	return stub;
}

const callEvent = (command: string, callId: string): ToolCallEvent => ({ type: "tool_call", toolCallId: callId, toolName: "bash", input: { command } }) as ToolCallEvent;

describe("the guard in the pipeline", () => {
	afterEach(() => {
		fixture?.cleanup();
		fixture = undefined;
		stubPointer = undefined;
	});

	it("answers the third clone without ever asking the human", async () => {
		const stub = await boot({ maxRepeats: 2 });
		const command = "grep -rn x crates/";
		expect(await stub.emit("tool_call", stubCtx(), callEvent(command, "c1"))).toBeUndefined();
		expect(await stub.emit("tool_call", stubCtx(), callEvent(command, "c2"))).toBeUndefined();
		expect(stub.titles).toHaveLength(2);
		const third = (await stub.emit("tool_call", stubCtx(), callEvent(command, "c3"))) as { block?: boolean; reason?: string };
		expect(third.block).toBe(true);
		expect(third.reason).toContain("Duplicate call blocked");
		expect(stub.titles).toHaveLength(2);
		expect(stub.notices.join("\n")).toContain("3rd identical bash call");
	});

	it("gate.loop.enabled false puts the pipeline back in charge of the same call", async () => {
		const stub = await boot({ enabled: false });
		const command = "grep -rn x crates/";
		for (const id of ["c1", "c2", "c3", "c4"]) expect(await stub.emit("tool_call", stubCtx(), callEvent(command, id))).toBeUndefined();
		expect(stub.titles).toHaveLength(4);
	});

	it("reads maxRepeats from the file", async () => {
		const stub = await boot({ maxRepeats: 1 });
		const command = "ls -la";
		expect(await stub.emit("tool_call", stubCtx(), callEvent(command, "c1"))).toBeUndefined();
		const second = (await stub.emit("tool_call", stubCtx(), callEvent(command, "c2"))) as { block?: boolean };
		expect(second.block).toBe(true);
		expect(stub.titles).toHaveLength(1);
	});
});
