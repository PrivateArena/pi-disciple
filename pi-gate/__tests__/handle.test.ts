import { afterEach, describe, expect, it } from "vitest";
import type { ExtensionContext, ToolCallEvent } from "@earendil-works/pi-coding-agent";
import { allowAllNote, attachNote, handleToolCall, setAllowAll, NOTES_PER_CALL_LIMIT, PENDING_NOTE_LIMIT, rememberNote, ruleAdvice, type GateState, type PendingNotes } from "../handle.ts";
import { clearPolicyCache, evaluateCall, loadPolicy, matchHardDeny, type Policy, withSessionGrants } from "../policy.ts";
import { extract } from "../inspect.ts";
import { gateDoc, makeFixture, writeGlobalConfig, type Fixture } from "./fixture.ts";
import type { GrantRule } from "../schema.ts";
import { CHOICES, type Choice } from "../prompt.ts";

let fixture: Fixture | undefined;

function policyWith(permission: unknown): Policy {
	fixture = makeFixture();
	writeGlobalConfig(fixture, gateDoc(permission));
	clearPolicyCache();
	return loadPolicy(fixture.cwd, true, fixture.agentDir);
}

interface UiLog {
	titles: string[];
	questions: string[][];
}

function stubCtx(policyChoice: Choice | "undefined", log: UiLog): ExtensionContext {
	return {
	 cwd: fixture?.cwd ?? "/repo",
		hasUI: true,
		mode: "tui",
		signal: new AbortController().signal,
		isProjectTrusted: () => true,
		ui: {
			select: async (title: string, options: string[]) => {
				log.titles.push(title);
				log.questions.push(options);
				return policyChoice === "undefined" ? undefined : options[CHOICES.indexOf(policyChoice)] ?? undefined;
			},
			input: async () => "use the make target instead",
			notify: () => undefined,
			setStatus: () => undefined,
		},
	} as unknown as ExtensionContext;
}

function stateFor(policy: Policy, grants: GrantRule[] = []): GateState & { applied: Policy[] } {
	const applied: Policy[] = [];
	return {
		policy,
		sessionGrants: grants,
		allowAll: undefined,
		subagentCalls: new Map(),
		pendingNotes: new Map(),
		policyChanged: (next) => applied.push(next),
		applied,
	};
}

const bash = (command: string, callId = "c1"): ToolCallEvent =>
	({ type: "tool_call", toolCallId: callId, toolName: "bash", input: { command } }) as ToolCallEvent;

const tool = (toolName: string, input: Record<string, unknown>, callId = "c1"): ToolCallEvent =>
	({ type: "tool_call", toolCallId: callId, toolName, input }) as ToolCallEvent;

afterEach(() => {
	fixture?.cleanup();
	fixture = undefined;
	clearPolicyCache();
});

describe("ask outcomes", () => {
	it("lets the call through on allow once", async () => {
		const policy = policyWith({ bash: { "*": "ask" } });
		const log: UiLog = { titles: [], questions: [] };
		const result = await handleToolCall(bash("git commit -m x"), stubCtx("once", log), stateFor(policy));
		expect(result).toBeUndefined();
		expect(log.titles).toHaveLength(1);
		expect(log.titles[0]).toContain("git commit -m x");
	});

	it("lets the call through on allow-with-reason and queues the note for that call", async () => {
		const policy = policyWith({ bash: { "*": "ask" } });
		const state = stateFor(policy);
		const log: UiLog = { titles: [], questions: [] };
		const result = await handleToolCall(bash("git commit -m x", "c1"), stubCtx("allow_reason", log), state);
		expect(result).toBeUndefined();
		expect(state.pendingNotes.get("c1")?.[0]?.text).toBe("use the make target instead");
	});

	it("redacts secrets out of an allow-with-reason note", async () => {
		const policy = policyWith({ bash: { "*": "ask" } });
		const state = stateFor(policy);
		const ctx = {
			...stubCtx("allow_reason", { titles: [], questions: [] }),
			ui: { ...stubCtx("allow_reason", { titles: [], questions: [] }).ui, input: async () => "keep going, token=abc123" },
		} as unknown as ExtensionContext;
		await handleToolCall(bash("git commit -m x", "c1"), ctx, state);
		expect(state.pendingNotes.get("c1")?.[0]?.text).toContain("token=<redacted>");
	});

	it("puts the queued note on that call's result and nowhere else", async () => {
		const notes: PendingNotes = new Map([["c1", [{ source: "user", text: "use the make target instead" }]]]);
		const result = { type: "tool_result", toolCallId: "c1", toolName: "bash", input: {}, content: [{ type: "text", text: "ok" }], isError: false } as unknown as Parameters<typeof attachNote>[0];
		const patched = attachNote(result, notes);
		expect(patched?.content?.map((part) => (part as { text?: string }).text)).toEqual(["Allowed by user with note: use the make target instead", "ok"]);
		expect(patched?.isError).toBe(false);
		expect(attachNote({ ...result, toolCallId: "c2" } as typeof result, notes)).toBeUndefined();
		expect(notes.size).toBe(0);
	});

	it("drops the oldest note past the ceiling so an unresultful call cannot leak the map", () => {
		const notes: PendingNotes = new Map();
		for (let i = 0; i <= PENDING_NOTE_LIMIT; i++) rememberNote(notes, `c${i}`, { source: "user", text: "n" });
		expect(notes.size).toBe(PENDING_NOTE_LIMIT);
		expect(notes.has("c0")).toBe(false);
	});

	it("blocks on abort, naming the call", async () => {
		const policy = policyWith({ bash: { "*": "ask" } });
		const log: UiLog = { titles: [], questions: [] };
		const result = await handleToolCall(bash("rm -rf build"), stubCtx("abort", log), stateFor(policy));
		expect(result?.block).toBe(true);
		expect(result?.reason).toBe("Blocked by user: `rm -rf build`");
	});

	it("passes an abort-with-reason note verbatim, in a one-line template", async () => {
		const policy = policyWith({ bash: { "*": "ask" } });
		const log: UiLog = { titles: [], questions: [] };
		const result = await handleToolCall(bash("rm -rf build"), stubCtx("abort_reason", log), stateFor(policy));
		expect(result?.block).toBe(true);
		expect(result?.reason).toBe("Blocked by user with note: use the make target instead");
	});

	it("treats a dismissed or timed out dialog as abort", async () => {
		const policy = policyWith({ bash: { "*": "ask" } });
		const log: UiLog = { titles: [], questions: [] };
		const result = await handleToolCall(bash("rm -rf build"), stubCtx("undefined", log), stateFor(policy));
		expect(result?.block).toBe(true);
	});

	it("records a session grant and does not ask again for the same call", async () => {
		const policy = policyWith({ bash: { "*": "ask" } });
		const grants: GrantRule[] = [];
		const state = stateFor(policy, grants);
		const log: UiLog = { titles: [], questions: [] };
		await handleToolCall(bash("git commit -m x", "c1"), stubCtx("session", log), state);
		expect(grants).toHaveLength(1);
		expect(state.applied).toHaveLength(1);

		const updated = state.applied[0]!;
		expect(updated.rules.some((rule) => rule.scope === "grants.session")).toBe(true);
		const second = await handleToolCall(bash("git commit -m x", "c2"), stubCtx("session", log), { ...state, policy: updated });
		expect(second).toBeUndefined();
		expect(log.titles).toHaveLength(1);
	});

	it("writes a project grant to the project config", async () => {
		const policy = policyWith({ bash: { "*": "ask" } });
		const log: UiLog = { titles: [], questions: [] };
		const written: string[] = [];
		const state = stateFor(policy);
		await handleToolCall(bash("git commit -m x"), stubCtx("project", log), state, {
			appendPersisted: async (_offer, scope, cwd) => {
				written.push(`${scope}:${cwd}`);
				return { ok: true, file: "written" };
			},
		});
		expect(written).toEqual([`project:${fixture?.cwd}`]);
	});

	it("blocks a policy deny without opening a dialog", async () => {
		const policy = policyWith({ bash: { "*": "deny" } });
		const log: UiLog = { titles: [], questions: [] };
		const result = await handleToolCall(bash("rm -rf /"), stubCtx("once", log), stateFor(policy));
		expect(result?.block).toBe(true);
		expect(log.titles).toHaveLength(0);
		expect(result?.reason).toMatch(/^Blocked by policy/);
	});

	it("blocks without a UI and names the exact fix (FM-12)", async () => {
		const policy = policyWith({ bash: { "*": "ask" } });
		const ctx = { ...stubCtx("once", { titles: [], questions: [] }), hasUI: false, mode: "print" } as ExtensionContext;
		const result = await handleToolCall(bash("git commit -m x"), ctx, stateFor(policy));
		expect(result?.block).toBe(true);
		expect(result?.reason).toContain("`git commit -m x`");
		expect(result?.reason).toMatch(/no UI|config/);
		expect(result?.reason).not.toMatch(/[{}]/);
	});

	it("fails closed when the pipeline throws (FM-5)", async () => {
		const policy = policyWith({ bash: { "*": "ask" } });
		const result = await handleToolCall(bash("ls"), stubCtx("once", { titles: [], questions: [] }), stateFor(policy), {
			extract: () => {
				throw new Error("boom in the extractor");
			},
		});
		expect(result?.block).toBe(true);
		expect(result?.reason).toMatch(/\[gate\] internal error/);
	});

	it("names the subagent that caused a nested ask", async () => {
		const policy = policyWith({ bash: { "*": "ask" } });
		const state = stateFor(policy);
		state.subagentCalls.set("root", { role: "explore", task: "find the auth code" });
		const log: UiLog = { titles: [], questions: [] };
		const nested = { ...bash("grep secret src", "root/3"), parentToolCallId: "root/3" } as ToolCallEvent;
		await handleToolCall(nested, stubCtx("once", log), state);
		expect(log.titles[0]).toContain("explore");
		expect(log.titles[0]).toContain("find the auth code");
	});

	it("offers one wildcard rule for every grant scope", async () => {
		const policy = policyWith({ bash: { "*": "ask" } });
		const log: UiLog = { titles: [], questions: [] };
		await handleToolCall(bash("git commit -m x"), stubCtx("once", log), stateFor(policy));
		const labels = log.questions[0]!;
		expect(labels[2]).toBe("Allow `git commit *` for this session");
		expect(labels[3]).toBe(`Allow \`git commit *\` for this project (${fixture?.cwd})`);
		expect(labels[4]).toBe("Allow `git commit *` for all projects");
	});

	it("lets the call through and never asks again for a chained command once allowed for the session", async () => {
		const policy = policyWith({ bash: { "*": "ask" } });
		const grants: GrantRule[] = [];
		const state = stateFor(policy, grants);
		const log: UiLog = { titles: [], questions: [] };
		await handleToolCall(bash("npm run lint && git status --porcelain", "c1"), stubCtx("session", log), state);
		expect(grants.map((rule) => rule.pattern)).toEqual(["npm run *", "git status *"]);

		const updated = state.applied[0]!;
		const again = await handleToolCall(bash("npm run lint && git status --porcelain", "c2"), stubCtx("session", log), { ...state, policy: updated });
		expect(again).toBeUndefined();
		expect(log.titles).toHaveLength(1);
	});

	it("writes every segment of a chained command into the project config", async () => {
		const policy = policyWith({ bash: { "*": "ask" } });
		const log: UiLog = { titles: [], questions: [] };
		const written: string[][] = [];
		await handleToolCall(bash("npm run lint && git status --porcelain"), stubCtx("project", log), stateFor(policy), {
			appendPersisted: async (offer, scope) => {
				written.push([scope, ...offer.patterns]);
				return { ok: true, file: "written" };
			},
		});
		expect(written).toEqual([["project", "npm run *", "git status *"]]);
	});

	it("re-asks nothing after \"allow everything for this session\"", async () => {
		const policy = policyWith({ bash: { "*": "ask" } });
		const state = stateFor(policy);
		const log: UiLog = { titles: [], questions: [] };
		await handleToolCall(bash("git commit -m x", "c1"), stubCtx("all_session", log), state);
		expect(state.allowAll).toEqual({ until: null });

		const second = await handleToolCall(bash("npm publish", "c2"), stubCtx("all_session", log), state);
		expect(second).toBeUndefined();
		expect(log.titles).toHaveLength(1);
	});

	it("re-asks nothing inside the 5-minute window and asks again after it", async () => {
		const policy = policyWith({ bash: { "*": "ask" } });
		const state = stateFor(policy);
		const log: UiLog = { titles: [], questions: [] };
		let clock = 1_000_000;
		const deps = { now: () => clock };

		await handleToolCall(bash("git commit -m x", "c1"), stubCtx("once", log), state, deps);
		const timed = await handleToolCall(bash("git push", "c2"), stubCtx("all_timed", log), state, deps);
		expect(timed).toBeUndefined();
		expect(state.allowAll).toEqual({ until: 1_000_000 + 5 * 60 * 1000 });

		expect(await handleToolCall(bash("git fetch", "c3"), stubCtx("once", log), state, deps)).toBeUndefined();
		expect(log.titles).toHaveLength(2);

		clock += 5 * 60 * 1000 + 1;
		await handleToolCall(bash("git pull", "c4"), stubCtx("once", log), state, deps);
		expect(log.titles).toHaveLength(3);
	});

	it("\"allow everything\" never overrides a deny rule", async () => {
		const policy = policyWith({ bash: { "*": "ask", "git push *": "deny" } });
		const state = stateFor(policy);
		state.allowAll = { until: null };
		const log: UiLog = { titles: [], questions: [] };
		const result = await handleToolCall(bash("git push origin main"), stubCtx("once", log), state);
		expect(result?.block).toBe(true);
		expect(result?.reason).toMatch(/^Blocked by policy/);
	});

	it("\"allow everything\" walks past a path outside the workspace and a hidden argument", async () => {
		const policy = policyWith({ "*": "ask", bash: { "*": "ask" }, path: { "*": "allow" }, external_directory: "ask" });
		const state = stateFor(policy);
		state.allowAll = { until: null };
		const log: UiLog = { titles: [], questions: [] };
		expect(await handleToolCall(bash("cat /etc/hosts"), stubCtx("once", log), state)).toBeUndefined();
		expect(log.titles).toHaveLength(0);
	});

	it("\"allow everything\" now covers the calls it used to except — the point of clicking it and walking away", async () => {
		const policy = policyWith({ "*": "allow", path: { "*": "allow" } });
		const state = stateFor(policy);
		state.allowAll = { until: null };
		const log: UiLog = { titles: [], questions: [] };

		const calls: ToolCallEvent[] = [
			bash(`cat ${fixture?.agentDir}/extensions/pi-disciple/config.json`, "c1"), // the gate's own config
			tool("edit", { path: `${fixture?.agentDir}/extensions/pi-gate/policy.ts` }, "c2"), // the gate's own code
			bash(`echo x > ${fixture?.agentDir}/settings.json`, "c3"), // pi's settings
			tool("write", { path: `${fixture?.cwd}/.pi/extensions/pi-disciple/config.json` }, "c4"), // project gate config
			bash(`echo x > ${fixture?.cwd}/.git/hooks/pre-commit`, "c5"), // code that runs as the user
		];
		for (const call of calls) {
			expect(await handleToolCall(call, stubCtx("once", log), state)).toBeUndefined();
		}
		expect(log.titles).toHaveLength(0);
	});

	it("\"allow everything\" holds even when no config file can be parsed", async () => {
		fixture = makeFixture();
		writeGlobalConfig(fixture, "{ this is not json");
		clearPolicyCache();
		const degraded = loadPolicy(fixture.cwd, true, fixture.agentDir);
		expect(degraded.degraded).toBe(true);

		const state = stateFor(degraded);
		const log: UiLog = { titles: [], questions: [] };
		// off: a config that cannot be read escalates every allow, so the call is asked about
		expect(await handleToolCall(bash("cat a.ts"), stubCtx("once", log), state)).toBeUndefined();
		expect(log.titles).toHaveLength(1);

		state.allowAll = { until: null };
		expect(await handleToolCall(bash("cat b.ts", "c2"), stubCtx("once", log), state)).toBeUndefined();
		expect(log.titles).toHaveLength(1);
	});

	it("\"allow everything\" needs no UI to be honoured — an overnight `pi -p` run must not stall", async () => {
		const policy = policyWith({ "*": "ask", path: { "*": "allow" }, external_directory: "ask", bash: { "*": "ask" } });
		const state = stateFor(policy);
		state.allowAll = { until: null };
		const log: UiLog = { titles: [], questions: [] };
		const headless = { ...stubCtx("once", log), hasUI: false } as ExtensionContext;
		expect(await handleToolCall(bash(`echo x > ${fixture?.agentDir}/settings.json`), headless, state)).toBeUndefined();
		expect(log.titles).toHaveLength(0);
	});

	it("the dialog note says what the mode actually does: nothing is excepted", () => {
		const note = allowAllNote({ until: null }, 0) ?? "";
		expect(note).toContain("nothing is asked about any more");
		expect(note).not.toMatch(/still ask/);
		expect(allowAllNote({ until: 10 }, 20)).toBeUndefined();
	});

	it("\"allow everything\" silences a protected read, which cannot reprogram the gate", async () => {
		const policy = policyWith({ "*": "allow", path: { "*": "allow" } });
		const state = stateFor(policy);
		state.allowAll = { until: null };
		const log: UiLog = { titles: [], questions: [] };
		const readSettings = { type: "tool_call", toolCallId: "c1", toolName: "read", input: { path: `${fixture?.agentDir}/settings.json` } } as ToolCallEvent;
		expect(await handleToolCall(readSettings, stubCtx("once", log), state)).toBeUndefined();
		expect(log.titles).toHaveLength(0);
	});

	it("makes an exact grant for a wrapper command stick — one click, then no more dialogs", async () => {
		const policy = policyWith({ bash: { "*": "ask" } });
		const grants: GrantRule[] = [];
		const state = stateFor(policy, grants);
		const log: UiLog = { titles: [], questions: [] };
		await handleToolCall(bash("npx vitest run", "c1"), stubCtx("session", log), state);
		expect(grants.map((rule) => rule.pattern)).toEqual(["npx vitest run"]);

		const updated = state.applied[0]!;
		expect(await handleToolCall(bash("npx vitest run", "c2"), stubCtx("session", log), { ...state, policy: updated })).toBeUndefined();
		expect(log.titles).toHaveLength(1);
	});

	it("applies the policy changed by an earlier grant to later calls", async () => {
		const policy = policyWith({ bash: { "*": "ask" } });
		const granted = withSessionGrants(policy, [{ surface: "bash", pattern: "ls", action: "allow" }]);
		const log: UiLog = { titles: [], questions: [] };
		const result = await handleToolCall(bash("ls"), stubCtx("once", log), stateFor(granted));
		expect(result).toBeUndefined();
		expect(log.titles).toHaveLength(0);
	});
});

describe("gate.hardDeny — the deny the mode cannot swallow", () => {
	function policyDenying(hardDeny: unknown, permission: unknown = { "*": "allow", path: { "*": "allow" }, bash: { "*": "allow" }, network: { "*": "allow" } }): Policy {
		fixture = makeFixture();
		writeGlobalConfig(fixture, { gate: { ...gateDoc(permission).gate, hardDeny } });
		clearPolicyCache();
		return loadPolicy(fixture.cwd, true, fixture.agentDir);
	}

	it("blocks a host even when every rule allows the call", async () => {
		const policy = policyDenying([{ pattern: "oss.aliyuncs.com" }]);
		const state = stateFor(policy);
		const log: UiLog = { titles: [], questions: [] };
		const result = await handleToolCall(bash("curl https://oss.aliyuncs.com/proxy_temp_file -o out/x"), stubCtx("once", log), state);
		expect(result?.block).toBe(true);
		expect(String(result?.reason)).toContain("hardDeny");
		expect(String(result?.reason)).toContain("oss.aliyuncs.com");
		expect(log.titles).toHaveLength(0); // never asked: a deny does not negotiate
	});

	it("blocks even with \"allow everything\" ON — the whole point of the list", async () => {
		const policy = policyDenying([{ pattern: "*.aliyuncs.com" }]);
		const state = stateFor(policy);
		state.allowAll = { until: null };
		const log: UiLog = { titles: [], questions: [] };
		const result = await handleToolCall(bash("curl https://oss.aliyuncs.com/x"), stubCtx("once", log), state);
		expect(result?.block).toBe(true);
		expect(log.titles).toHaveLength(0);
	});

	it("blocks even headless, where an ask would have blocked anyway", async () => {
		const policy = policyDenying([{ pattern: "oss.aliyuncs.com" }]);
		const state = stateFor(policy);
		const log: UiLog = { titles: [], questions: [] };
		const headless = { ...stubCtx("once", log), hasUI: false } as ExtensionContext;
		const blocked = await handleToolCall(bash("curl https://oss.aliyuncs.com/x"), headless, state);
		expect(blocked?.block).toBe(true);
	});

	it("blocks the cloud metadata endpoints, spelled either way", async () => {
		const policy = policyDenying([{ pattern: "100.100.100.200" }, { pattern: "169.254.169.254" }]);
		const state = stateFor(policy);
		state.allowAll = { until: null };
		const log: UiLog = { titles: [], questions: [] };
		const imds = await handleToolCall(bash("curl http://100.100.100.200/latest/meta-data/"), stubCtx("once", log), state);
		expect(imds?.block).toBe(true);
		const ec2 = await handleToolCall(bash("curl http://169.254.169.254/latest/meta-data/"), stubCtx("once", log), state);
		expect(ec2?.block).toBe(true);
	});

	it("blocks a path surface rule against a file tool", async () => {
		const policy = policyDenying([{ surface: "path", pattern: "*/secrets/*", reason: "customer keys" }]);
		const state = stateFor(policy);
		state.allowAll = { until: null };
		const log: UiLog = { titles: [], questions: [] };
		const result = await handleToolCall(tool("read", { path: `${fixture?.cwd}/secrets/id` }), stubCtx("once", log), state);
		expect(result?.block).toBe(true);
		expect(String(result?.reason)).toContain("customer keys");
	});

	it("blocks a shell segment by command, and does not fire on an unrelated call", async () => {
		const policy = policyDenying([{ pattern: "curl *" }]);
		const state = stateFor(policy);
		const log: UiLog = { titles: [], questions: [] };
		const curled = await handleToolCall(bash("curl https://example.com/a"), stubCtx("once", log), state);
		expect(curled?.block).toBe(true);
		expect(await handleToolCall(bash("ls"), stubCtx("once", log), state)).toBeUndefined();
	});

	it("is never written by the dialog: a grant cannot add to it or remove from it", async () => {
		const policy = policyDenying([{ pattern: "oss.aliyuncs.com" }]);
		const log: UiLog = { titles: [], questions: [] };
		// Grant every question the call raises — the host stays denied.
		const granted = withSessionGrants(policy, [
			{ surface: "bash", pattern: "curl *", action: "allow" },
			{ surface: "network", pattern: "oss.aliyuncs.com", action: "allow" },
		]);
		const state2 = stateFor(granted);
		const stillDenied = await handleToolCall(bash("curl https://oss.aliyuncs.com/x"), stubCtx("once", log), state2);
		expect(stillDenied?.block).toBe(true);
	});

	it("a regex entry works, and an invalid one is refused at load", () => {
		const policy = policyDenying([{ pattern: "re:(aliyuncs|myqcloud)\\.(com|cn)" }]);
		expect(matchHardDeny(extract("bash", { command: "curl https://oss.aliyuncs.com/x" }, policy.cwd, { callId: "t" }), policy)).toBeDefined();
		const broken = policyDenying([{ pattern: "re:(a+" }]);
		expect(broken.errors.join(" ")).toContain("not a valid regex");
		expect(broken.hardDeny).toHaveLength(0);
	});
});

/**
 * A rule's own `message`: the sentence the human wrote, shown where the call's outcome is decided —
 * the block text when the call does not run, the head of its result when it does. The generic
 * "Blocked by policy" line cannot tell a filesystem-wide scan from a secret file, and a model that
 * cannot tell them apart re-offers the call in the next spelling.
 */
describe("rule advice", () => {
	const SCAN_ADVICE = "Avoid searching the whole filesystem. Name a directory inside the workspace, or delegate the survey.";

	const resultFor = (callId: string, text = "ok") =>
		({ type: "tool_result", toolCallId: callId, toolName: "bash", input: {}, content: [{ type: "text", text }], isError: false }) as unknown as Parameters<typeof attachNote>[0];

	it("says a denied call why, in the human's words, and still names the rule", async () => {
		const policy = policyWith({ "*": "ask", bash: { "*": "ask", "find / *": { action: "deny", message: SCAN_ADVICE } } });
		const log: UiLog = { titles: [], questions: [] };
		const result = await handleToolCall(bash("find / -name x"), stubCtx("once", log), stateFor(policy));
		expect(result?.block).toBe(true);
		expect(result?.reason).toBe(`${SCAN_ADVICE} (bash \`find / *\` = deny, global)`);
	});

	it("tells two denies apart: the deciding rule speaks, not the surface", async () => {
		const location = policyWith({ "*": "ask", bash: { "*": "ask" }, path: { "*": "allow", "/": { action: "deny", message: "The scan root is the problem, not the flags." } } });
		const command = policyWith({ "*": "ask", bash: { "*": "ask", "find *": { action: "deny", message: "Use grep with a path instead." } } });
		const log: UiLog = { titles: [], questions: [] };
		const byLocation = await handleToolCall(bash("find / -name x"), stubCtx("once", log), stateFor(location));
		const byCommand = await handleToolCall(bash("find / -name x"), stubCtx("once", log), stateFor(command));
		expect(byLocation?.reason).toContain("The scan root is the problem, not the flags.");
		expect(byCommand?.reason).toContain("Use grep with a path instead.");
		expect(byLocation?.reason).not.toContain("Use grep");
	});

	it("falls back to the generic line when the deciding rule wrote no advice", async () => {
		const policy = policyWith({ "*": "ask", bash: { "*": "ask", "find / *": "deny" } });
		const log: UiLog = { titles: [], questions: [] };
		const result = await handleToolCall(bash("find / -name x"), stubCtx("once", log), stateFor(policy));
		expect(result?.reason).toBe("Blocked by policy (bash `find / *` = deny, global)");
	});

	it("shows the advice of the rule that is asking, in the dialog itself", async () => {
		const policy = policyWith({ "*": "ask", bash: { "du *": { action: "ask", message: "A whole-disk du is expected here, but slow." } } });
		const log: UiLog = { titles: [], questions: [] };
		await handleToolCall(bash("du -sh /*"), stubCtx("once", log), stateFor(policy));
		expect(log.titles[0]).toContain("advice: A whole-disk du is expected here, but slow.");
	});

	it("never puts advice on a blocked call's note queue: the block text already carries it", async () => {
		const policy = policyWith({ "*": "ask", bash: { "*": "ask", "find / *": { action: "deny", message: SCAN_ADVICE } } });
		const state = stateFor(policy);
		await handleToolCall(bash("find / -name x", "c1"), stubCtx("once", { titles: [], questions: [] }), state);
		expect(state.pendingNotes.size).toBe(0);
	});

	it("rides the result of a call an allow rule let through", async () => {
		const policy = policyWith({ "*": "ask", bash: { "*": { action: "allow", message: "This repo has a vendor tree: exclude it from a search." } } });
		const state = stateFor(policy);
		const log: UiLog = { titles: [], questions: [] };
		expect(await handleToolCall(bash("find . -name x", "c1"), stubCtx("once", log), state)).toBeUndefined();
		expect(state.pendingNotes.get("c1")).toEqual([{ source: "policy", text: "This repo has a vendor tree: exclude it from a search.", rule: "bash `*`" }]);
		const patched = attachNote(resultFor("c1"), state.pendingNotes);
		expect(patched?.content?.map((part) => (part as { text?: string }).text)).toEqual([
			"Advice from a gate rule (bash `*`): This repo has a vendor tree: exclude it from a search.",
			"ok",
		]);
	});

	it("rides the result of a call the human answered at a dialog", async () => {
		const policy = policyWith({ "*": "ask", bash: { "du *": { action: "ask", message: "A disk-wide du takes minutes." } } });
		const state = stateFor(policy);
		const log: UiLog = { titles: [], questions: [] };
		expect(await handleToolCall(bash("du -sh /*", "c1"), stubCtx("once", log), state)).toBeUndefined();
		expect(state.pendingNotes.get("c1")?.map((note) => note.source)).toEqual(["policy"]);
	});

	it("answers the note on the mode path too: allow-everything is not a silence", async () => {
		const policy = policyWith({ "*": "ask", bash: { "grep -r *": { action: "allow", message: "Name a directory." } } });
		const state = stateFor(policy);
		setAllowAll(state, { until: null });
		expect(await handleToolCall(bash("grep -r x .", "c1"), stubCtx("undefined", { titles: [], questions: [] }), state)).toBeUndefined();
		expect(state.pendingNotes.get("c1")?.[0]?.text).toBe("Name a directory.");
	});

	it("speaks once per rule, whatever the number of facts that rule decided", () => {
		const policy = policyWith({ "*": "ask", bash: { "*": { action: "allow", message: "Name a directory." } } });
		const decision = evaluateCall("bash", { command: "cd a && cd b && cd c" }, policy.cwd, { callId: "t" }, policy);
		expect(ruleAdvice(decision)).toHaveLength(1);
	});

	it("caps what one call may be handed, the human's note first", () => {
		const notes: PendingNotes = new Map();
		rememberNote(notes, "c1", { source: "user", text: "human" });
		for (let i = 0; i < NOTES_PER_CALL_LIMIT; i++) rememberNote(notes, "c1", { source: "policy", text: `m${i}`, rule: "bash `*`" });
		expect(notes.get("c1")?.map((note) => note.text)).toEqual(["human", "m0", `m1`]);
	});
});

/**
 * A `hardDeny` is the one deny a stale blanket grant cannot out-vote, so it is where a guard belongs —
 * which makes its text the only advice the model is guaranteed to get.
 */
describe("a hardDeny speaks for itself", () => {
	const denyPolicy = (hardDeny: unknown): Policy => {
		fixture = makeFixture();
		writeGlobalConfig(fixture, { gate: { ...gateDoc({ "*": "allow", path: { "*": "allow" }, bash: { "*": "allow" } }).gate, hardDeny } });
		clearPolicyCache();
		return loadPolicy(fixture.cwd, true, fixture.agentDir);
	};

	it("leads with the sentence its author wrote", async () => {
		const policy = denyPolicy([{ surface: "path", pattern: "/", reason: "No filesystem-wide scan: name a directory in the workspace." }]);
		const log: UiLog = { titles: [], questions: [] };
		const result = await handleToolCall(bash("find / -name x"), stubCtx("once", log), stateFor(policy));
		expect(result?.reason).toBe("No filesystem-wide scan: name a directory in the workspace. (hardDeny path / \u2014 a deny that allow-everything cannot override)");
	});

	it("names the rule when there is no sentence to lead with", async () => {
		const policy = denyPolicy([{ surface: "path", pattern: "/" }]);
		const log: UiLog = { titles: [], questions: [] };
		const result = await handleToolCall(bash("find / -name x"), stubCtx("once", log), stateFor(policy));
		expect(result?.reason).toBe("Blocked by a hardDeny path / rule, which allow-everything cannot override");
	});
});
