/**
 * `subagent.reportPromptTemplate` — the human's own reporting rules, read out of the config and handed to a child as
 * its one context file. Two halves: what the config readers accept, and what a child is finally given.
 */

import { mkdirSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseSubagentConfig } from "../../pi-gate/schema.ts";
import { buildReportPrompt, REPORT_PROMPT_KEY } from "../report-prompt.ts";
import { loadSubagentLimits } from "../config-file.ts";
import { tempDir } from "../../test/temp-sandbox.ts";

function parse(config: unknown) {
	return parseSubagentConfig(config, "test").limits.reportPromptTemplate;
}

describe("the config key", () => {
	it("takes one string", () => {
		expect(parse({ reportPromptTemplate: "Lead with the verdict." })).toEqual(["Lead with the verdict."]);
	});

	it("takes a multi-line string as the lines it spells", () => {
		expect(parse({ reportPromptTemplate: "Lead with the verdict.\n\nCite a file:line." })).toEqual([
			"Lead with the verdict.",
			"",
			"Cite a file:line.",
		]);
	});

	it("takes a list, and a list of multi-line strings, as the same value", () => {
		const list = parse({ reportPromptTemplate: ["Lead with the verdict.", "Cite a file:line."] });
		expect(list).toEqual(["Lead with the verdict.", "Cite a file:line."]);
		expect(parse({ reportPromptTemplate: ["Lead with the verdict.\nCite a file:line."] })).toEqual(list);
	});

	it("trims every line and drops the blank ones at the ends, keeping the ones inside", () => {
		expect(parse({ reportPromptTemplate: ["  ", " first ", "", "   ", " last  "] })).toEqual(["first", "", "", "last"]);
	});

	it("refuses a number, an empty list and a list of blanks in the same words", () => {
		const refuse = "must be a non-empty string or a list of strings, ignored";
		for (const value of [7, [], ["  "], ["ok", 7], null, {}, [""], "\n \n"]) {
			const parsed = parseSubagentConfig({ reportPromptTemplate: value }, "test");
			expect(parsed.limits.reportPromptTemplate, JSON.stringify(value)).toBeUndefined();
			expect(parsed.errors.join(" "), JSON.stringify(value)).toContain(refuse);
		}
	});
});

describe("what a child is given", () => {
	it("says nothing when the config says nothing", () => {
		expect(buildReportPrompt(undefined)).toBeUndefined();
		expect(buildReportPrompt([])).toBeUndefined();
		expect(buildReportPrompt(["", "   "])).toBeUndefined();
	});

	it("joins the lines back into the document the human wrote", () => {
		const prompt = buildReportPrompt(["Lead with the verdict.", "", "Cite a file:line."]);
		expect(prompt?.content).toBe("Lead with the verdict.\n\nCite a file:line.");
	});

	it("names the config file the rules came from, so the child can quote where they are written", () => {
		expect(buildReportPrompt(["x"], "/home/u/.pi/agent/extensions/pi-disciple/config.json")?.path).toBe(
			`/home/u/.pi/agent/extensions/pi-disciple/config.json#${REPORT_PROMPT_KEY}`,
		);
		expect(buildReportPrompt(["x"])?.path).toBe(REPORT_PROMPT_KEY);
	});

	it("is what a run reads: the project file's lines, and the file that supplied them", () => {
		const cwd = tempDir("pi-sub-rp-");
		const dir = join(cwd, ".pi", "extensions", "pi-disciple");
		mkdirSync(dir, { recursive: true });
		const file = join(dir, "config.json");
		writeFileSync(file, JSON.stringify({ subagent: { reportPromptTemplate: ["Lead with the verdict.", "Cite a file:line."] } }), "utf8");
		const loaded = loadSubagentLimits(cwd, true, "/agent");
		expect(loaded.errors).toEqual([]);
		const prompt = buildReportPrompt(loaded.limits.reportPromptTemplate, loaded.origins.reportPromptTemplate);
		expect(prompt?.content).toBe("Lead with the verdict.\nCite a file:line.");
		expect(prompt?.path).toBe(`${file}#${REPORT_PROMPT_KEY}`);
	});

	it("an edit lands on the next run, which is why there is no side file to keep fresh", () => {
		const cwd = tempDir("pi-sub-rp-live-");
		const dir = join(cwd, ".pi", "extensions", "pi-disciple");
		mkdirSync(dir, { recursive: true });
		const file = join(dir, "config.json");
		const write = (rule: string) => writeFileSync(file, JSON.stringify({ subagent: { reportPromptTemplate: [rule] } }), "utf8");
		write("first rule");
		const first = loadSubagentLimits(cwd, true, "/agent");
		expect(buildReportPrompt(first.limits.reportPromptTemplate)?.content).toBe("first rule");
		// Same arguments, same process: the cache has to break on the file's mtime, and two writes can land in the
		// same millisecond, so the second one is stamped a second later rather than trusted to the clock.
		write("second rule");
		const touched = new Date(Date.now() + 2_000);
		utimesSync(file, touched, touched);
		const second = loadSubagentLimits(cwd, true, "/agent");
		expect(buildReportPrompt(second.limits.reportPromptTemplate)?.content).toBe("second rule");
	});
});
