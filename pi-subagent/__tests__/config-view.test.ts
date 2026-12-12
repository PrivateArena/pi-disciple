/**
 * `/subagentc` text — the config the human is shown, and the one thing they asked it to answer:
 * which model does a child run on, and where is that decided.
 */

import { describe, expect, it } from "vitest";
import type { Model } from "@earendil-works/pi-ai";
import { buildConfigView, buildModelCatalog, effectiveBudget, formatRunning, modelRef } from "../config-view.ts";
import { DEFAULT_LIMITS } from "../config-file.ts";
import { applyRoleConfig, ROLES } from "../roles.ts";
import type { ChildModelResolution } from "../model-override.ts";

const model = (provider: string, id: string, reasoning = true): Model<any> =>
	({ provider, id, name: `${provider} ${id}`, reasoning, contextWindow: 200_000, maxTokens: 8_000 }) as unknown as Model<any>;

const SESSION = model("local", "qwen3.8-flash-next", false);
const PINNED = model("kilo", "kilo-auto/free");

const resolved = (m: Model<any>): ChildModelResolution => ({ status: "resolved", model: m, ref: `${m.provider}/${m.id}`, overridden: true });

function input(over: Partial<Parameters<typeof buildConfigView>[0]> = {}) {
	return {
		limits: DEFAULT_LIMITS,
		files: ["/home/u/.pi/agent/extensions/pi-disciple/config.json"],
		defaultConfigFile: "/home/u/.pi/agent/extensions/pi-disciple/config.json",
		errors: [],
		cwd: "/repo",
		trusted: true,
		sessionModel: SESSION,
		thinkingLevel: "high" as const,
		parentTools: ["read", "bash", "subagent", "edit"],
		sessionDir: "/repo/.pi/sessions/abc",
		...over,
	};
}

describe("/subagentc config view", () => {
	it("names the inherited model when nothing is pinned", () => {
		const view = buildConfigView(input());
		expect(view).toContain("child model: local/qwen3.8-flash-next (inherited from the session model)");
		expect(view).toContain("subagent.model: not set");
		expect(view).not.toContain("NOT RESOLVED");
	});

	it("shows the pin, the file it came from, and what it resolves to", () => {
		const view = buildConfigView(
			input({
				limits: { ...DEFAULT_LIMITS, model: "kilo/kilo-auto/free" },
				origins: { model: "/repo/.pi/extensions/pi-disciple/config.json" },
				files: ["/home/u/.pi/agent/extensions/pi-disciple/config.json", "/repo/.pi/extensions/pi-disciple/config.json"],
				pin: { reference: "kilo/kilo-auto/free", resolution: resolved(PINNED) },
			}),
		);
		expect(view).toContain("child model: kilo/kilo-auto/free (pinned by subagent.model)");
		expect(view).toContain('subagent.model: "kilo/kilo-auto/free" (from /repo/.pi/extensions/pi-disciple/config.json) -> kilo/kilo-auto/free');
	});

	it("says so when a pin does not resolve, and keeps the inherited model in the headline", () => {
		const view = buildConfigView(
			input({
				limits: { ...DEFAULT_LIMITS, model: "kilo/nope" },
				pin: { reference: "kilo/nope", resolution: { status: "error", message: 'model "nope" not found for provider "kilo"' } },
			}),
		);
		expect(view).toContain("child model: local/qwen3.8-flash-next");
		expect(view).toContain("NOT RESOLVED, the child stays on the session model");
		expect(view).toContain('model "nope" not found for provider "kilo"');
	});

	it("forces the child thinking level off for a non-reasoning model and says why", () => {
		expect(buildConfigView(input())).toContain('child thinking level: off (session asks "high", which this model does not have)');
	});

	it("says which roles replace that level", () => {
		const roles = applyRoleConfig({ explore: { thinkingLevel: "low" }, review: { sampling: { temperature: 0.1 } } }).roles;
		const view = buildConfigView(input({ effectiveRoles: roles }), "model");
		// A role's `thinkingLevel` outranks the session's for that role's runs, so the model section may not
		// quietly print only the session's. And the level printed is the one the run gets: this session model
		// has no thinking at all, so "low" is what was asked and "off" is what a child would send.
		expect(view).toContain("replaced per role: explore=low → off (subagent.roles.<name>.thinkingLevel)");
		expect(buildConfigView(input({ effectiveRoles: roles, sessionModel: PINNED }), "model")).toContain(
			"replaced per role: explore=low (subagent.roles.<name>.thinkingLevel)",
		);
		expect(buildConfigView(input(), "model")).not.toContain("replaced per role");
	});

	it("labels the source of every limit, default included", () => {
		const view = buildConfigView(input({ limits: { ...DEFAULT_LIMITS, maxTurns: 4 }, origins: { maxTurns: "/repo/.pi/x.json" } }));
		expect(view).toMatch(/maxTurns\s+4 \(a ceiling[^·]*·\s+from \/repo\/\.pi\/x\.json/);
		expect(view).toMatch(/timeoutMinutes\s+20 \(a ceiling[^·]*·\s+from built-in default/);
	});

	it("prices the reporting rules a child is given, in the unit the human pays in", () => {
		const lines = ["Lead with the verdict.", "Cite a file:line."];
		expect(buildConfigView(input())).toContain("(none — a child reports by the two rules in its own system prompt)");
		const view = buildConfigView(input({ limits: { ...DEFAULT_LIMITS, reportPromptTemplate: lines } }));
		expect(view).toMatch(new RegExp(`reportPromptTemplate\\s+${lines.length} line\\(s\\), ${Buffer.byteLength(lines.join("\n"))} bytes`));
		expect(view).toContain("paid on every turn a child takes");
	});

	it("prints the call budget the config set, and says it is not the turn budget", () => {
		const view = buildConfigView(input({ limits: { ...DEFAULT_LIMITS, maxCalls: 900, maxTurns: 30 } }));
		expect(view).toContain("900 per child");
		// pi's record bound stays named separately, so the configured number is never mistaken for it.
		expect(view).toContain("Past 256 calls pi truncates");
	});

	it("states the deadline model: ceiling, settle, and a report that is never cut", () => {
		const view = buildConfigView(input());
		expect(view).toContain("at the role's minutes the child is told to conclude; 60s later the ceiling fires");
		expect(view).toContain("never cut mid-report or mid-tool-call");
		// 60s settle + 3min report grace + the 6min the clock will hold an unanswered extension question, then the
		// 3min tool-less final turn: the hold is the longer bound, and the view must not pretend otherwise.
		expect(view).toContain("Longest possible run: budget + 10 min");
	});

	it("expands a role's \"*\" to the parent's callable tools and caps the budget", () => {
		const view = buildConfigView(input({ limits: { ...DEFAULT_LIMITS, maxTurns: 5, timeoutMinutes: 3 } }));
		expect(view).toContain("tools: * → read, bash, edit — the parent's 3 callable tool(s)");
		expect(view).toContain("→ effective 5 turns · 3 min (capped by subagent.maxTurns/timeoutMinutes)");
		expect(view).not.toContain("subagent, edit");
	});

	it("keeps the project file marked and warns when the cwd is untrusted", () => {
		const view = buildConfigView(
			input({ files: ["/home/u/.pi/agent/extensions/pi-disciple/config.json", "/repo/.pi/extensions/pi-disciple/config.json"], cwd: "/repo" }),
		);
		expect(view).toContain("/repo/.pi/extensions/pi-disciple/config.json · project scope");
		expect(buildConfigView(input({ trusted: false }))).toContain("project scope ignored: this cwd is not trusted");
	});

	it("reports config errors instead of hiding them", () => {
		const view = buildConfigView(input({ errors: ["/x/config.json: subagent.maxTurns must be a positive number, ignored"] }));
		expect(view).toContain("problems (1):");
		expect(view).toContain("must be a positive number");
	});

	it("shows the default role and the delegation switch, since both change what the model gets", () => {
		const view = buildConfigView(input({ limits: { ...DEFAULT_LIMITS, defaultRole: "explore", delegationPrompt: false } }));
		expect(view).toContain("defaultRole");
		expect(view).toContain("explore — what a call gets when the model names no role");
		expect(view).toContain("delegationPrompt");
		expect(view).toContain("off — subagent.delegationPrompt: false");
		expect(buildConfigView(input())).toContain("delegation prompt: on");
		// The roles list must mark the role an unnamed call actually gets.
		expect(buildConfigView(input({ limits: { ...DEFAULT_LIMITS, defaultRole: "review" } }), "roles")).toContain("review · Critique of existing code, plans or diffs · the default for an unnamed call");
	});

	it("shows what a role says about the outgoing request", () => {
		const roles = applyRoleConfig({
			explore: { thinkingLevel: "off", sampling: { temperature: 0.2, top_k: 20 }, samplingByThinkingLevel: { high: { temperature: 0.6 } } },
		}).roles;
		// On a model that has every level, a level says what it names.
		const view = buildConfigView(input({ effectiveRoles: roles, sessionModel: PINNED }), "roles");
		expect(view).toContain("request: thinking off · sampling temperature=0.2 · top_k=20 · per level high=temperature=0.6");
		// On a model that does not have the level, the view says where the block lands — `foldLevels` re-keys it
		// through the clamp, so it is applied there and nowhere else.
		expect(buildConfigView(input({ effectiveRoles: roles }), "roles")).toContain("request: thinking off · sampling temperature=0.2 · top_k=20 · per level high → off=temperature=0.6");
		// The shape a human needs to copy, in the command that shows it.
		expect(view).toContain('"sampling": { "temperature": 0.3, "top_k": 20 }');
		// A role that says nothing about the request prints no line: the built-ins send what the model says.
		expect(buildConfigView(input(), "roles")).not.toContain("request: thinking");
	});

	it("shows the running children, and says what \"none\" means", () => {
		const view = buildConfigView(input({ running: [{ callId: "c1", role: "explore", startedAt: 1_000, abort: () => undefined }], now: 46_000 }));
		expect(view).toContain("running: explore for 45s (call c1)");
		expect(buildConfigView(input())).toContain("running: none");
		expect(formatRunning(undefined)).toContain("only ever filled during a run");
		expect(formatRunning([{ callId: "c2", role: "general-purpose", defaulted: true, startedAt: 1_000, abort: () => undefined }], 2_000)).toContain("general-purpose (default role) for 1s");
		// With `subagent.parallel` there is a roster, each id addressable by a stopping client.
		const both = formatRunning(
			[
				{ callId: "c1", role: "explore", startedAt: 1_000, abort: () => undefined },
				{ callId: "c2", role: "general-purpose", writable: true, startedAt: 2_000, abort: () => undefined },
			],
			46_000,
		);
		expect(both).toContain("running 2 children:");
		expect(both).toContain("explore for 45s (call c1)");
		expect(both).toContain("general-purpose (writable) for 44s (call c2)");
	});

	it("prints one section on its own", () => {
		const view = buildConfigView(input(), "model");
		expect(view.startsWith("pi-subagent · model")).toBe(true);
		expect(view).not.toContain("roles (built-ins");
		expect(view).toContain("config files read");
	});

	it("computes effective budgets and refs", () => {
		expect(effectiveBudget(ROLES["general-purpose"], DEFAULT_LIMITS)).toEqual({ turns: 30, minutes: 20 });
		expect(modelRef(undefined)).toContain("none selected");
	});
});

describe("/subagentc models", () => {
	it("lists provider/id refs and flags the session model, the pin and the missing auth", () => {
		const catalog = buildModelCatalog([PINNED, SESSION, model("openrouter", "minimax-m3.1", true)], {
			sessionModel: SESSION,
			pinnedRef: "kilo/kilo-auto/free",
			available: new Set(["local/qwen3.8-flash-next"]),
		});
		expect(catalog).toContain("kilo/kilo-auto/free");
		expect(catalog).toContain("local/qwen3.8-flash-next · local qwen3.8-flash-next · 200k · session model, non-reasoning (child thinking forced off)");
		expect(catalog).toMatch(/openrouter\/minimax-m3\.1.*no auth configured/);
		expect(catalog).toContain("pinned as subagent.model");
		expect(catalog.indexOf("kilo/")).toBeLessThan(catalog.indexOf("local/"));
	});
});

describe("the ceiling switch", () => {
	it("shows the switch, the ladder it unlocks, and the window the clock holds", () => {
		const view = buildConfigView(input({}));
		expect(view).toContain("askToExtend");
		expect(view).toContain("+20t/+5m · +40t/+10m · +60t/+15m · +100t/+25m");
		expect(view).toContain("One dialog per run is allowed at a spent budget");
	});

	it("says so when the human turned it off", () => {
		const view = buildConfigView(input({ limits: { ...DEFAULT_LIMITS, askToExtend: false } }));
		expect(view).toContain("no — a spent budget ends the run as it always did");
		expect(view).toContain("subagent.askToExtend is off");
	});

	it("shows the ladder a config wrote in place of the shipped rungs", () => {
		// A written list is the whole ladder, and the drop list bites it: what the view prints is what the dialog
		// will show, which is the only way to check a ladder without spending a run to reach a ceiling.
		const limits = { ...DEFAULT_LIMITS, extendOptions: [{ turns: 20, minutes: 10 }, { turns: 150, minutes: 45 }], disableExtendTurns: [20] };
		const view = buildConfigView(input({ limits, origins: { extendOptions: "/repo/.pi/extensions/pi-disciple/config.json" } }));
		expect(view).toContain("+150t/+45m (subagent.extendOptions)");
		expect(view).not.toContain("+20t/+5m");
		expect(view).not.toContain("+100t/+25m");
	});

	it("stops the printed ladder where the dialog stops", () => {
		// Ten written rungs is a ladder the cap trims to the eight the dialog can show: what `/subagentc` prints must
		// be what the ceiling will offer, or the view promises rope a question cannot offer.
		const crowded = { ...DEFAULT_LIMITS, extendOptions: [130, 140, 150, 160, 170, 180, 190, 200, 210, 220].map((turns) => ({ turns, minutes: 60 })) };
		const view = buildConfigView(input({ limits: crowded }));
		expect(view).toContain("+150t/+60m · +160t/+60m · +170t/+60m · +180t/+60m · +190t/+60m · +200t/+60m · +210t/+60m · +220t/+60m (subagent.extendOptions)");
		expect(view).not.toContain("+130t/+60m");
	});

	it("says which rung a session budget hands to later runs without asking", () => {
		// It is the one ceiling answer that is in no config file, so the view has to name it or a human only ever
		// discovers it by having a run extended on the strength of a click they gave a while ago.
		const plain = buildConfigView(input({}));
		expect(plain).toContain("session budget: none");
		const view = buildConfigView(input({ sessionBudget: { turns: 200, minutes: 50 } }));
		expect(view).toContain("session budget: +200t/+50m — a later run that spends its budget is granted it without asking, once, on its own base; /subagentc budget forgets it");
		// It travels with the dialog's own settings, so `/subagentc limits` cannot state the rule and hide the exception.
		expect(buildConfigView(input({ sessionBudget: { turns: 20, minutes: 5 } }), "limits")).toContain("session budget: +20t/+5m");
	});
});
