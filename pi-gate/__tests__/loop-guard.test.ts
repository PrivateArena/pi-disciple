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
	it("runs a re-ask maxRepeats times when the model looked at something else between them", () => {
		const tracker = createActorTracker();
		expect(countRead(tracker, "k", "c1", LOOP)).toBeUndefined();
		expect(countRead(tracker, "other", "x", LOOP)).toBeUndefined();
		// Not back-to-back: the model went and read something, so asking again is a reasonable thing to do.
		expect(countRead(tracker, "k", "c2", LOOP)).toBeUndefined();
		const third = countRead(tracker, "k", "c3", LOOP);
		expect(third).toMatchObject({ ran: 2, issued: 3, ago: 1, backToBack: true, firstBlock: true });
		expect(countRead(tracker, "k", "c4", LOOP)).toMatchObject({ issued: 4, ran: 2, firstBlock: false });
	});

	it("gives a clone asked with nothing in between the one run it can be answered from", () => {
		const tracker = createActorTracker();
		expect(countRead(tracker, "k", "c1", LOOP)).toBeUndefined();
		const second = countRead(tracker, "k", "c2", LOOP);
		// The allowance for this asking is 1, so `ran` stays at 1: the note the model reads says so.
		expect(second).toMatchObject({ ran: 1, issued: 2, ago: 1, backToBack: true, firstBlock: true });
		expect(countRead(tracker, "k", "c3", LOOP)).toMatchObject({ ran: 1, issued: 3, firstBlock: false });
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
		countRead(tracker, "z", "c1b", LOOP);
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

	it("lets eight clones run once and blocks seven", () => {
		const state = createLoopGuardState();
		const blocks = Array.from({ length: 8 }, (_, i) => observeCall(call(GREP, `c${i}`), LOOP, state));
		expect(blocks.slice(0, 1)).toEqual([undefined]);
		expect(blocks.slice(1).every((b) => b?.result.block === true)).toBe(true);
		expect(blocks[1]?.notice).toContain("2nd identical bash call");
		expect(state.blocked).toBe(7);
	});

	it("tells the model what to do in less space than the result it replaced", () => {
		const state = createLoopGuardState();
		observeCall(call(GREP, "c0"), LOOP, state);
		const reason = String((observeCall(call(GREP, "c1"), LOOP, state)?.result as { reason?: string }).reason);
		expect(reason).toContain("asked 2×, answered 1×");
		expect(reason).toContain("Vary the path, pattern or flags");
		// The note pays for itself against the 296-byte result of the grep that started this guard: a note
		// longer than the answer it suppresses is a guard that costs context instead of saving it.
		expect(reason.length).toBeLessThan(296);
	});

	it("explains itself when asked to, at gate.loop.note: full", () => {
		const state = createLoopGuardState();
		const talk = { ...LOOP, note: "full" as const };
		observeCall(call(GREP, "c0"), talk, state);
		const reason = String((observeCall(call(GREP, "c1"), talk, state)?.result as { reason?: string }).reason);
		expect(reason).toContain("Duplicate call blocked");
		expect(reason).toContain("has run 1 time(s)");
		expect(reason).toContain("change the path, the pattern, or the flags");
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
		// 103 of the 104 asking were the same question with nothing in between: one execution, one 296-byte
		// result in the context, and the 146-byte note from then on.
		expect(ran).toBe(1);
		expect(blocked).toBe(103);
		expect(firstTurnBlocks).toBe(7);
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
		expect(observeCall(child("c0"), LOOP, state)).toBeUndefined();
		expect(observeCall(call("grep somethingelse crates/", "o1", "SUBCALL/7"), LOOP, state)).toBeUndefined();
		expect(observeCall(child("c1"), LOOP, state)).toBeUndefined();
		// The child has now spent its two runs, so the next is blocked, and the session's own first asking is free.
		expect(observeCall(child("c2"), LOOP, state)?.result.block).toBe(true);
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

	it("accepts a note style and refuses one it does not have", () => {
		expect(parseLoopConfig({ note: "full" }, "gate.loop", errors()).note).toBe("full");
		const bag = errors();
		expect(parseLoopConfig({ note: "poem" }, "gate.loop", bag).note).toBeUndefined();
		expect(bag[0]).toContain("gate.loop.note must be one of terse | full");
	});

	it("layers: a scalar is last-file-wins, a list is added to", () => {
		const merged = mergeLoopConfigs([
			{ maxRepeats: 5, note: "full", readOnlyCommands: ["zcodegraph *"] },
			{ maxRepeats: 1, readOnlyCommands: ["zworkspace *"], mutatingCommands: ["sed *"] },
		]);
		expect(merged.maxRepeats).toBe(1);
		expect(merged.note).toBe("full");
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

	it("answers the second clone without ever asking the human", async () => {
		const stub = await boot({ maxRepeats: 2 });
		const command = "grep -rn x crates/";
		expect(await stub.emit("tool_call", stubCtx(), callEvent(command, "c1"))).toBeUndefined();
		expect(stub.titles).toHaveLength(1);
		const second = (await stub.emit("tool_call", stubCtx(), callEvent(command, "c2"))) as { block?: boolean; reason?: string };
		expect(second.block).toBe(true);
		expect(second.reason).toContain("Duplicate:");
		// A clone is never worth a dialog: the guard answered it before the permission pipeline was reached.
		expect(stub.titles).toHaveLength(1);
		expect(stub.notices.join("\n")).toContain("2nd identical bash call");
	});

	it("keeps the second run of a re-ask that looked elsewhere in between", async () => {
		const stub = await boot({ maxRepeats: 2 });
		const ask = async (command: string, id: string) => await stub.emit("tool_call", stubCtx(), callEvent(command, id));
		expect(await ask("grep -rn x crates/", "c1")).toBeUndefined();
		expect(await ask("grep -rn y crates/", "c2")).toBeUndefined();
		expect(await ask("grep -rn x crates/", "c3")).toBeUndefined();
		expect(stub.titles).toHaveLength(3);
		expect(((await ask("grep -rn x crates/", "c4")) as { block?: boolean }).block).toBe(true);
		expect(stub.titles).toHaveLength(3);
	});

	it("gate.loop.note reaches the model-facing text", async () => {
		const stub = await boot({ note: "full" });
		const command = "grep -rn x crates/ k";
		expect(await stub.emit("tool_call", stubCtx(), callEvent(command, "c1"))).toBeUndefined();
		const second = (await stub.emit("tool_call", stubCtx(), callEvent(command, "c2"))) as { reason?: string };
		expect(second.reason).toContain("Duplicate call blocked");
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
