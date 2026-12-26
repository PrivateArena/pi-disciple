/**
 * The `subagent` half of the generated seed (pi-subagent/config-seed.ts).
 *
 * The round-trip the whole design rests on: the section the generator writes must parse, through the real
 * subagent parser, back into exactly `DEFAULT_LIMITS` plus the seed's two documented choices — so the seed
 * cannot disagree with the code it is generated from, in either direction.
 */

import { describe, expect, it } from "vitest";
import { parseSubagentConfig } from "../../pi-gate/schema.ts";
import { DEFAULT_LIMITS } from "../config-file.ts";
import { SEED_DEFAULT_ROLE, SEED_REPORT_PROMPT_TEMPLATE, SEED_ROLE_BUDGETS, subagentSeedSection } from "../config-seed.ts";
import { ROLES, ROLE_ORDER } from "../roles.ts";
import { DEFAULT_TOOL_PROMPT } from "../tool-declaration.ts";

describe("subagentSeedSection", () => {
	it("parses error-free, and the parsed limits are the code defaults plus the seed's two choices", () => {
		const section = subagentSeedSection();
		const parsed = parseSubagentConfig(section, "seed");
		expect(parsed.errors).toEqual([]);
		const roles = section.roles as Record<string, Record<string, unknown>>;
		const expectedRoles = Object.fromEntries(
			ROLE_ORDER.map((name) => {
				const entry = roles[name];
				return [name, { tools: entry.tools, description: entry.description, prompt: entry.prompt, maxTurns: entry.maxTurns, timeoutMinutes: entry.timeoutMinutes }];
			}),
		);
		expect(parsed.limits).toEqual({
			...DEFAULT_LIMITS,
			defaultRole: SEED_DEFAULT_ROLE,
			roles: expectedRoles,
			tool: DEFAULT_TOOL_PROMPT,
			reportPromptTemplate: [...SEED_REPORT_PROMPT_TEMPLATE],
		});
	});

	it("round-trips every built-in role: what the seed writes, the code already says", () => {
		const roles = subagentSeedSection().roles as Record<string, Record<string, unknown>>;
		for (const name of ROLE_ORDER) {
			const entry = roles[name];
			expect(entry.tools, name).toEqual([...ROLES[name].allowTools]);
			expect(entry.description, name).toBe(ROLES[name].description);
			expect(entry.prompt, name).toBe(ROLES[name].prompt);
			expect(entry.timeoutMinutes, name).toBe(ROLES[name].timeoutMinutes);
			expect(entry.maxTurns, name).toBe(SEED_ROLE_BUDGETS[name]?.maxTurns ?? ROLES[name].maxTurns);
		}
	});

	it("ships the reporting template as lines that load without a word", () => {
		const parsed = parseSubagentConfig(subagentSeedSection(), "seed");
		expect(parsed.limits.reportPromptTemplate).toEqual([...SEED_REPORT_PROMPT_TEMPLATE]);
		expect(SEED_REPORT_PROMPT_TEMPLATE.length).toBeGreaterThan(0);
	});
});
