import { describe, expect, it } from "vitest";
import { DEFAULT_GATE_CONFIG, DEFAULT_LOOP_CONFIG, DEFAULT_SUBAGENT_LIMITS, EXTEND_TURNS_CEILING, flattenPermission, MAX_CALLS_CEILING, mergeLoopConfigs, parseGateConfig, parseLoopConfig, parseSubagentConfig, PI_NESTED_CALL_RECORD_LIMIT, ROLE_TIMEOUT_CEILING_MINUTES, ROLE_TURNS_CEILING } from "../schema.ts";
import { applyRoleConfig, ROLES } from "../../pi-subagent/roles.ts";
import { buildSeedText } from "../config-seed.ts";
import { registerSubagentSeedProvider } from "../../pi-subagent/config-seed.ts";

describe("parseGateConfig", () => {
	it("parses the shipped document", () => {
		const parsed = parseGateConfig({ gate: { enabled: true, reviewLog: true, promptTimeoutMs: 30_000, permission: { "*": "allow", bash: { "*": "ask" } } } }, "test");
		expect(parsed.errors).toEqual([]);
		expect(parsed.config).toEqual({ enabled: true, reviewLog: true, promptTimeoutMs: 30_000, permission: { "*": "allow", bash: { "*": "ask" } } });
		expect(parsed.entries).toEqual([
			{ surface: "*", pattern: "*", action: "allow" },
			{ surface: "bash", pattern: "*", action: "ask" },
		]);
	});

	it("records an error and contributes no rule for a malformed surface", () => {
		const parsed = parseGateConfig({ gate: { permission: { bash: 42, read: { "*": "maybe" }, ls: "allow" } } }, "test");
		expect(parsed.entries).toEqual([{ surface: "ls", pattern: "*", action: "allow" }]);
		expect(parsed.errors).toHaveLength(2);
	});

	it("keeps pattern order, which is the rule precedence", () => {
		const parsed = parseGateConfig({ gate: { permission: { bash: { "*": "ask", "git *": "allow", "git push *": "deny" } } } }, "test");
		expect(parsed.entries.map((entry) => entry.pattern)).toEqual(["*", "git *", "git push *"]);
	});

	it("reports malformed grants instead of dropping the whole policy", () => {
		const parsed = parseGateConfig({ gate: { permission: { bash: "ask" }, grants: { global: [{ surface: "bash", pattern: "ls", action: "yes" }, { surface: "bash", pattern: "go *" }] } } }, "test");
		expect(parsed.grants.global).toEqual([]);
		expect(parsed.errors).toHaveLength(2);
		expect(parsed.entries).toHaveLength(1);
	});

describe("rule advice", () => {
	it("reads the { action, message } form of a pattern", () => {
		const parsed = parseGateConfig({ gate: { permission: { bash: { "find / *": { action: "deny", message: "Name a directory in the workspace." } } } } }, "test");
		expect(parsed.errors).toEqual([]);
		expect(parsed.entries).toEqual([{ surface: "bash", pattern: "find / *", action: "deny", message: "Name a directory in the workspace." }]);
	});

	it("takes `reason` as an alias, so a line copied from the deny list keeps its sentence", () => {
		const parsed = parseGateConfig({ gate: { permission: { path: { "/": { action: "deny", reason: "Broad scan." } } } } }, "test");
		expect(parsed.entries).toEqual([{ surface: "path", pattern: "/", action: "deny", message: "Broad scan." }]);
	});

	it("keeps a rule whose advice is unreadable and says so", () => {
		const parsed = parseGateConfig({ gate: { permission: { bash: { "ls *": { action: "deny", message: 7 } } } } }, "test");
		expect(parsed.entries).toEqual([{ surface: "bash", pattern: "ls *", action: "deny" }]);
		expect(parsed.errors.join(" ")).toContain('["ls *"].message must be a non-empty string');
	});

	it("refuses an action slot that is neither an action nor { action, … }", () => {
		const parsed = parseGateConfig({ gate: { permission: { bash: { "ls *": { message: "no action" } } } } }, "test");
		expect(parsed.entries).toEqual([]);
		expect(parsed.errors.join(" ")).toContain('is not "allow"|"ask"|"deny" or { "action": …, "message": … }');
	});

	it("warns about a rule object written one level too high, which would be a dead pattern", () => {
		const parsed = parseGateConfig({ gate: { permission: { bash: { action: "deny", "*": "ask" } } } }, "test");
		expect(parsed.errors.join(" ")).toContain("looks like a rule object written one level too high");
	});

	it("parses the advice on a hand-written grant too, in both shapes", () => {
		const nested = parseGateConfig({ gate: { grants: { global: [{ surface: "bash", pattern: "git *", action: { action: "allow", message: "Commit with the make target." } }] } } }, "test");
		expect(nested.errors).toEqual([]);
		expect(nested.grants.global).toEqual([{ surface: "bash", pattern: "git *", action: "allow", message: "Commit with the make target." }]);
		// The shape the grant WRITER puts back into the file: the advice as a sibling of the bare action.
		const sibling = parseGateConfig({ gate: { grants: { global: [{ surface: "bash", pattern: "git *", action: "allow", message: "Commit with the make target." }] } } }, "test");
		expect(sibling.errors).toEqual([]);
		expect(sibling.grants.global).toEqual([{ surface: "bash", pattern: "git *", action: "allow", message: "Commit with the make target." }]);
	});
});

	it("parses the deny list: a bare pattern, an entry, and the two spellings of advice", () => {
		const parsed = parseGateConfig({ gate: { deny: ["169.254.169.254", { surface: "path", pattern: "~/.ssh/*", message: "Keys are not for reading." }, { surface: "bash", pattern: "shutdown *", reason: "Not from an agent." }] } }, "test");
		expect(parsed.errors).toEqual([]);
		expect(parsed.deny).toEqual([
			{ surface: "*", pattern: "169.254.169.254", action: "deny" },
			{ surface: "path", pattern: "~/.ssh/*", action: "deny", message: "Keys are not for reading." },
			{ surface: "bash", pattern: "shutdown *", action: "deny", message: "Not from an agent." },
		]);
	});

	it("says so when the list is written under its old name, and loads it anyway", () => {
		const parsed = parseGateConfig({ gate: { hardDeny: [{ pattern: "evil.test" }], deny: [{ pattern: "other.test" }] } }, "test");
		expect(parsed.deny.map((entry) => entry.pattern)).toEqual(["other.test", "evil.test"]);
		expect(parsed.errors.join(" ")).toContain("gate.hardDeny is now gate.deny");
	});

	it("refuses an action on a deny entry instead of silently dropping the ask the author meant", () => {
		const parsed = parseGateConfig({ gate: { deny: [{ pattern: "docker *", action: "ask" }] } }, "test");
		expect(parsed.deny).toHaveLength(1);
		expect(parsed.deny[0]?.action).toBe("deny");
		expect(parsed.errors.join(" ")).toContain("every gate.deny entry is a deny");
	});

	it("accepts an empty document", () => {
		expect(parseGateConfig(undefined, "test").errors).toEqual([]);
		expect(parseGateConfig({ nothing: true }, "test").errors).toEqual([]);
	});
});

describe("parseSubagentConfig", () => {
	it("parses positive numbers only", () => {
		const parsed = parseSubagentConfig({ maxTurns: 5, timeoutMinutes: -1, maxResultBytes: 1000.9, keepTranscripts: "20" }, "test");
		expect(parsed.limits).toEqual({ maxTurns: 5, maxResultBytes: 1000 });
		expect(parsed.errors).toHaveLength(2);
	});

	it("parses the call budget, and caps a value too big to be anything but a typo", () => {
		expect(parseSubagentConfig({ maxCalls: 900 }, "test").limits).toEqual({ maxCalls: 900 });
		const capped = parseSubagentConfig({ maxCalls: 50_000 }, "test");
		expect(capped.limits.maxCalls).toBe(MAX_CALLS_CEILING);
		expect(capped.errors.join(" ")).toContain(`subagent.maxCalls is capped at ${MAX_CALLS_CEILING}`);
		const refused = parseSubagentConfig({ maxCalls: 0 }, "test");
		expect(refused.limits.maxCalls).toBeUndefined();
		expect(refused.errors.join(" ")).toContain("subagent.maxCalls must be a positive number");
	});

	it("ships a call budget equal to pi's own record bound", () => {
		// The default is not a number this extension invented: it is where pi starts dropping the parent's
		// record of a child's calls, so a shipped run never produces evidence nobody keeps.
		expect(DEFAULT_SUBAGENT_LIMITS.maxCalls).toBe(PI_NESTED_CALL_RECORD_LIMIT);
		expect(PI_NESTED_CALL_RECORD_LIMIT).toBe(256);
	});

	it("parses a model pin and rejects a non-string one", () => {
		expect(parseSubagentConfig({ model: " local/qwen3.8-flash-next " }, "test").limits).toEqual({ model: "local/qwen3.8-flash-next" });
		const bad = parseSubagentConfig({ model: false }, "test");
		expect(bad.limits.model).toBeUndefined();
		expect(bad.errors.join(" ")).toContain("subagent.model");
	});

	it("parses the default role and the delegation prompt switch", () => {
		expect(parseSubagentConfig({ defaultRole: " Explore ", delegationPrompt: false }, "test").limits).toEqual({
			defaultRole: "explore",
			delegationPrompt: false,
		});
		// A word that is a legal role id but names no built-in is kept: `subagent.roles` may define it, and the
		// reader holding the whole table is what refuses it (`pi-subagent/config-file.ts::finish`).
		const configRole = parseSubagentConfig({ defaultRole: "browse", delegationPrompt: "yes" }, "test");
		expect(configRole.limits.defaultRole).toBe("browse");
		expect(configRole.limits.delegationPrompt).toBeUndefined();
		expect(configRole.errors).toHaveLength(1);
		// Punctuation a role id cannot contain is refused here, so it never reaches a table lookup.
		const worse = parseSubagentConfig({ defaultRole: "my role!" }, "test");
		expect(worse.limits.defaultRole).toBeUndefined();
		expect(worse.errors.join(" ")).toContain("defaultRole");
	});

	it("defaults an unnamed call to general-purpose and delegates the prompt decision to config", () => {
		// general-purpose is the parent's own tool set, so a role the model forgot adds no permission.
		expect(DEFAULT_SUBAGENT_LIMITS.defaultRole).toBe("general-purpose");
		expect(DEFAULT_SUBAGENT_LIMITS.delegationPrompt).toBe(true);
	});

	it("parses the ceiling-extension switch, and refuses a non-boolean", () => {
		// Asking is the default: the budgets are guesses, and a human watching is the one who knows.
		expect(DEFAULT_SUBAGENT_LIMITS.askToExtend).toBe(true);
		expect(parseSubagentConfig({ askToExtend: false }, "test").limits.askToExtend).toBe(false);
		const junk = parseSubagentConfig({ askToExtend: "yes" }, "test");
		expect(junk.limits.askToExtend).toBeUndefined();
		expect(junk.errors.join(" ")).toContain("subagent.askToExtend must be a boolean");
	});

	it("parses a written extension ladder, rung by rung", () => {
		// A written list replaces the shipped ladder in `pi-subagent/ceiling.ts`; the parser only checks shape, so one
		// bad rung cannot take the good ones with it.
		const good = parseSubagentConfig(
			{ extendOptions: [{ turns: 50, minutes: 15 }, { turns: ROLE_TURNS_CEILING, minutes: 50 }, { turns: EXTEND_TURNS_CEILING, minutes: ROLE_TIMEOUT_CEILING_MINUTES }] },
			"test",
		);
		expect(good.errors).toEqual([]);
		expect(good.limits.extendOptions).toEqual([{ turns: 50, minutes: 15 }, { turns: ROLE_TURNS_CEILING, minutes: 50 }, { turns: EXTEND_TURNS_CEILING, minutes: ROLE_TIMEOUT_CEILING_MINUTES }]);
		// A rung may name more turns than any role may be configured to spend — it is a figure a human clicks while
		// watching a run, not one the file hands out on its own — but its minutes stay inside the role bound.
		expect(EXTEND_TURNS_CEILING).toBeGreaterThan(ROLE_TURNS_CEILING);

		const bad = parseSubagentConfig(
			{
				extendOptions: [
					{ turns: 50 },
					"30",
					{ turns: 0, minutes: 5 },
					{ turns: EXTEND_TURNS_CEILING + 1, minutes: 5 },
					{ turns: 40, minutes: 999 },
					{ turns: 30, minutes: 8 },
				],
			},
			"test",
		);
		expect(bad.limits.extendOptions).toEqual([{ turns: 30, minutes: 8 }]);
		expect(bad.errors.join(" ")).toContain("subagent.extendOptions[0].minutes must be a number in 1..120");
		expect(bad.errors.join(" ")).toContain("subagent.extendOptions[1] must be { turns, minutes }");
		expect(bad.errors.join(" ")).toContain(`subagent.extendOptions[3].turns must be a number in 1..${EXTEND_TURNS_CEILING}`);
		expect(bad.errors.join(" ")).toContain("subagent.extendOptions[4].minutes must be a number in 1..120");

		for (const value of [[], "20/5", { turns: 50, minutes: 15 }, null]) {
			const refused = parseSubagentConfig({ extendOptions: value }, "test");
			expect(refused.limits.extendOptions, JSON.stringify(value)).toBeUndefined();
			if (value !== null) expect(refused.errors.join(" "), JSON.stringify(value)).toContain("subagent.extendOptions must be a non-empty array");
		}
	});

	it("parses the rungs subagent.disableExtendTurns drops", () => {
		expect(parseSubagentConfig({ disableExtendTurns: [60, 100] }, "test").limits.disableExtendTurns).toEqual([60, 100]);
		const bad = parseSubagentConfig({ disableExtendTurns: [0, "60", 9999] }, "test");
		expect(bad.limits.disableExtendTurns).toBeUndefined();
		expect(bad.errors).toHaveLength(3);
		expect(parseSubagentConfig({ disableExtendTurns: [] }, "test").errors.join(" ")).toContain("must be a non-empty array of turn counts");
	});
});

describe("subagent.roles", () => {
	it("keeps an entry that is a usable partial edit", () => {
		const parsed = parseSubagentConfig({ roles: { explore: { maxTurns: 8.7, description: " Survey " } } }, "test");
		expect(parsed.errors).toEqual([]);
		expect(parsed.limits.roles).toEqual({ explore: { maxTurns: 8, description: "Survey" } });
	});

	it("reports a malformed entry without losing the entries beside it", () => {
		const parsed = parseSubagentConfig(
			{
				roles: {
					"Good Role": { tools: ["read"] },
					bad: "nope",
					only: { maxTurns: ROLE_TURNS_CEILING + 1, timeoutMinutes: 3, prompt: "   " },
					ok: { tools: ["read", " grep "] },
				},
			},
			"test",
		);
		expect(parsed.limits.roles).toEqual({ only: { timeoutMinutes: 3 }, ok: { tools: ["read", "grep"] } });
		const text = parsed.errors.join(" | ");
		expect(text).toContain(`subagent.roles key "Good Role" must match`);
		expect(text).toContain("roles.bad must be an object");
		expect(text).toContain(`maxTurns must be a number in 1..${ROLE_TURNS_CEILING}`);
		expect(text).toContain("roles.only.prompt must be a non-empty string");
	});

	it("refuses two ids a role lookup could not tell apart", () => {
		const parsed = parseSubagentConfig({ roles: { my_role: { tools: ["read"] }, "my-role": { tools: ["read"] } } }, "test");
		expect(Object.keys(parsed.limits.roles ?? {})).toEqual(["my_role"]);
		expect(parsed.errors.join(" ")).toContain("collides with");
	});

	it("refuses the whole section when it is not an object", () => {
		const parsed = parseSubagentConfig({ roles: ["explore"] }, "test");
		expect(parsed.limits.roles).toBeUndefined();
		expect(parsed.errors.join(" ")).toContain("subagent.roles must be an object");
	});

	it("reads a role's sampling params and thinking level", () => {
		// Values are the server's vocabulary, not pi's, so they pass through untouched — including the
		// structured ones a Qwen-style endpoint wants.
		const parsed = parseSubagentConfig(
			{
				roles: {
					explore: {
						thinkingLevel: " Off ",
						sampling: { temperature: 0.2, top_p: 0.9, top_k: 20, min_p: 0, do_sample: true, repetition_penalty: 1.05, chat_template_kwargs: { use_audio: false } },
						samplingByThinkingLevel: { xhigh: { temperature: 0.6 }, off: { temperature: 1 } },
					},
				},
			},
			"test",
		);
		expect(parsed.errors).toEqual([]);
		expect(parsed.limits.roles).toEqual({
			explore: {
				thinkingLevel: "off",
				sampling: { temperature: 0.2, top_p: 0.9, top_k: 20, min_p: 0, do_sample: true, repetition_penalty: 1.05, chat_template_kwargs: { use_audio: false } },
				samplingByThinkingLevel: { xhigh: { temperature: 0.6 }, off: { temperature: 1 } },
			},
		});
	});

	it("refuses the sampling shapes that could never reach a server, key by key", () => {
		const parsed = parseSubagentConfig(
			{
				roles: {
					explore: { thinkingLevel: "hig", sampling: ["temperature"], samplingByThinkingLevel: { hig: { temperature: 0 } } },
					deep: { tools: ["read"], sampling: { "top k": 20, temperature: Number.NaN, top_p: 0.9 } },
					proto: { tools: ["read"], sampling: { ["__proto__"]: 1, constructor: 2, top_k: 5 } },
				},
			},
			"test",
		);
		const text = parsed.errors.join(" | ");
		expect(text).toContain("roles.explore.thinkingLevel must be one of off, minimal, low, medium, high, xhigh, max");
		expect(text).toContain("roles.explore.sampling must be an object of request-body params");
		expect(text).toContain(`samplingByThinkingLevel key "hig" is not a thinking level`);
		expect(text).toContain(`sampling key "top k" is not a request-body field name`);
		expect(text).toContain("sampling.temperature must be a finite number");
		// A bag key that is really a prototype write would vanish from the body and pollute the object instead.
		expect(text).toContain(`sampling key "__proto__" is not a request-body field name`);
		expect(text).toContain(`sampling key "constructor" is not a request-body field name`);
		// The refusals cost only themselves: the one usable key survives.
		expect(parsed.limits.roles?.deep).toEqual({ tools: ["read"], sampling: { top_p: 0.9 } });
		expect(parsed.limits.roles?.proto).toEqual({ tools: ["read"], sampling: { top_k: 5 } });
		expect(parsed.limits.roles?.explore).toEqual({});
	});
});

describe("subagent.model", () => {
	it("treats an inherit word as no pin, which is what lets the shipped file show the key", () => {
		for (const word of ["inherit", "INHERIT", "session", "parent", "default", "inherited"]) {
			const parsed = parseSubagentConfig({ model: word }, "test");
			expect(parsed.errors).toEqual([]);
			expect(parsed.limits.model).toBeUndefined();
		}
		expect(parseSubagentConfig({ model: "kilo/kilo-auto/free" }, "test").limits.model).toBe("kilo/kilo-auto/free");
		const bad = parseSubagentConfig({ model: 7 }, "test");
		expect(bad.limits.model).toBeUndefined();
		expect(bad.errors.join(" ")).toContain("subagent.model");
	});
});

/**
 * The seed documents the keys it does not set as `"==key": <example>` — inert to both parsers, and
 * the assertions below are about the live configuration, so the documentation keys come back out first.
 */
function stripDocs<T>(value: T): T {
	if (Array.isArray(value)) return value.map((item) => stripDocs(item)) as unknown as T;
	if (value && typeof value === "object") {
		const out: Record<string, unknown> = {};
		for (const [key, item] of Object.entries(value)) if (!key.startsWith("==")) out[key] = stripDocs(item);
		return out as T;
	}
	return value;
}

describe("defaults", () => {
	it("matches the generated seed document, whose placeholders change nothing", () => {
		// The seed is generated from the constants below, so this test no longer guards a hand-written file: it
		// guards that the generator produces what the code says, error-free, and that its documentation keys stay inert.
		registerSubagentSeedProvider();
		expect(buildSeedText().errors).toEqual([]);
		const raw = JSON.parse(buildSeedText().text);
		const shipped = stripDocs(raw);
		expect(shipped.gate.permission).toEqual(DEFAULT_GATE_CONFIG.permission);
		expect(shipped.gate.enabled).toBe(DEFAULT_GATE_CONFIG.enabled);
		expect(shipped.gate.reviewLog).toBe(DEFAULT_GATE_CONFIG.reviewLog);
		expect(shipped.gate.promptTimeoutMs).toBe(DEFAULT_GATE_CONFIG.promptTimeoutMs);
		expect(shipped.gate.grants).toEqual({ global: [], project: [] });
		// The loop guard's block is its own defaults, and reading the file's block still yields them: a
		// documentation key that re-typed a value, or a bare name that parsed into a dead pattern, would show here.
		expect(shipped.gate.loop).toEqual(DEFAULT_LOOP_CONFIG);
		expect(mergeLoopConfigs([parseLoopConfig(raw.gate.loop, "seed gate.loop", [])])).toEqual(DEFAULT_LOOP_CONFIG);

		// Reading the seed as shipped must be silent and must yield exactly the rules of the stripped document:
		// a documentation key that produced an error (degraded config, floor on every call) or a live rule would
		// turn the file's own comments into behaviour.
		const rawGate = parseGateConfig(raw, "seed");
		expect(rawGate.errors).toEqual([]);
		expect(rawGate.entries.filter((entry) => !entry.surface.startsWith("=="))).toEqual(flattenPermission(DEFAULT_GATE_CONFIG.permission));
		const rawLimits = parseSubagentConfig(raw.subagent, "seed");
		expect(rawLimits.errors).toEqual([]);

		// Every configurable `subagent` key is spelled out, so the block is the defaults plus the seed's own
		// stated choices — and nothing else. "model": "inherit" is an explicit no-pin, so it is not one.
		// The real choices: an unnamed delegation runs the read-only role, the role budgets are written out under
		// the ceiling, and the reporting template ships the two house rules.
		const parsed = parseSubagentConfig(shipped.subagent, "seed");
		expect(rawLimits.limits).toEqual(parsed.limits);
		expect(parsed.errors).toEqual([]);
		expect(parsed.limits).toEqual({ ...DEFAULT_SUBAGENT_LIMITS, defaultRole: "explore", roles: shipped.subagent.roles, tool: shipped.subagent.tool, reportPromptTemplate: shipped.subagent.reportPromptTemplate });
		// The tool declaration is spelled out so a human can reword it here instead of in code — and only the three
		// strings pi renders from a registered tool may appear; `registration.test.ts` checks their text.
		expect(Object.keys(shipped.subagent.tool).sort()).toEqual(["description", "promptGuidelines", "promptSnippet"]);
		// The written role table re-states the five built-ins in full and adds nothing: no new role, no new tool,
		// no rewritten prompt, no sampling bag. A seed that added privilege or retuned a request would fail
		// here, not in a running session.
		const effective = applyRoleConfig(parsed.limits.roles).roles;
		expect(Object.keys(effective).sort()).toEqual(["explore", "general-purpose", "plan", "review", "verify"]);
		for (const name of ["explore", "general-purpose", "review", "plan", "verify"] as const) {
			expect(effective[name].allowTools, name).toEqual(ROLES[name].allowTools);
			expect(effective[name].description, name).toBe(ROLES[name].description);
			expect(effective[name].prompt, name).toBe(ROLES[name].prompt);
			expect(effective[name].maxTurns, name).toBeGreaterThanOrEqual(ROLES[name].maxTurns);
			expect(effective[name].timeoutMinutes, name).toBe(ROLES[name].timeoutMinutes);
			// The entries are templates, so they spell out every built-in field the file could tighten — but only
			// budgets differ from `roles.ts`, and nothing ships a request-body retune.
			const written = shipped.subagent.roles[name];
			expect(Object.keys(written).sort(), name).toEqual(["description", "maxTurns", "prompt", "timeoutMinutes", "tools"]);
			expect(written.tools, name).toEqual(ROLES[name].allowTools);
			expect(written.description, name).toBe(ROLES[name].description);
			expect(written.prompt, name).toBe(ROLES[name].prompt);
			expect(parsed.limits.roles?.[name]?.sampling, name).toBeUndefined();
			expect(parsed.limits.roles?.[name]?.samplingByThinkingLevel, name).toBeUndefined();
			expect(parsed.limits.roles?.[name]?.thinkingLevel, name).toBeUndefined();
			expect(effective[name].sampling, name).toBeUndefined();
			expect(effective[name].samplingByThinkingLevel, name).toBeUndefined();
			expect(effective[name].thinkingLevel, name).toBeUndefined();
			// Every sampling bag the seed suggests for this role is a documentation key: a suggestion that reached a
			// real key would change what children send, which is exactly what these strings let a human decide.
			const docs = Object.keys(raw.subagent.roles[name]).filter((key) => key.startsWith("=="));
			expect(docs.join(" "), name).toContain("sampling");
		}
	});

	it("asks for bash by default and allows the read-only tools", () => {
		expect(flattenPermission(DEFAULT_GATE_CONFIG.permission)).toContainEqual({ surface: "bash", pattern: "*", action: "ask" });
		expect(DEFAULT_GATE_CONFIG.permission.read).toBe("allow");
		expect(DEFAULT_GATE_CONFIG.permission["*"]).toBe("ask");
	});
});

describe("documentation keys are never config", () => {
	it("skips `==` keys inside subagent.roles, so a note in the role table is never a config error", () => {
		// An error means a degraded config, which floors every call in the session: an unread note may not do that.
		const parsed = parseSubagentConfig({ roles: { "==template": { tools: ["read"] }, explore: { maxTurns: 8 } } }, "test");
		expect(parsed.errors).toEqual([]);
		expect(Object.keys(parsed.limits.roles ?? {})).toEqual(["explore"]);
		// Same inside an entry: documentation beside the live fields.
		const inEntry = parseSubagentConfig({ roles: { r: { tools: ["read"], "==sampling": "{ temperature: 0.2 }" } } }, "test");
		expect(inEntry.errors).toEqual([]);
		expect(inEntry.limits.roles).toEqual({ r: { tools: ["read"] } });
		// A name that is neither a role nor a doc key is still refused.
		expect(parseSubagentConfig({ roles: { "Bad Name": { tools: ["read"] } } }, "test").errors).toHaveLength(1);
	});

	it("skips `==` surfaces in the permission map, so they create no rules", () => {
		const parsed = parseGateConfig({ gate: { permission: { "*": "ask", "==powershell": { "*": "ask" }, bash: "ask" } } }, "t");
		expect(parsed.entries.map((entry) => entry.surface)).toEqual(["*", "bash"]);
		expect(flattenPermission(DEFAULT_GATE_CONFIG.permission).every((entry) => !entry.surface.startsWith("=="))).toBe(true);
	});
});
