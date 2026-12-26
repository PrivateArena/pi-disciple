/**
 * The generated seed document (pi-gate/config-seed.ts + pi-subagent/config-seed.ts).
 *
 * The four drift tests in `schema.test.ts` / `registration.test.ts` / `ceiling.test.ts` / `config-parity.test.ts`
 * check content against the code; this file checks the generator itself: it parses, the checker is silent, the
 * document is privilege-free, the interpolated prose names the constants it must, and a clean-install smoke
 * (write the seed, load both halves through the real readers, write again and prove nothing was clobbered)
 * replaces the "start pi on a fresh machine" check that cannot run headlessly.
 */

import { describe, expect, it } from "vitest";
import { join } from "node:path";
import { buildSeedDocument, buildSeedText, checkSeedDocument, seedFallbackText } from "../config-seed.ts";
import { DEFAULT_GATE_CONFIG, MAX_CALLS_CEILING } from "../schema.ts";
import { DEFAULT_GUARD_CONFIG } from "../config-contract/guard-section.ts";
import { DEFAULT_LOOP_CONFIG } from "../config-contract/loop-section.ts";
import { DEFAULT_SUPERVISOR_CONFIG } from "../config-contract/supervisor-section.ts";
import { getGlobalConfigFile, writeDefaultConfig } from "../config-file.ts";
import { loadPolicy, resolveConfigPaths } from "../policy-resolution/policy-loading.ts";
import { DEFAULT_LIMITS, loadSubagentLimits } from "../../pi-subagent/config-file.ts";
import { registerSubagentSeedProvider, SEED_DEFAULT_ROLE, SEED_ROLE_BUDGETS, subagentSeedSection } from "../../pi-subagent/config-seed.ts";
import { ROLES, ROLE_ORDER } from "../../pi-subagent/roles.ts";
import { DEFAULT_TOOL_PROMPT } from "../../pi-subagent/tool-declaration.ts";
import { EXTENSION_STEPS } from "../../pi-subagent/ceiling.ts";
import { EXTEND_TURNS_CEILING, MAX_EXTEND_OPTIONS } from "../../pi-subagent/config-contract/extend-options.ts";
import { ROLE_TIMEOUT_CEILING_MINUTES } from "../../pi-subagent/config-contract/role-names.ts";
import { tempDir } from "../../test/temp-sandbox.ts";

function stripDocs<T>(value: T): T {
	if (Array.isArray(value)) return value.map((item) => stripDocs(item)) as unknown as T;
	if (value && typeof value === "object") {
		const out: Record<string, unknown> = {};
		for (const [key, item] of Object.entries(value as Record<string, unknown>)) if (!key.startsWith("==")) out[key] = stripDocs(item);
		return out as unknown as T;
	}
	return value;
}

describe("the gate-only seed (no provider registered)", () => {
	it("generates error-free and carries only the gate section", () => {
		// Runs before any provider registration in this file: module state is per test file, so the degrade to
		// a gate-only document is what a pi-gate install without pi-subagent would get.
		const { text, errors } = buildSeedText();
		expect(errors).toEqual([]);
		const doc = JSON.parse(text) as Record<string, unknown>;
		expect(doc.gate).toBeDefined();
		expect(doc.subagent).toBeUndefined();
	});

	it("the fallback text is the minimal gate block", () => {
		expect(JSON.parse(seedFallbackText())).toEqual({ gate: DEFAULT_GATE_CONFIG });
	});
});

describe("the full seed document", () => {
	it("parses to exactly the document the builder made, and the checker is silent", () => {
		registerSubagentSeedProvider();
		const doc = buildSeedDocument();
		const { text, errors } = buildSeedText();
		expect(errors).toEqual([]);
		expect(JSON.parse(text)).toEqual(doc);
		expect(checkSeedDocument(doc)).toEqual([]);
	});

	it("is privilege-free: defaults, empty grants, no deny, no sampling, no writes by default", () => {
		registerSubagentSeedProvider();
		const doc = buildSeedDocument();
		const gate = stripDocs(doc.gate as Record<string, unknown>) as Record<string, unknown>;
		const subagent = stripDocs(doc.subagent as Record<string, unknown>) as Record<string, unknown>;
		expect(gate.permission).toEqual(DEFAULT_GATE_CONFIG.permission);
		expect(gate.grants).toEqual({ global: [], project: [] });
		expect(Object.keys(doc.gate as Record<string, unknown>)).not.toContain("deny");
		expect(gate.guard).toEqual(DEFAULT_GUARD_CONFIG);
		expect(gate.loop).toEqual(DEFAULT_LOOP_CONFIG);
		expect(gate.supervisor).toEqual(DEFAULT_SUPERVISOR_CONFIG);
		// The subagent half: every live scalar is the code default except the two documented choices.
		for (const key of Object.keys(DEFAULT_LIMITS)) {
			if (key === "defaultRole") continue;
			expect(subagent[key], `subagent.${key}`).toEqual((DEFAULT_LIMITS as unknown as Record<string, unknown>)[key]);
		}
		expect(subagent.defaultRole).toBe(SEED_DEFAULT_ROLE);
		expect(subagent.parallel).toBe(false);
		expect(subagent.tool).toEqual(DEFAULT_TOOL_PROMPT);
		const roles = subagent.roles as Record<string, Record<string, unknown>>;
		for (const name of ROLE_ORDER) {
			const entry = roles[name];
			expect(entry, name).toBeDefined();
			expect(entry.tools, name).toEqual(ROLES[name].allowTools);
			expect(entry.description, name).toBe(ROLES[name].description);
			expect(entry.prompt, name).toBe(ROLES[name].prompt);
			// Budgets: the built-in number unless the seed's two intentional choices raise it.
			expect(entry.maxTurns, name).toBe(SEED_ROLE_BUDGETS[name]?.maxTurns ?? ROLES[name].maxTurns);
			expect(entry.timeoutMinutes, name).toBe(ROLES[name].timeoutMinutes);
			// Nothing ships a request-body retune or a thinking-level pin.
			expect(entry.sampling, name).toBeUndefined();
			expect(entry.samplingByThinkingLevel, name).toBeUndefined();
			expect(entry.thinkingLevel, name).toBeUndefined();
		}
	});

	it("interpolates the prose that names a number, so the sentences cannot lie", () => {
		registerSubagentSeedProvider();
		const seed = subagentSeedSection();
		expect(String(seed["==extendOptions"])).toContain(EXTENSION_STEPS.map((step) => `${step.turns}/${step.minutes}`).join(", "));
		expect(String(seed["==extendOptions"])).toContain(`turns 1..${EXTEND_TURNS_CEILING} and minutes 1..${ROLE_TIMEOUT_CEILING_MINUTES}`);
		expect(String(seed["==extendOptions"])).toContain(`capped at ${MAX_EXTEND_OPTIONS} rungs`);
		expect(String(seed["==maxCalls"])).toContain(`1..${MAX_CALLS_CEILING}`);
		const roles = seed.roles as Record<string, Record<string, unknown>>;
		expect(String(roles["==templates"])).toContain(`the ${ROLE_ORDER.length} entries below`);
		for (const name of ROLE_ORDER) {
			const budget = String(roles[name]["==budget"]);
			expect(budget, name).toContain(String(ROLES[name].maxTurns));
			expect(budget, name).toContain(String(SEED_ROLE_BUDGETS[name]?.maxTurns ?? ROLES[name].maxTurns));
		}
		const gate = buildSeedDocument().gate as Record<string, Record<string, unknown>>;
		expect(String(gate.guard["==budget"])).toContain(String(DEFAULT_GUARD_CONFIG.maxReminders));
		expect(String(gate.supervisor["==budget"])).toContain(String(DEFAULT_SUPERVISOR_CONFIG.maxContinuations));
		expect(String(gate.loop["==maxRepeats"])).toContain(String(DEFAULT_LOOP_CONFIG.maxRepeats));
		expect(String(gate.loop["==windowCalls"])).toContain(String(DEFAULT_LOOP_CONFIG.windowCalls));
	});
});

describe("clean-install smoke (write the seed, load it, write again)", () => {
	it("the seed lands, both readers accept it silently, and a second write never clobbers", () => {
		registerSubagentSeedProvider();
		const agentDir = tempDir("pi-gate-seed-");
		const { text, errors } = buildSeedText();
		expect(errors).toEqual([]);
		const file = getGlobalConfigFile(agentDir);
		expect(writeDefaultConfig(file, text)).toEqual({ created: true });
		const cwd = join(agentDir, "repo");
		const policy = loadPolicy(cwd, false, agentDir);
		expect(policy.files).toEqual([resolveConfigPaths(cwd, false, agentDir).globalFile]);
		expect(policy.errors).toEqual([]);
		expect(loadSubagentLimits(cwd, false, agentDir).errors).toEqual([]);
		// writeDefaultConfig is `wx`: the human's edits must survive a second seeding attempt.
		expect(writeDefaultConfig(file, text).created).toBe(false);
	});
});
