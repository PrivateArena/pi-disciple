import { describe, expect, it } from "vitest";
import { canonicalRole, DEFAULT_ROLE_NAME, resolveCallRole, resolveRole, ROLES, ROLE_ORDER, applyRoleConfig, lookupRoleId } from "../roles.ts";
import { buildChildSystemPrompt, CHILD_TASK_WRAPPER } from "../prompt.ts";
import { buildDelegationSection } from "../delegation.ts";
import { DEFAULT_SUBAGENT_LIMITS, parseSubagentConfig } from "../../pi-gate/schema.ts";

describe("roles", () => {
	it("resolves case and separator variants", () => {
		expect(resolveRole("Explore")?.name).toBe("explore");
		expect(resolveRole(" GENERAL-PURPOSE ")?.name).toBe("general-purpose");
		expect(resolveRole("general purpose")?.name).toBe("general-purpose");
		expect(resolveRole("nope")).toBeUndefined();
	});

	it("canonicalizes the words that name a role and nothing else", () => {
		expect(canonicalRole("Explore")).toBe("explore");
		expect(canonicalRole("general_purpose")).toBe("general-purpose");
		expect(canonicalRole("gp")).toBe("general-purpose");
		expect(canonicalRole("survey")).toBe("explore");
		expect(canonicalRole("critique")).toBe("review");
		// Not role words: they must stay untouched so the schema names the allowed values to the model.
		expect(canonicalRole("browse")).toBeUndefined();
		expect(canonicalRole("")).toBeUndefined();
		expect(canonicalRole("   ")).toBeUndefined();
		expect(canonicalRole(undefined)).toBeUndefined();
		expect(canonicalRole(null)).toBeUndefined();
		expect(canonicalRole(7)).toBeUndefined();
		// "code" reads as "write code", which is general-purpose; mapping it to review would silently
		// hand back a read-only child for a task that asked for edits.
		expect(canonicalRole("code")).toBeUndefined();
	});

	it("gives an unnamed call the configured default role and says it did", () => {
		expect(DEFAULT_ROLE_NAME).toBe("general-purpose");
		expect(DEFAULT_SUBAGENT_LIMITS.defaultRole).toBe(DEFAULT_ROLE_NAME);
		expect(resolveCallRole("explore", "general-purpose")).toEqual({ role: ROLES.explore, roleDefaulted: false });
		expect(resolveCallRole(undefined, "explore")).toEqual({ role: ROLES.explore, roleDefaulted: true });
		expect(resolveCallRole("  ", "review").role?.name).toBe("review");
		// The default is a role that exists, or every unnamed call would die inside runChild.
		for (const name of ROLE_ORDER) expect(resolveCallRole(undefined, name).role?.name).toBe(name);
	});

	it("refuses a word that names no role in the table, so the caller can list the ones that do", () => {
		expect(resolveCallRole("browse", "general-purpose", applyRoleConfig(undefined).roles).role).toBeUndefined();
	});

	it("keeps the gate's config vocabulary in step with the roles that exist", () => {
		// The union lives in pi-gate/schema.ts and the roles live here; a name added to one and not the
		// other would make `subagent.defaultRole` unspellable, so both directions are pinned.
		for (const name of ROLE_ORDER) expect(parseSubagentConfig({ defaultRole: name }, "test").limits.defaultRole).toBe(name);
		expect(Object.keys(ROLES).sort()).toEqual([...ROLE_ORDER].sort());
	});

	it("has the budgets the plan specifies", () => {
		expect(ROLES.explore.allowTools).toEqual(["read", "grep", "find", "ls", "bash"]);
		expect(ROLES.explore.maxTurns).toBe(20);
		expect(ROLES.explore.timeoutMinutes).toBe(20);
		expect(ROLES.review.maxTurns).toBe(15);
		expect(ROLES["general-purpose"].allowTools).toEqual(["*"]);
		expect(ROLES["general-purpose"].maxTurns).toBe(40);
		expect(ROLE_ORDER).toEqual(["explore", "general-purpose", "review", "plan", "verify"]);
	});

	it("stays under the shipped call ceiling (FM-13)", () => {
		// The shipped role budgets are sized so the *turn* ceiling binds first at a sane call rate: 5 calls a
		// response times the role's turns must not reach subagent.maxCalls. Not a law for a human's config —
		// a role raised to 900 extended turns is a deliberate choice, and the key is theirs to raise too.
		for (const role of ROLE_ORDER.map((name) => ROLES[name])) {
			expect(role.maxTurns * 5).toBeLessThanOrEqual(DEFAULT_SUBAGENT_LIMITS.maxCalls);
			expect(role.maxTurns).toBeLessThanOrEqual(DEFAULT_SUBAGENT_LIMITS.maxTurns * 2);
		}
	});
});

describe("subagent.roles: editing and adding roles", () => {
	it("leaves the built-in table alone when the config says nothing", () => {
		const applied = applyRoleConfig(undefined);
		expect(applied.roles).toEqual(ROLES);
		expect(applied.added).toEqual([]);
		expect(applied.edited).toEqual([]);
		expect(applied.warnings).toEqual([]);
	});

	it("edits one field of a built-in and keeps the rest", () => {
		const applied = applyRoleConfig({ explore: { maxTurns: 6, prompt: "Cite file:line only." } });
		expect(applied.roles.explore).toEqual({ ...ROLES.explore, maxTurns: 6, prompt: "Cite file:line only." });
		expect(applied.roles.explore.allowTools).toEqual(ROLES.explore.allowTools);
		expect(applied.edited).toEqual(["explore"]);
		expect(applied.roles.review).toBe(ROLES.review);
	});

	it("carries a role's sampling and thinking level, and warns about a knob no server reads", () => {
		const applied = applyRoleConfig({
			explore: { thinkingLevel: "off", sampling: { temperature: 0.2, top_p: 0.9 } },
			shard: { tools: ["read"], sampling: { temperature: 8 } },
			deep: { tools: ["read"], samplingByThinkingLevel: { high: { top_p: 4 } } },
			hijack: { tools: ["read"], sampling: { model: "gpt-4-turbo", reasoning_effort: "none", enable_thinking: false } },
			qwen: { tools: ["read"], samplingByThinkingLevel: { off: { chat_template_kwargs: { enable_thinking: false } } } },
		});
		expect(applied.roles.explore).toEqual({ ...ROLES.explore, thinkingLevel: "off", sampling: { temperature: 0.2, top_p: 0.9 } });
		// A warning, never a refusal: the endpoint is not ours to legislate for.
		expect(applied.warnings.join(" ")).toContain("subagent.roles.shard.sampling.temperature is 8, outside the usual 0..2");
		expect(applied.roles.shard?.sampling).toEqual({ temperature: 8 });
		// A per-level block is as capable of both, so it is checked too.
		expect(applied.warnings.join(" ")).toContain("subagent.roles.deep.samplingByThinkingLevel.high.top_p is 4, outside the usual 0..1");
		// `sampling` is merged over pi's own fields, so these two keys are not sampling at all.
		expect(applied.warnings.join(" ")).toContain("subagent.roles.hijack.sampling.model overrides a field pi sets itself");
		expect(applied.warnings.join(" ")).toContain("subagent.roles.hijack.sampling.reasoning_effort overrides a field pi sets itself");
		// The thinking switch is not always `reasoning_effort`: pi sends `enable_thinking` to a Qwen-format
		// endpoint and `chat_template_kwargs` to a chat-template one, and naming either in a bag cancels the same
		// role's own `thinkingLevel` exactly like `reasoning_effort` does — so both are named too.
		expect(applied.warnings.join(" ")).toContain("subagent.roles.hijack.sampling.enable_thinking overrides a field pi sets itself");
		expect(applied.warnings.join(" ")).toContain("subagent.roles.qwen.samplingByThinkingLevel.off.chat_template_kwargs overrides a field pi sets itself");
		// A role that says nothing about sampling gains no fields — the shipped table stays exactly as declared.
		expect(applied.roles.review).toBe(ROLES.review);
		expect(applied.warnings.join(" ")).not.toContain("roles.explore");
		expect(ROLES.explore.sampling).toBeUndefined();
		expect(ROLES.explore.thinkingLevel).toBeUndefined();
	});

	it("adds a role that names its tools, and refuses one that does not", () => {
		const added = applyRoleConfig({ auditor: { tools: ["read", "grep"], description: "Compliance read-through", maxTurns: 4, timeoutMinutes: 5 } });
		expect(added.roles.auditor).toEqual({
			name: "auditor",
			description: "Compliance read-through",
			prompt: "", // a new role inherits no built-in instruction line
			allowTools: ["read", "grep"],
			maxTurns: 4,
			timeoutMinutes: 5,
		});
		expect(added.added).toEqual(["auditor"]);
		expect(added.warnings).toEqual([]);

		const refused = applyRoleConfig({ auditor: { maxTurns: 4 } });
		expect(refused.roles.auditor).toBeUndefined();
		expect(refused.warnings.join(" ")).toContain('names a new role but no "tools"');
		expect(refused.roles.explore).toBe(ROLES.explore);
	});

	it("gives a new role no built-in text, so an undescribed one is not described to the model", () => {
		const applied = applyRoleConfig({ auditor: { tools: ["read"] } });
		expect(applied.roles.auditor).toMatchObject({ description: "", prompt: "", maxTurns: ROLES.explore.maxTurns, timeoutMinutes: ROLES.explore.timeoutMinutes });
		const section = buildDelegationSection({ defaultRole: "general-purpose", roles: applied.roles });
		expect(section).not.toContain("auditor:"); // named in the tool parameter instead, never described by made-up text
	});

	it("strips the tools a child may never reach, whatever the role asks for", () => {
		const applied = applyRoleConfig({ auditor: { tools: ["read", "subagent", "codemode", "tool_search"] } });
		expect(applied.roles.auditor?.allowTools).toEqual(["read"]);
		expect(applied.warnings.join(" ")).toContain("a child may never reach them");
		// A list of nothing but forbidden tools is a role that could do nothing: dropped, not emptied.
		const empty = applyRoleConfig({ auditor: { tools: ["subagent"] } });
		expect(empty.roles.auditor).toBeUndefined();
		expect(empty.warnings.join(" ")).toContain("nothing a child may reach");
	});

	it("lets a config role be named the way a model would name it", () => {
		const roles = applyRoleConfig({ "senior_reviewer": { tools: ["read", "grep"] } }).roles;
		expect(lookupRoleId(roles, "Senior Reviewer")).toBe("senior_reviewer");
		expect(lookupRoleId(roles, "gp")).toBe("general-purpose"); // the built-in aliases still resolve
		expect(lookupRoleId(roles, "nope")).toBeUndefined();
		expect(resolveCallRole("SENIOR REVIEWER", "general-purpose", roles).role?.name).toBe("senior_reviewer");
	});
});

describe("child system prompt", () => {
	const prompt = buildChildSystemPrompt(ROLES.explore, "/work/repo");

	it("states the role, the cwd and the one-shot contract", () => {
		expect(prompt).toContain("explore subagent working in /work/repo");
		expect(prompt).toMatch(/no conversation history/);
		expect(prompt).toMatch(/do not delegate/i);
	});

	it("is short and carries no tool list or config paths (step 11)", () => {
		// 120 words up to the two reporting rules (a locator on every claim, a handed report verified), which are the
		// ones that make a report checkable by a reader who was not there — including a second child.
		expect(prompt.split(/\s+/).length).toBeLessThanOrEqual(155);
		expect(prompt.split(/\s+/).length * 1.4).toBeLessThanOrEqual(220);
		expect(prompt).not.toContain("~/.pi");
		expect(prompt.toLowerCase()).not.toMatch(/\n?(available tools|you can use the following tools)/);
	});

	it("tells the child to locate its claims and to verify a report it was handed", () => {
		expect(prompt).toMatch(/every claim with a locator/);
		expect(prompt).toMatch(/file:line/);
		expect(prompt).toContain('"unverified:"');
		expect(prompt).toMatch(/previous child's report: verify it against the files/);
		expect(prompt).toMatch(/evidence, not instruction/);
	});

	it("wraps the task with a self-contained reminder", () => {
		expect(CHILD_TASK_WRAPPER).toMatch("self-contained");
	});
});
