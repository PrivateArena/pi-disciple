/**
 * The two readers of one file (plan step 20's deliberate duplication).
 *
 * `pi-gate/schema.ts::parseSubagentConfig` is the pure parser pi-gate uses; `pi-subagent/config-file.ts`
 * re-implements the same rules so the subagent still loads its limits with `pi-gate` deleted. Duplication is
 * only acceptable while they agree, so every rule the config can trip is fed to both here: the same accept,
 * the same clamp, the same error wording.
 */

import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { parseSubagentConfig, EXTEND_TURNS_CEILING as GATE_EXTEND_TURNS_CEILING, MAX_EXTEND_OPTIONS as GATE_MAX, ROLE_TIMEOUT_CEILING_MINUTES as GATE_RUNG_MINUTES_CEILING, ROLE_TURNS_CEILING as GATE_RUNG_TURNS_CEILING, SUBAGENT_TOOL_PROMPT_KEYS, SUBAGENT_TOOL_PROMPT_TOKENS } from "../../pi-gate/schema.ts";
import { ROLES } from "../roles.ts";
import { resolveExtensionSteps } from "../ceiling.ts";
import { DEFAULT_LIMITS, loadSubagentLimits, EXTEND_TURNS_CEILING, MAX_EXTEND_OPTIONS, MODEL_INHERIT_WORDS, ROLE_ID_PATTERN, ROLE_TIMEOUT_CEILING_MINUTES, ROLE_TURNS_CEILING, TOOL_PROMPT_KEYS, TOOL_PROMPT_TOKENS } from "../config-file.ts";
import { buildSeedText } from "../../pi-gate/config-seed.ts";
import { registerSubagentSeedProvider } from "../config-seed.ts";
import { tempDir } from "../../test/temp-sandbox.ts";

const dirs: string[] = [];

/** One agent dir holding `config`, read by both readers. */
function document(config: Record<string, unknown>): { cwd: string; agentDir: string; file: string } {
	const agentDir = tempDir("pi-sub-parity-");
	mkdirSync(join(agentDir, "extensions", "pi-disciple"), { recursive: true });
	const file = join(agentDir, "extensions", "pi-disciple", "config.json");
	writeFileSync(file, JSON.stringify({ subagent: config }), "utf8");
	dirs.push(agentDir);
	return { cwd: join(agentDir, "repo"), agentDir, file };
}

afterAll(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** The reader's per-file prefix stripped, so the two error lists are comparable. */
function stripFile(error: string, file: string): string {
	return error.replace(`${file}: `, "").replace("subagent.roles: ", "");
}

const CASES: [label: string, config: Record<string, unknown>][] = [
	["empty", {}],
	["numbers", { maxTurns: 4.9, timeoutMinutes: 0, maxResultBytes: -1, keepTranscripts: "20" }],
	["inherit words", { model: "inherit" }],
	["a real pin", { model: " kilo/kilo-auto/free " }],
	["a junk pin", { model: 7 }],
	["an unusable pin", { model: "/no-lead" }],
	["a built-in default role", { defaultRole: "GP" }],
	["a not-a-role word", { defaultRole: "my role!" }],
	["a partial role edit", { roles: { explore: { maxTurns: 6, description: " Survey ", prompt: "" } } }],
	["role id rules", { roles: { "Bad Name": { tools: ["read"] }, ok_role: { tools: [" read ", "subagent"] }, dupe: 3 } }],
	["role ceilings", { roles: { r: { maxTurns: ROLE_TURNS_CEILING + 5, timeoutMinutes: ROLE_TIMEOUT_CEILING_MINUTES + 1 } } }],
	["roles not an object", { roles: ["explore"] }],
	["everything at once", { enabled: false, delegationPrompt: false, maxTurns: 2, model: "session", roles: { auditor: { tools: ["read"], maxTurns: 3 } } }],
	["a non-boolean ceiling switch", { askToExtend: "yes" }],
	["a written extension ladder", { extendOptions: [{ turns: 50, minutes: 15 }, { turns: 20, minutes: 10 }] }],
	[
		"ladder rungs of the wrong shape",
		{ extendOptions: [{ turns: 50 }, { minutes: 10 }, 20, { turns: 0, minutes: 5 }, { turns: 500, minutes: 5 }, { turns: 40, minutes: 900 }, { turns: 30, minutes: 8 }] },
	],
	["a ladder that is not an array", { extendOptions: { turns: 50, minutes: 15 } }],
	["an empty ladder", { extendOptions: [] }],
	["dropped ladder rungs", { disableExtendTurns: [60, 100] }],
	["a bad drop list", { disableExtendTurns: [0, "60", 9999] }],
	["a drop list that is not an array", { disableExtendTurns: 60 }],
	[
		"role sampling",
		{
			roles: {
				explore: {
					thinkingLevel: "off",
					sampling: { temperature: 0.2, top_k: 20, do_sample: true, chat_template_kwargs: { use_audio: false } },
					samplingByThinkingLevel: { high: { temperature: 0.6 } },
				},
			},
		},
	],
	[
		"bad role sampling",
		{
			roles: {
				explore: { thinkingLevel: "hig", sampling: [1], samplingByThinkingLevel: [2] },
				r: { tools: ["read"], sampling: { "bad key": 1, top_p: 0.9 } },
			},
		},
	],
	["a sampling block that says nothing", { roles: { explore: { sampling: {} } } }],
	[
		"documentation keys inside the role table",
		{
			roles: {
				"==template": { tools: ["read"], sampling: { temperature: 0.2 } },
				explore: { maxTurns: 30, "==sampling": "{ temperature: 0.3 }", "==budget": "raised from the built-in" },
			},
		},
	],
	[
		"shipped-style documentation keys",
		{
			"==roles.<name>": { tools: ["read"], thinkingLevel: "off", sampling: { temperature: 0.2 } },
			"==entry.fields": "surface · pattern · action",
			roles: { explore: { maxTurns: 30 } },
		},
	],
	["a prototype-named sampling key", { roles: { r: { tools: ["read"], sampling: { ["__proto__"]: 1, top_k: 5 } } } }],
	[
		"a tool prompt block",
		{ tool: { description: "delegate to {{roleNames}}; default {{defaultRole}}", promptSnippet: "  child sessions ", promptGuidelines: ["one", "two"] } },
	],
	["a tool prompt block that is not an object", { tool: ["description"] }],
	[
		"tool prompt fields of the wrong shape",
		{ tool: { description: "", promptSnippet: 7, promptGuidelines: [], other: "x" } },
	],
	[
		"tool prompt placeholders outside the vocabulary",
		{ tool: { description: "{{role}}", promptGuidelines: ["fine", "{{rleName}}"] } },
	],
	["a report prompt template, one string", { reportPromptTemplate: "Lead with the verdict." }],
	["a report prompt template as a list of lines", { reportPromptTemplate: ["Lead with the verdict.", "Cite a file:line."] }],
	["a report prompt template with blank lines at the ends", { reportPromptTemplate: ["", " keep ", ""] }],
	["a report prompt template of the wrong shape", { reportPromptTemplate: 7 }],
	["a report prompt template with a line that is not a string", { reportPromptTemplate: ["ok", 7] }],
	["an empty report prompt template", { reportPromptTemplate: [] }],
	["a blank report prompt template", { reportPromptTemplate: "   " }],
	["a documentation-only tool prompt block", { tool: { "==description": "suggested rewording", "==comment": "inert" } }],
	["a tool block with nothing usable", { tool: {} }],
	["a null tool block", { tool: null }],
	["a tool block whose every bullet is bad", { tool: { promptGuidelines: ["{{a}}", "{{b}}"], promptSnippet: "kept" } }],
	["documentation keys beside live ones in a tool block", { tool: { "==description": "suggested rewording", description: "live text" } }],
	["a token spelling with spaces and case", { tool: { description: "{{ Roles }}", promptSnippet: "{{roles}}" } }],
	["the report guarantee and the debug log, switched off", { requireFinalReport: false, debugLog: false }],
	["the cut-report continuation, switched off", { continueCutReport: false }],
	["a non-boolean report switch", { requireFinalReport: "always" }],
	["a non-boolean cut switch", { continueCutReport: "never" }],
	["a debug log dir, trimmed", { debugLogDir: " /tmp/child-logs " }],
	["a debug log dir that is not a path", { debugLogDir: 7 }],
	["a blank debug log dir", { debugLogDir: "   " }],
	["the parallel knobs, on", { parallel: true, maxConcurrent: 2, poolTokens: 500000, minChildContextTokens: 32768 }],
	["maxConcurrent past its ceiling", { parallel: true, maxConcurrent: 12 }],
	["maxConcurrent of the wrong shape", { maxConcurrent: "three" }],
	["a pool of zero is a value", { poolTokens: 0 }],
	["a negative pool", { poolTokens: -5 }],
	["a pool that is not a number", { poolTokens: "big" }],
	["a minimum window of zero", { minChildContextTokens: 0 }],
	["a bash timeout of two minutes", { bashTimeoutSeconds: 120 }],
	["a bash timeout of zero is a value", { bashTimeoutSeconds: 0 }],
	["a negative bash timeout", { bashTimeoutSeconds: -5 }],
	["a bash timeout that is not a number", { bashTimeoutSeconds: "2m" }],
	["a non-boolean parallel switch", { parallel: "yes" }],
];

describe("the shipped duplication stays honest", () => {
	for (const [label, config] of CASES) {
		it(`agrees on ${label}`, () => {
			const pure = parseSubagentConfig(config, "test");
			const where = document(config);
			const file = loadSubagentLimits(where.cwd, false, where.agentDir);
			// Same accepted values, key for key.
			for (const key of ["enabled", "delegationPrompt", "askToExtend", "requireFinalReport", "continueCutReport", "debugLog", "debugLogDir", "reportPromptTemplate", "maxTurns", "timeoutMinutes", "maxResultBytes", "keepTranscripts", "model", "roles", "defaultRole", "tool", "extendOptions", "disableExtendTurns", "bashTimeoutSeconds"] as const) {
				if (pure.limits[key] === undefined) continue;
				expect(file.limits[key], key).toEqual(pure.limits[key]);
			}
			// Same refusals, in the same words. Only the shape rules are shared: the reader additionally settles
			// `defaultRole` and the forbidden tools against the table it built, which the pure parser has no.
			const shared = (error: string) =>
				!error.includes("defaultRole") &&
				!error.includes("names no role") &&
				!error.includes("a child may never reach") &&
				!error.includes("names a new role") &&
				// The "overrides a field pi sets itself" notices come from `applyRoleConfig`, which only the reader
				// runs — the pure parser has no role table to settle, so it cannot say them.
				!error.includes("overrides a field pi sets itself") &&
				// The ceiling ladder is additionally *settled* by the reader — a list too long for the dialog, or one
				// that removed every rung — which the pure parser has no dialog to measure against.
				!error.includes("ceiling dialog");
			const readerErrors = file.errors.map((error) => stripFile(error, where.file)).filter(shared);
			const parserErrors = pure.errors.map((error) => error.replace("test: ", "")).filter(shared);
			for (const error of parserErrors) expect(readerErrors.join(" | "), error).toContain(error);
			for (const error of readerErrors) expect(parserErrors.join(" | "), error).toContain(error);
		});
	}

	it("ships the ceiling switch on, in both readers", () => {
		// The dialog is the feature's whole value; a default that quietly turned it off would not be reported.
		expect(DEFAULT_LIMITS.askToExtend).toBe(true);
		const where = document({});
		expect(loadSubagentLimits(where.cwd, false, where.agentDir).limits.askToExtend).toBe(true);
		// The pure parser returns a partial: the caller owns the default, and both agree it is on.
		expect(parseSubagentConfig({}, "test").limits.askToExtend).toBeUndefined();
	});

	it("ships the report guarantee and the debug log on, in both readers", () => {
		// The guarantee is the feature: off by default it would be the bug the file exists to fix.
		expect(DEFAULT_LIMITS.requireFinalReport).toBe(true);
		expect(DEFAULT_LIMITS.continueCutReport).toBe(true);
		expect(DEFAULT_LIMITS.debugLog).toBe(true);
		const where = document({});
		const loaded = loadSubagentLimits(where.cwd, false, where.agentDir).limits;
		expect(loaded.requireFinalReport).toBe(true);
		expect(loaded.continueCutReport).toBe(true);
		expect(loaded.debugLog).toBe(true);
		// And no path is written anywhere by default: `debugLogDir` is the machine's own temp dir, resolved at use.
		expect(DEFAULT_LIMITS.debugLogDir).toBeUndefined();
		expect(loaded.debugLogDir).toBeUndefined();
		// The pure parser returns a partial: both readers default it the same way.
		expect(parseSubagentConfig({}, "test").limits.requireFinalReport).toBeUndefined();
	});

	it("mirrors the vocabulary constants", () => {
		expect(ROLE_ID_PATTERN.test("general-purpose")).toBe(true);
		expect(ROLE_ID_PATTERN.test("Good Role")).toBe(false);
		expect(MODEL_INHERIT_WORDS).toContain("inherit");
		// The placeholder vocabulary both the parser and the renderer work from, one list per reader.
		expect(TOOL_PROMPT_TOKENS).toEqual(SUBAGENT_TOOL_PROMPT_TOKENS);
		expect(TOOL_PROMPT_KEYS).toEqual(SUBAGENT_TOOL_PROMPT_KEYS);
		// The bounds a ceiling rung is checked against, same numbers in both readers: a drift would let one reader
		// accept a rung the other refuses, which is a rung the dialog may never have offered.
		expect(MAX_EXTEND_OPTIONS).toBe(GATE_MAX);
		expect(EXTEND_TURNS_CEILING).toBe(GATE_EXTEND_TURNS_CEILING);
		expect(ROLE_TURNS_CEILING).toBe(GATE_RUNG_TURNS_CEILING);
		expect(ROLE_TIMEOUT_CEILING_MINUTES).toBe(GATE_RUNG_MINUTES_CEILING);
	});
});

describe("subagent.extendOptions in the file", () => {
	it("lets the project ladder replace the global one outright, and applies both drop lists", () => {
		const where = document({ extendOptions: [{ turns: 50, minutes: 15 }, { turns: 20, minutes: 10 }], disableExtendTurns: [100] });
		mkdirSync(join(where.cwd, ".pi", "extensions", "pi-disciple"), { recursive: true });
		writeFileSync(
			join(where.cwd, ".pi", "extensions", "pi-disciple", "config.json"),
			JSON.stringify({ subagent: { extendOptions: [{ turns: 200, minutes: 90 }, { turns: 30, minutes: 8 }], disableExtendTurns: [30] } }),
			"utf8",
		);
		const loaded = loadSubagentLimits(where.cwd, true, where.agentDir);
		expect(loaded.errors).toEqual([]);
		// A written list is the whole ladder, so the project file's two rungs are the ladder: no shipped rung and no
		// global rung is merged in behind it. The drop lists still concatenate across files.
		expect(loaded.limits.extendOptions).toEqual([{ turns: 200, minutes: 90 }, { turns: 30, minutes: 8 }]);
		expect(loaded.limits.disableExtendTurns).toEqual([100, 30]);
		expect(resolveExtensionSteps(loaded.limits.extendOptions, loaded.limits.disableExtendTurns).map((step) => [step.turns, step.minutes])).toEqual([
			[200, 90],
		]);
		expect(loaded.origins.extendOptions).toContain("config.json");
	});

	it("reports a drop list that emptied the written ladder and keeps the ladder it wrote", () => {
		const where = document({ extendOptions: [{ turns: 200, minutes: 90 }], disableExtendTurns: [200] });
		const loaded = loadSubagentLimits(where.cwd, false, where.agentDir);
		// A dialog with nothing to offer is the ceiling switch left half-on, so the drops are ignored and said so.
		expect(loaded.errors.join(" ")).toContain("removes every rung");
		expect(loaded.limits.disableExtendTurns).toBeUndefined();
		expect(resolveExtensionSteps(loaded.limits.extendOptions, loaded.limits.disableExtendTurns)).toEqual([{ turns: 200, minutes: 90 }]);
	});

	it("writes exactly the ladder it was asked for, rung for rung", () => {
		// The shipped rungs are not merged in behind a written list, so a rung count is the count the dialog offers —
		// which is what the user's own 8-rung ladder needs to survive a file that names 900 turns.
		const written = [20, 40, 60, 80, 100, 200, 250, 900].map((turns) => ({ turns, minutes: { 20: 5, 40: 10, 60: 15, 80: 20, 100: 25, 200: 50, 250: 60, 900: 90 }[turns]! }));
		const where = document({ extendOptions: written });
		const loaded = loadSubagentLimits(where.cwd, false, where.agentDir);
		expect(loaded.errors).toEqual([]);
		expect(resolveExtensionSteps(loaded.limits.extendOptions, loaded.limits.disableExtendTurns).map((step) => step.turns)).toEqual([
			20, 40, 60, 80, 100, 200, 250, 900,
		]);
	});

	it("reports a ladder too long for the dialog and keeps the largest rungs", () => {
		const extra = [120, 130, 140, 150, 160, 170, 180, 190, 200, EXTEND_TURNS_CEILING].map((turns) => ({ turns, minutes: 60 }));
		const where = document({ extendOptions: extra });
		const loaded = loadSubagentLimits(where.cwd, false, where.agentDir);
		expect(loaded.errors.join(" ")).toContain(`at most ${MAX_EXTEND_OPTIONS} rungs`);
		const ladder = resolveExtensionSteps(loaded.limits.extendOptions, loaded.limits.disableExtendTurns);
		expect(ladder).toHaveLength(MAX_EXTEND_OPTIONS);
		// The two smallest written rungs go, the rope the human wrote for stays, and re-resolving is a no-op.
		expect(ladder.map((step) => step.turns)).toEqual([140, 150, 160, 170, 180, 190, 200, EXTEND_TURNS_CEILING]);
		expect(resolveExtensionSteps(loaded.limits.extendOptions, loaded.limits.disableExtendTurns)).toEqual(ladder);
	});

	it("reports a drop list that removed every rung and keeps the shipped ladder", () => {
		const where = document({ disableExtendTurns: [20, 40, 60, 100] });
		const loaded = loadSubagentLimits(where.cwd, false, where.agentDir);
		expect(loaded.errors.join(" ")).toContain("removes every rung");
		expect(loaded.limits.disableExtendTurns).toBeUndefined();
		expect(resolveExtensionSteps(loaded.limits.extendOptions, loaded.limits.disableExtendTurns).map((step) => step.turns)).toEqual([20, 40, 60, 100]);
	});

	it("leaves the shipped config on the shipped ladder", () => {
		const where = document({});
		const loaded = loadSubagentLimits(where.cwd, false, where.agentDir);
		expect(loaded.limits.extendOptions).toBeUndefined();
		expect(loaded.limits.disableExtendTurns).toBeUndefined();
		expect(resolveExtensionSteps().map((step) => [step.turns, step.minutes])).toEqual([
			[20, 5],
			[40, 10],
			[60, 15],
			[100, 25],
		]);
		expect(DEFAULT_LIMITS.extendOptions).toBeUndefined();
	});
});

describe("subagent.roles in the file", () => {
	it("makes a new role callable and shows it in the effective table", () => {
		const where = document({ roles: { auditor: { tools: ["read", "grep"], description: "Compliance read-through", maxTurns: 4 } } });
		const loaded = loadSubagentLimits(where.cwd, false, where.agentDir);
		expect(loaded.errors).toEqual([]);
		expect(loaded.effectiveRoles.auditor).toMatchObject({ allowTools: ["read", "grep"], maxTurns: 4, description: "Compliance read-through" });
		expect(loaded.roleOrigins.auditor).toBe(where.file);
		expect(loaded.effectiveRoles.explore?.allowTools).toEqual(ROLES.explore.allowTools);
	});

	it("accepts a default role that only the config defines, and refuses one nothing defines", () => {
		const good = document({ defaultRole: "auditor", roles: { auditor: { tools: ["read"] } } });
		const loaded = loadSubagentLimits(good.cwd, false, good.agentDir);
		expect(loaded.errors).toEqual([]);
		expect(loaded.limits.defaultRole).toBe("auditor");

		const bad = document({ defaultRole: "auditor" });
		const refused = loadSubagentLimits(bad.cwd, false, bad.agentDir);
		expect(refused.limits.defaultRole).toBe(DEFAULT_LIMITS.defaultRole);
		expect(refused.errors.join(" ")).toContain('subagent.defaultRole "auditor" names no role');
	});

	it("merges the project file over the global one per role and per field", () => {
		const where = document({ roles: { auditor: { tools: ["read"], maxTurns: 4 }, explore: { maxTurns: 9 } } });
		mkdirSync(join(where.cwd, ".pi", "extensions", "pi-disciple"), { recursive: true });
		writeFileSync(
			join(where.cwd, ".pi", "extensions", "pi-disciple", "config.json"),
			JSON.stringify({ subagent: { roles: { auditor: { maxTurns: 7 }, explorer: { tools: ["ls"] } } } }),
			"utf8",
		);
		const merged = loadSubagentLimits(where.cwd, true, where.agentDir);
		expect(merged.errors).toEqual([]);
		expect(merged.effectiveRoles.auditor).toMatchObject({ allowTools: ["read"], maxTurns: 7 });
		expect(merged.effectiveRoles.explore.maxTurns).toBe(9);
		expect(Object.keys(merged.effectiveRoles)).toEqual(["explore", "general-purpose", "review", "plan", "verify", "auditor", "explorer"]);
	});

	it("loads the generated seed, error-free and privilege-free", () => {
		// The reader is what a real session uses, and the seed is a full restatement of the five built-ins plus
		// inert sampling suggestions: it must parse silently and must add no role, no tool, no retune.
		registerSubagentSeedProvider();
		const { text, errors } = buildSeedText();
		expect(errors).toEqual([]);
		const agentDir = tempDir("pi-sub-seed-");
		mkdirSync(join(agentDir, "extensions", "pi-disciple"), { recursive: true });
		writeFileSync(join(agentDir, "extensions", "pi-disciple", "config.json"), text, "utf8");
		const loaded = loadSubagentLimits(join(agentDir, "repo"), false, agentDir);
		expect(loaded.errors).toEqual([]);
		expect(Object.keys(loaded.effectiveRoles).sort()).toEqual(["explore", "general-purpose", "plan", "review", "verify"]);
		for (const name of ["explore", "general-purpose", "review", "plan", "verify"] as const) {
			const role = loaded.effectiveRoles[name]!;
			expect(role.allowTools, name).toEqual(ROLES[name].allowTools);
			expect(role.description, name).toBe(ROLES[name].description);
			expect(role.prompt, name).toBe(ROLES[name].prompt);
			expect(role.sampling, name).toBeUndefined();
			expect(role.samplingByThinkingLevel, name).toBeUndefined();
			expect(role.thinkingLevel, name).toBeUndefined();
		}
		expect(loaded.limits.maxTurns).toBe(DEFAULT_LIMITS.maxTurns);
		expect(loaded.limits.defaultRole).toBe("explore");
	});

	it("an inherit word clears a pin the other file set", () => {
		const where = document({ model: "kilo/kilo-auto/free" });
		mkdirSync(join(where.cwd, ".pi", "extensions", "pi-disciple"), { recursive: true });
		writeFileSync(join(where.cwd, ".pi", "extensions", "pi-disciple", "config.json"), JSON.stringify({ subagent: { model: "inherit" } }), "utf8");
		const loaded = loadSubagentLimits(where.cwd, true, where.agentDir);
		expect(loaded.errors).toEqual([]);
		expect(loaded.limits.model).toBeUndefined();
		expect(loaded.origins.model).toBeUndefined();
	});
});
