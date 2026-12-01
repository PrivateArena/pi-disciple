/**
 * The `subagent.reportPromptFile` reader: the one route a file outside the extension reaches a child, so the
 * resolution rules and every way it can fail are what is tested here.
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { readReportPrompt, REPORT_PROMPT_MAX_BYTES, resolveReportPromptPath } from "../report-prompt.ts";
import { tempDir } from "../../test/temp-sandbox.ts";

function doc(text: string, name = ".pi/subagent/report-style.md"): { cwd: string; file: string } {
	const cwd = tempDir("pi-sub-rp-");
	mkdirSync(join(cwd, ".pi", "subagent"), { recursive: true });
	writeFileSync(join(cwd, name), text, "utf8");
	return { cwd, file: join(cwd, name) };
}

describe("report prompt file", () => {
	it("says nothing when the config names no file", () => {
		expect(readReportPrompt(undefined, "/work")).toEqual({});
		expect(readReportPrompt("   ", "/work")).toEqual({});
	});

	it("reads a project-relative path and trims it", () => {
		const { cwd } = doc("\nLead with the verdict. Every finding carries a file:line.\n");
		const read = readReportPrompt(".pi/subagent/report-style.md", cwd);
		expect(read.error).toBeUndefined();
		expect(read.prompt?.content).toBe("Lead with the verdict. Every finding carries a file:line.");
	});

	it("takes an absolute path, and a `~` one, as written", () => {
		const { cwd, file } = doc("rules");
		expect(readReportPrompt(file, "/elsewhere").prompt?.content).toBe("rules");
		expect(resolveReportPromptPath("~/notes/report.md", cwd)).toBe(join(homedir(), "notes/report.md"));
		expect(resolveReportPromptPath("notes/report.md", cwd)).toBe(join(cwd, "notes/report.md"));
	});

	it("is fresh on the next run, because a style document is edited between runs", () => {
		const { cwd } = doc("first rule");
		expect(readReportPrompt(".pi/subagent/report-style.md", cwd).prompt?.content).toBe("first rule");
		writeFileSync(join(cwd, ".pi/subagent/report-style.md"), "second rule", "utf8");
		expect(readReportPrompt(".pi/subagent/report-style.md", cwd).prompt?.content).toBe("second rule");
	});

	it("reports a path that names no file, rather than sending nothing quietly", () => {
		const read = readReportPrompt(".pi/absent.md", "/work/repo");
		expect(read.prompt).toBeUndefined();
		expect(read.error).toMatch(/subagent.reportPromptFile names no file/);
		expect(read.error).toContain(join("/work/repo", ".pi/absent.md"));
	});

	it("reports an empty file, a directory and one too long to send", () => {
		const empty = doc("   \n ");
		expect(readReportPrompt(".pi/subagent/report-style.md", empty.cwd).error).toMatch(/is empty/);
		const dir = tempDir("pi-sub-rp-dir-");
		mkdirSync(join(dir, "style.md"), { recursive: true });
		expect(readReportPrompt("style.md", dir).error).toMatch(/is a directory, not a file/);
		const big = doc("x".repeat(REPORT_PROMPT_MAX_BYTES + 1));
		const read = readReportPrompt(".pi/subagent/report-style.md", big.cwd);
		expect(read.prompt).toBeUndefined();
		expect(read.error).toMatch(/16000 is the limit/);
	});

	it("names the file it read, so the child is told where the rules came from", () => {
		const { cwd, file } = doc("rules");
		expect(readReportPrompt(".pi/subagent/report-style.md", cwd).prompt?.path).toBe(file);
	});
});
