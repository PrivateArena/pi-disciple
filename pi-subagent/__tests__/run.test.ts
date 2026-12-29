import { afterEach, describe, expect, it } from "vitest";
import { claimGuard, composeResult, currentGuard, formatProgress, hasWritableRun, progressDetails, releaseGuard, runningGuards, RUN_GUARD_KEY } from "../run.ts";
import { reportFileFor } from "../child.ts";
import type { ChildResult } from "../child.ts";
import { loadSubagentLimits } from "../config-file.ts";
import { DEFAULT_SUBAGENT_LIMITS } from "../../pi-gate/schema.ts";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempDir } from "../../test/temp-sandbox.ts";

const child = (overrides: Partial<ChildResult> = {}): ChildResult => ({
	text: "Findings: the gate lives in pi-gate/policy.ts and evaluates rules in order.",
	exit: "done",
	turns: 4,
	toolCalls: 7,
	reportSource: "final",
	reminders: 0,
	...overrides,
});

describe("run guard", () => {
	afterEach(() => {
		delete (globalThis as Record<symbol, unknown>)[RUN_GUARD_KEY];
	});

	it("rejects a second concurrent child", () => {
		claimGuard({ callId: "a", role: "explore", startedAt: Date.now(), abort: () => undefined });
		expect(currentGuard()?.callId).toBe("a");
		expect(() => claimGuard({ callId: "b", role: "review", startedAt: Date.now(), abort: () => undefined })).toThrow(/one subagent at a time/);
	});

	it("admits children up to the cap and refuses the one past it (subagent.parallel)", () => {
		claimGuard({ callId: "a", role: "explore", startedAt: Date.now(), abort: () => undefined }, 2);
		claimGuard({ callId: "b", role: "review", startedAt: Date.now(), abort: () => undefined }, 2);
		expect(runningGuards().map((guard) => guard.callId)).toEqual(["a", "b"]);
		expect(() => claimGuard({ callId: "c", role: "explore", startedAt: Date.now(), abort: () => undefined }, 2)).toThrow(/at most 2 children at a time/);
		releaseGuard("a");
		claimGuard({ callId: "c", role: "explore", startedAt: Date.now(), abort: () => undefined }, 2);
		expect(currentGuard()?.callId).toBe("b");
	});

	it("refuses a second writable child while one writes, but not a reader", () => {
		claimGuard({ callId: "w", role: "general-purpose", writable: true, startedAt: Date.now(), abort: () => undefined }, 3);
		expect(() => claimGuard({ callId: "x", role: "general-purpose", writable: true, startedAt: Date.now(), abort: () => undefined }, 3)).toThrow(/one writable child at a time/);
		// A run's own writable slot never answers for the rule looking for another one.
		expect(hasWritableRun("w")).toBeUndefined();
		claimGuard({ callId: "r", role: "explore", startedAt: Date.now(), abort: () => undefined }, 3);
		expect(runningGuards().length).toBe(2);
	});

	it("survives a simulated /reload because it lives on globalThis", () => {
		claimGuard({ callId: "a", role: "explore", startedAt: Date.now(), abort: () => undefined });
		const seenThroughReload = (globalThis as Record<symbol, unknown>)[Symbol.for("pi-subagent.run")];
		expect(seenThroughReload).toBeTruthy();
		releaseGuard("a");
		expect(currentGuard()).toBeUndefined();
	});

	it("releases only its own guard", () => {
		claimGuard({ callId: "a", role: "explore", startedAt: Date.now(), abort: () => undefined });
		releaseGuard("other");
		expect(currentGuard()?.callId).toBe("a");
		releaseGuard("a");
		expect(currentGuard()).toBeUndefined();
	});
});

describe("result mapping", () => {
	it("leads with a status header and keeps the answer head", () => {
		const result = composeResult(
			child({ reasoning: { turns: [{ turn: 1, text: "check the scope resolver before the gate" }], truncated: false } }),
			"explore",
			20_000,
			22_000,
		);
		const text = (result.content[0] as { text: string }).text;
		expect(text.startsWith("[subagent explore · DONE · 4 turns · 7 tool calls · 22.0s]")).toBe(true);
		expect(text).toContain("Findings:");
		expect(result.details.truncated).toBe(false);
		// A card reloaded after the run still shows what the child thought — and the model is told no more than
		// it was before, because the trail is for the human.
		expect(result.details.reasoning).toEqual({ turns: [{ turn: 1, text: "check the scope resolver before the gate" }], truncated: false });
		expect(text).not.toContain("check the scope resolver");
	});

	it("puts a human's stop reason above the report, in the caller's own words", () => {
		const stopped = composeResult(child({ exit: "aborted", turns: 9 }), "review", 20_000, 5_000, {
			stoppedBy: "Stopped by user with note: the dev server is already on :3000",
		});
		const text = (stopped.content[0] as { text: string }).text;
		// First line after the bracket header: a bare `INCOMPLETE (aborted)` is what reads as a crash.
		expect(text.split("\n")[1]).toBe("Stopped by user with note: the dev server is already on :3000");
		expect(stopped.details.stoppedBy).toBe("Stopped by user with note: the dev server is already on :3000");
		// An ordinary run says nothing about stopping, and blank is not a reason.
		const blank = composeResult(child(), "review", 20_000, 5_000, { stoppedBy: "   " });
		expect((blank.content[0] as { text: string }).text).not.toContain("Stopped by user");
		expect(blank.details.stoppedBy?.trim() ?? "").toBe("");
	});

	it("says so when the text is a fragment rather than a report", () => {
		const fragment = composeResult(child({ exit: "timeout", text: "Now the platform module.", reportSource: "salvaged" }), "general-purpose", 20_000, 1000);
		const text = (fragment.content[0] as { text: string }).text;
		expect(text).toMatch(/report: NONE/);
		expect(text).toMatch(/⚠ NO FINAL REPORT/);
		expect(text).toContain("Now the platform module.");
		expect(fragment.details.reportSource).toBe("salvaged");
		// A frontend that draws its own REPORT section gets the warning too, because that is where a fragment
		// is read as an answer — while the card's one-line preview stays the child's own words.
		expect(fragment.details.report).toMatch(/NO FINAL REPORT/);
		expect(fragment.details.preview).toBe("Now the platform module.");
	});

	it("warns about a fragment when there is no text at all", () => {
		const empty = composeResult(child({ exit: "timeout", text: "", reportSource: "salvaged" }), "explore", 20_000, 1000);
		const text = (empty.content[0] as { text: string }).text;
		expect(text).toMatch(/left no text at all/);
		expect(text).toContain("(the subagent returned no text)");
	});

	it("marks a rescued report in the header and keeps the report itself clean", () => {
		const rescued = composeResult(child({ exit: "timeout", text: "REPORT: 4 files written, cargo check not run.", reportSource: "rescued" }), "explore", 20_000, 1000);
		const text = (rescued.content[0] as { text: string }).text;
		expect(text).toMatch(/report: written in one tool-less turn/);
		expect(text).not.toMatch(/NO FINAL REPORT/);
		expect(rescued.details.report).toBe("REPORT: 4 files written, cargo check not run.");
		// The header names the reason the turn was needed, so a run that spent no budget is not described as if it did.
		const malformed = composeResult(child({ reportSource: "rescued", reportReason: "malformed" }), "explore", 20_000, 1000);
		expect((malformed.content[0] as { text: string }).text).toMatch(/tool-less turn, because the run ended on a tool call written as text/);
		// An ordinary report says nothing about where it came from: a banner on every report is a banner nobody reads.
		const plain = (composeResult(child(), "explore", 20_000, 1000).content[0] as { text: string }).text;
		expect(plain).not.toMatch(/tool-less|NO FINAL REPORT/);
	});

	it("says the child was reminded, and names the run log when debugging is on", () => {
		const reminded = composeResult(child({ reminders: 2, reportSource: "rescued", turnLogFile: "/tmp/pi-subagent/run.jsonl" }), "explore", 20_000, 1000);
		const text = (reminded.content[0] as { text: string }).text;
		expect(text).toMatch(/reminders: 2 \(a tool call written as text runs nothing\)/);
		expect(text).toContain("run log: /tmp/pi-subagent/run.jsonl");
		expect(reminded.details.reminders).toBe(2);
		expect(reminded.details.turnLogFile).toBe("/tmp/pi-subagent/run.jsonl");
		const quiet = (composeResult(child(), "explore", 20_000, 1000).content[0] as { text: string }).text;
		expect(quiet).not.toMatch(/reminders:|run log:/);
	});

	it("says the thinking level a child really ran at, when it is not the session's", () => {
		const moved = composeResult(child(), "explore", 20_000, 1000, { model: "local/x (inherited)", thinking: 'high → xhigh (this model has no "high")' });
		const text = (moved.content[0] as { text: string }).text;
		expect(text).toContain("\nthinking: high → xhigh");
		expect(moved.details.thinking).toBe('high → xhigh (this model has no "high")');
		// Nothing is said when the child ran on the session's level at a level the model has.
		const plain = (composeResult(child(), "explore", 20_000, 1000, { model: "local/x (inherited)" }).content[0] as { text: string }).text;
		expect(plain).toContain("\nmodel: local/x (inherited)");
		expect(plain).not.toContain("thinking:");
		expect(progressDetails({ turns: 1, toolCalls: 0, elapsedMs: 1, phase: "thinking" }, { role: "explore", task: "t", shimTools: [], nestedCalls: 0, thinking: "off" }).thinking).toBe("off");
	});

	it("records that the role came from the config and not from the model", () => {
		const result = composeResult(child(), "general-purpose", 20_000, 1000, { roleDefaulted: true, task: "fix the flaky test" });
		expect(result.details.roleDefaulted).toBe(true);
		// A frontend switches on these, so a defaulted call must still look like a normal role.
		expect(result.details.subagentType).toBe("general-purpose");
		expect(result.details.displayName).toBe("General Purpose");
		expect(result.details.status).toBe("completed");
		// The header a non-TUI frontend draws its card title from.
		expect(result.details.pendant.title).toBe("General Purpose");
		expect(result.details.pendant.subtitle).toBe("fix the flaky test");
		// The model needs no lecture about which role it forgot to name.
		expect((result.content[0] as { text: string }).text).not.toMatch(/default/);
		expect(composeResult(child(), "explore", 20_000, 1000).details.roleDefaulted).toBeUndefined();
	});

	it("titles the frontend header with the role and the whole task", () => {
		const result = composeResult(child(), "explore", 20_000, 1000, { task: "# Survey\n\nread pi-gate/ and report the rule layers" });
		expect(result.details.agent).toBe("explore");
		expect(result.details.description).not.toContain("\n");
		expect(result.details.pendant).toEqual({ title: "Explore", subtitle: "Survey read pi-gate/ and report the rule layers" });
		// A call with no task gets a title only: an empty label counts as missing at the frontend.
		expect(composeResult(child(), "explore", 20_000, 1000).details.pendant).toEqual({ title: "Explore" });
	});

	it("never clips the task the human has to audit", () => {
		const task = `Survey every rule layer in the gate.\n\n${"report the exact pattern that matches each fact; ".repeat(30)}`;
		const result = composeResult(child(), "explore", 20_000, 1000, { task });
		expect(result.details.task).toBe(task);
		expect(result.details.description).toBe(task.replace(/\s+/g, " ").trim());
		expect(result.details.pendant.subtitle).toContain("each fact");
		expect(result.details.pendant.subtitle).not.toContain("…");
	});

	it("marks every non-done exit INCOMPLETE", () => {
		const result = composeResult(child({ exit: "timeout", text: "partial" }), "review", 20_000, 1000);
		expect((result.content[0] as { text: string }).text).toMatch(/INCOMPLETE \(timeout\)/);
		expect(result.details.exit).toBe("timeout");
	});

	it("returns the report whole when it fits the byte budget", () => {
		const report = "a\n".repeat(3000); // 6000 bytes over 3000 lines: pi's 2000-line budget must not apply
		const dir = tempDir("pi-sub-whole-");
		try {
			const result = composeResult(child({ text: report }), "explore", 8_000, 1000, { childSessionFile: join(dir, "c.jsonl") });
			const text = (result.content[0] as { text: string }).text;
			expect(text).not.toContain("truncated");
			expect(text.endsWith(report.trim())).toBe(true);
			expect(result.details.truncated).toBe(false);
			expect(result.details.report).toBe(report);
			// The file exists even though nothing was cut: the path is for the *next* child, not for the byte budget.
			expect(result.details.reportFile).toBe(join(dir, "c.report.md"));
			expect(readFileSync(result.details.reportFile!, "utf8")).toContain(report.trim());
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("says the report path on every run, so a hand-off can cite it instead of retyping it", () => {
		const dir = tempDir("pi-sub-pointer-");
		try {
			const result = composeResult(child({ text: "VERDICT: the seam holds." }), "review", 8_000, 1000, {
				childSessionFile: join(dir, "r.jsonl"),
				task: "Check the hand-off",
			});
			const text = (result.content[0] as { text: string }).text;
			expect(text).toContain(`report: ${join(dir, "r.report.md")}`);
			const file = readFileSync(result.details.reportFile!, "utf8");
			// The header is the harness speaking once at the door: who, whether it finished, whether it is a report.
			expect(file.startsWith("---\nkind: subagent-report\nrole: review\nexit: done\nreport: final\n")).toBe(true);
			expect(file).toContain('task: "Check the hand-off"');
			expect(file).toContain("\n---\n\nVERDICT: the seam holds.\n");
			// The card's copy stays the child's words, with nothing of ours in front of them.
			expect(result.details.report).toBe("VERDICT: the seam holds.");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("labels a fragment inside the file a later child will read", () => {
		const dir = tempDir("pi-sub-salvaged-");
		try {
			const result = composeResult(child({ text: "Now I will write the tests.", exit: "timeout", reportSource: "salvaged" }), "explore", 8_000, 1000, {
				childSessionFile: join(dir, "s.jsonl"),
			});
			const file = readFileSync(result.details.reportFile!, "utf8");
			expect(file).toContain("report: salvaged");
			expect(file).toContain('warning: "the body below is the last message the child managed to send');
			// A run that worked but left no text now leaves a note-only file naming the transcript as the only copy.
			const stub = composeResult(child({ text: "  " }), "explore", 8_000, 1000, { childSessionFile: join(dir, "e.jsonl") });
			expect(stub.details.reportFile).toBe(join(dir, "e.report.md"));
			const stubFile = readFileSync(stub.details.reportFile!, "utf8");
			expect(stubFile).toContain("exit: done");
			expect(stubFile).toContain("turns: 4");
			expect(stubFile).toContain("toolCalls: 7");
			expect(stubFile).toContain('warning: "the body below is a harness note');
			expect(stubFile).toContain(join(dir, "e.jsonl"));
			expect((stub.content[0] as { text: string }).text).toContain(`report: ${join(dir, "e.report.md")}`);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("writes a note-only report for a run that worked but wrote no text", () => {
		const dir = tempDir("pi-sub-notext-");
		try {
			const result = composeResult(child({ text: "", turns: 3, toolCalls: 2, lastTool: "bash", exit: "aborted", reportSource: "salvaged" }), "explore", 8_000, 1000, {
				childSessionFile: join(dir, "n.jsonl"),
			});
			expect(result.details.reportFile).toBe(join(dir, "n.report.md"));
			const file = readFileSync(result.details.reportFile!, "utf8");
			expect(file).toContain("exit: aborted");
			expect(file).toContain("turns: 3");
			expect(file).toContain("toolCalls: 2");
			expect(file).toContain('lastTool: "bash"');
			expect(file).toContain('warning: "the body below is a harness note');
			// The body names the transcript as the only copy, and `bytes:` is the size of that note.
			expect(file).toContain(join(dir, "n.jsonl"));
			const body = file.slice(file.indexOf("\n---\n\n") + "\n---\n\n".length);
			expect(file).toContain(`bytes: ${Buffer.byteLength(body, "utf8")}`);
			expect((result.content[0] as { text: string }).text).toContain(`report: ${join(dir, "n.report.md")}`);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("leaves no file for a run that did nothing at all", () => {
		const dir = tempDir("pi-sub-didnothing-");
		try {
			const result = composeResult(child({ text: "", turns: 0, toolCalls: 0 }), "explore", 8_000, 1000, { childSessionFile: join(dir, "z.jsonl") });
			expect(result.details.reportFile).toBeUndefined();
			expect(existsSync(join(dir, "z.report.md"))).toBe(false);
			expect((result.content[0] as { text: string }).text).not.toMatch(/report:/);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("names the seam an aborted half-message ends at, in the file", () => {
		const dir = tempDir("pi-sub-abortseam-");
		try {
			const result = composeResult(child({ exit: "aborted", reportSource: "salvaged", text: "Now the module—", reportTail: "Now the module—" }), "explore", 8_000, 1000, {
				childSessionFile: join(dir, "a.jsonl"),
			});
			const file = readFileSync(result.details.reportFile!, "utf8");
			expect(file).toContain("report: salvaged");
			expect(file).toContain('cut: "Now the module—"');
			expect(file).toContain("a human stopped this run in the middle of a message");
			// The provider-cut warning is the wrong story here: a human stopped this one.
			expect(file).not.toContain("work it described, not work it finished");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("labels a report its provider cut off, and says what to do about it", () => {
		const dir = tempDir("pi-sub-cut-");
		try {
			const run = child({
				text: "## Report\n\n### 6. MCP\nNo MCP in core. The adapter is external.\n\n### 7",
				exit: "callLimit",
				reportSource: "cut",
				reportTail: "No MCP in core. The adapter is external.\n\n### 7",
			});
			const result = composeResult(run, "explore", 20_000, 1000, { childSessionFile: join(dir, "c.jsonl") });
			const text = (result.content[0] as { text: string }).text;
			// Named, quoted, and actionable: the seam is what the next child has to be handed.
			expect(text).toMatch(/report: CUT OFF — the provider ended the message mid-thought/);
			expect(text).toMatch(/It stopped here: "No MCP in core\. The adapter is external\. ### 7"/);
			expect(text).toMatch(/⚠ REPORT CUT OFF/);
			expect(text).toMatch(/not the child giving up/);
			expect(text).toMatch(/delegate again with the report path above and that seam quoted/);
			// It is still a report — the warning is not the `salvaged` one, and the exit is not relabelled.
			expect(text).not.toMatch(/NO FINAL REPORT/);
			expect(text).toMatch(/INCOMPLETE \(callLimit\)/);
			expect(result.details.report).toMatch(/REPORT CUT OFF/);
			expect(result.details.reportTail).toBe("No MCP in core. The adapter is external.\n\n### 7");
			// And a child handed the file, not the parent, reads the same fact off its own header.
			const file = readFileSync(result.details.reportFile!, "utf8");
			expect(file).toContain("report: cut");
			expect(file).toContain('warning: "the child\'s provider ended this message in the middle of the report');
			expect(file).toContain('cut: "No MCP in core. The adapter is external. ### 7"');
			// The body is still the child's words, untouched: the label is at the door, not inside the text.
			expect(file.endsWith("### 7\n")).toBe(true);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("keeps its front matter something a machine can parse, even on the path that has to warn", () => {
		const dir = tempDir("pi-sub-frontmatter-");
		try {
			const runs = [
				child({ text: "A report." }),
				child({ text: "Now I will write the tests.", exit: "timeout", reportSource: "salvaged" }),
				child({ text: "Rescued.", reportSource: "rescued", reportReason: "malformed" }),
				child({ text: "### 7", reportSource: "cut", reportReason: "cut", reportTail: "and the third one," }),
				child({ text: "Now the module—", exit: "aborted", reportSource: "salvaged", reportTail: "Now the module—" }),
				child({ text: "", exit: "aborted", reportSource: "salvaged" }),
			];
			for (const [index, run] of runs.entries()) {
				const file = composeResult(run, "review", 8_000, 1000, { childSessionFile: join(dir, `m${index}.jsonl`), task: `"quoted" task: with a colon` });
				const head = readFileSync(file.details.reportFile!, "utf8").split("\n").slice(1);
				for (const line of head.slice(0, head.indexOf("---"))) {
					const pair = /^(\w+): (.*)$/.exec(line);
					expect(pair, line).not.toBe(null);
					// A plain scalar holding `: ` reads as a nested mapping, which is how a warning becomes a parse error.
					if (!pair![2].startsWith('"')) expect(pair![2], line).not.toMatch(/\w+: /);
					else expect(pair![2].endsWith('"'), line).toBe(true);
				}
			}
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("beyond the byte budget, sends the head and writes the complete report beside the transcript", () => {
		const dir = tempDir("pi-sub-report-");
		try {
			const transcript = join(dir, "child.jsonl");
			const long = `${"head\n".repeat(300)}TAIL-MARKER`;
			const result = composeResult(child({ text: long }), "explore", 1000, 1000, { childSessionFile: transcript });
			const text = (result.content[0] as { text: string }).text;
			expect(result.details.truncated).toBe(true);
			expect(text).not.toContain("TAIL-MARKER");
			// The pointer is to a report-only file, and it says so: the transcript is explicitly ruled out.
			expect(result.details.reportFile).toBe(join(dir, "child.report.md"));
			expect(text).toContain(join(dir, "child.report.md"));
			expect(text).toContain("Do not re-read the transcript");
			expect(readFileSync(result.details.reportFile!, "utf8")).toContain(`\n---\n\n${long}\n`);
			// The human still gets the whole report on the card, cut or not.
			expect(result.details.report).toBe(long);
			expect(result.details.preview).toBe("head");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("writes the report whole, whatever the parent was made to read", () => {
		const dir = tempDir("pi-sub-faithful-");
		try {
			const transcript = join(dir, "f.jsonl");
			// Past the cap, carrying the three things a cut or cleaned copy cannot survive: a tail, bytes that are
			// not ASCII, and text a redactor elsewhere in this repo would have masked.
			const long = `## Verdict\n\nThe seam holds — vérifie: ${"x".repeat(4000)}\n\nTAIL: token=sk-secret 🎯 last line`;
			const result = composeResult(child({ text: long }), "review", 200, 1000, { childSessionFile: transcript, task: "Check it" });
			const file = readFileSync(result.details.reportFile!, "utf8");
			const body = file.slice(file.indexOf("\n---\n\n") + "\n---\n\n".length);
			// Byte for byte the child's words, and not the 200 bytes the parent was shown.
			expect(body).toBe(`${long}\n`);
			expect(body).toContain("token=sk-secret");
			expect(Buffer.byteLength(body, "utf8")).toBeGreaterThan(4000);
			expect(Buffer.byteLength((result.content[0] as { text: string }).text)).toBeLessThan(Buffer.byteLength(body, "utf8"));
			// The header admits the size of what follows it, so the reader can prove it read all of it.
			expect(file).toContain(`bytes: ${Buffer.byteLength(`${long}\n`, "utf8")}`);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("says so out loud when the report could not be written", () => {
		const dir = tempDir("pi-sub-nospill-");
		try {
			// A transcript path in a directory that does not exist: the write cannot land, and the parent must know.
			const result = composeResult(child({ text: "a whole report" }), "review", 8_000, 1000, {
				childSessionFile: join(dir, "no-such-dir", "c.jsonl"),
			});
			const text = (result.content[0] as { text: string }).text;
			expect(result.details.reportFile).toBeUndefined();
			expect(text).toContain("report: NOT WRITTEN");
			expect(text).toMatch(/report: NOT WRITTEN .*no-such-dir/);
			// A failed spill costs the pointer and never the answer.
			expect(text).toContain("a whole report");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	it("fills the byte budget when one enormous line would otherwise eat it", () => {
		// `truncateHead` never returns a partial line: given a 48 KB single line it stops at the 13-byte
		// heading, so the model would get a heading and 3987 bytes of the cap left unused.
		const blob = `## Conclusion\n\n${"payload ".repeat(6000)}\n\nEPILOGUE`;
		const result = composeResult(child({ text: blob }), "explore", 4000, 1000);
		const text = (result.content[0] as { text: string }).text;
		expect(text).toContain("## Conclusion");
		expect(text).toContain("payload");
		expect(text).not.toContain("EPILOGUE");
		expect(Buffer.byteLength(text)).toBeGreaterThan(4000);
	});

	it("cuts a byte budget at a character boundary, never mid-codepoint", () => {
		const text = (composeResult(child({ text: "é".repeat(5000) }), "explore", 100, 1000).content[0] as { text: string }).text;
		expect(text).not.toContain("\uFFFD");
		expect(text).toContain("é");
	});

	it("falls back to the transcript when there is nowhere to write the report", () => {
		const result = composeResult(child({ text: "y".repeat(5000) }), "explore", 1000, 1000);
		const text = (result.content[0] as { text: string }).text;
		expect(result.details.reportFile).toBeUndefined();
		expect(text).toContain("the rest is in the transcript above");
	});

	it("pairs the report file with its transcript", () => {
		expect(reportFileFor("/a/b/c.jsonl")).toBe("/a/b/c.report.md");
		expect(reportFileFor("/a/b/c.log")).toBe("/a/b/c.log.report.md");
	});

	it("reports an error exit as a tool error", () => {
		const result = composeResult(child({ exit: "error", error: "boom", text: "" }), "explore", 1000, 10);
		expect(result.isError).toBe(true);
		expect((result.content[0] as { text: string }).text).toContain("(the subagent returned no text)");
	});

	it("formats the progress line", () => {
		expect(formatProgress({ turns: 4, toolCalls: 7, lastTool: "bash", elapsedMs: 22_000, phase: "calling" }, 5)).toBe(
			"subagent running · turn 4 · 7 calls · bash · 22s · 5 tools",
		);
	});

	it("puts the run's speed on the progress line while the child writes", () => {
		// The measured pair alone: 240 tokens in 4 s of generating, whatever the 22 s of wall clock says.
		expect(
			formatProgress({ turns: 1, toolCalls: 0, elapsedMs: 22_000, phase: "thinking", generated: { outputTokens: 240, ms: 4_000 } }, 5),
		).toBe("subagent running · turn 1 · 0 calls · thinking · 22s · 5 tools · 60 t/s");
		// The response in flight is enough on its own, which is the point: the first answer of a run used to be
		// a card that said nothing about how fast it was arriving.
		expect(
			formatProgress(
				{ turns: 0, toolCalls: 0, elapsedMs: 3_000, phase: "thinking", stream: { turn: 1, ms: 2_000, decodeMs: 2_000, chars: 3_200, outputTokens: 800, estimated: true } },
				5,
			),
		).toBe("subagent running · turn 0 · 0 calls · thinking · 3s · 5 tools · ~400 t/s");
	});

	it("puts the room left in the context window on the progress line", () => {
		const base = { turns: 2, toolCalls: 1, elapsedMs: 9_000, phase: "thinking" as const };
		expect(formatProgress({ ...base, contextUsage: { tokens: 172_000, contextWindow: 200_000, percent: 86 } }, 5)).toBe(
			"subagent running · turn 2 · 1 calls · thinking · 9s · 5 tools · ctx 86%",
		);
		// A window the runtime cannot fill in is no figure to print — never `ctx 0%` for a reading that is missing.
		expect(formatProgress({ ...base, contextUsage: { tokens: null, contextWindow: 200_000, percent: null } }, 5)).not.toContain("ctx");
		expect(formatProgress(base, 5)).not.toContain("ctx");
	});

	it("leaves the response in flight off the settled card", () => {
		// A finished run has nothing streaming, and a frontend that drew the live line from a stale field would
		// be showing a child that no longer exists.
		const settled = composeResult(
			child({
				generated: { outputTokens: 100, ms: 2_000 },
				usage: { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 15, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
			}),
			"explore",
			20_000,
			5_000,
		);
		expect(settled.details.stream).toBeUndefined();
		expect(settled.details.generated).toEqual({ outputTokens: 100, ms: 2_000 });
		// The bill the running card showed is still there when the run ends.
		expect(settled.details.usage?.totalTokens).toBe(15);
		// A run that reported nothing prints no number rather than a zero.
		expect(composeResult(child({}), "explore", 20_000, 5_000).details.usage).toBeUndefined();
	});

	it("keeps how full the child's window got on the settled card", () => {
		const contextUsage = { tokens: 184_000, contextWindow: 200_000, percent: 92 };
		const settled = composeResult(child({ contextUsage }), "explore", 20_000, 5_000);
		// How close a run came is the difference between a thin report and a cut-off one, and a card that lost the
		// figure when the run ended could not tell them apart afterwards.
		expect(settled.details.contextUsage).toEqual(contextUsage);
		expect(composeResult(child({}), "explore", 20_000, 5_000).details.contextUsage).toBeUndefined();
	});
});

describe("limits file", () => {
	const root = tempDir("pi-sub-cfg-");
	afterEach(() => rmSync(root, { recursive: true, force: true }));

	function fixture(files: Record<string, unknown>) {
		const agentDir = join(root, `agent-${Object.keys(files).length}-${Math.random().toString(36).slice(2)}`);
		for (const [key, document] of Object.entries(files)) {
			const path = key === "global" ? join(agentDir, "extensions/pi-disciple/config.json") : join(root, "project", ".pi/extensions/pi-disciple/config.json");
			mkdirSync(join(path, ".."), { recursive: true });
			writeFileSync(path, JSON.stringify(document), "utf8");
		}
		process.env.PI_CODING_AGENT_DIR = agentDir;
		return agentDir;
	}

	it("defaults when no file exists", () => {
		fixture({});
		expect(loadSubagentLimits(root, false).limits).toEqual(DEFAULT_SUBAGENT_LIMITS);
	});

	it("reads the subagent section without needing pi-gate code", () => {
		fixture({ global: { gate: { permission: { "*": "allow" } }, subagent: { maxTurns: 7, keepTranscripts: 3 } } });
		const loaded = loadSubagentLimits(root, false);
		expect(loaded.limits.maxTurns).toBe(7);
		expect(loaded.limits.keepTranscripts).toBe(3);
		expect(loaded.limits.timeoutMinutes).toBe(DEFAULT_SUBAGENT_LIMITS.timeoutMinutes);
	});

	it("lets a trusted project tighten the limits", () => {
		fixture({
			global: { subagent: { maxTurns: 20 } },
			project: { subagent: { maxTurns: 4, timeoutMinutes: 2 } },
		});
		expect(loadSubagentLimits(join(root, "project"), true).limits.maxTurns).toBe(4);
	});

	it("reads a model pin and lets the project scope replace it", () => {
		fixture({
			global: { subagent: { model: "kilo:minimax/minimax-m2.7:free" } },
			project: { subagent: { model: "local/qwen3.8-flash-next" } },
		});
		const loaded = loadSubagentLimits(join(root, "project"), true);
		expect(loaded.limits.model).toBe("local/qwen3.8-flash-next");
		expect(loaded.errors).toEqual([]);
	});

	it("leaves the model unpinned when no file sets one", () => {
		fixture({ global: { subagent: { maxTurns: 5 } } });
		expect(loadSubagentLimits(root, false).limits.model).toBeUndefined();
	});

	it("reports a malformed model without disabling the tool", () => {
		fixture({ global: { subagent: { enabled: true, model: 42 } } });
		const loaded = loadSubagentLimits(root, false);
		expect(loaded.limits.enabled).toBe(true);
		expect(loaded.limits.model).toBeUndefined();
		expect(loaded.errors.join(" ")).toContain("subagent.model");
	});

	it("tolerates hand-written JSONC comments like pi-gate does", () => {
		const agentDir = join(root, `agent-jsonc-${Math.random().toString(36).slice(2)}`);
		const path = join(agentDir, "extensions/pi-disciple/config.json");
		mkdirSync(join(path, ".."), { recursive: true });
		writeFileSync(path, `{\n // pin the cheap local model\n "subagent": { "maxTurns": 6, "model": "local/qwen3.8-flash-next" }\n}\n`, "utf8");
		process.env.PI_CODING_AGENT_DIR = agentDir;
		const loaded = loadSubagentLimits(root, false);
		expect(loaded.limits.maxTurns).toBe(6);
		expect(loaded.limits.model).toBe("local/qwen3.8-flash-next");
		expect(loaded.errors.join(" ")).toContain("comments were stripped");
	});
});

describe("enabled switch", () => {
	it("reads subagent.enabled and defaults to on", () => {
		const root = tempDir("pi-sub-enabled-");
		mkdirSync(join(root, "extensions", "pi-disciple"), { recursive: true });
		mkdirSync(join(root, ".pi", "extensions", "pi-disciple"), { recursive: true });
		writeFileSync(join(root, "extensions", "pi-disciple", "config.json"), JSON.stringify({ subagent: { enabled: true } }), "utf8");
		writeFileSync(join(root, ".pi", "extensions", "pi-disciple", "config.json"), JSON.stringify({ subagent: { enabled: false } }), "utf8");
		expect(loadSubagentLimits(root, false, root).limits.enabled).toBe(true);
		expect(loadSubagentLimits(root, true, root).limits.enabled).toBe(false);
	});

	it("rejects a non-boolean enabled value", () => {
		const root = tempDir("pi-sub-enabled-");
		mkdirSync(join(root, "extensions", "pi-disciple"), { recursive: true });
		writeFileSync(join(root, "extensions", "pi-disciple", "config.json"), JSON.stringify({ subagent: { enabled: "no" } }), "utf8");
		const loaded = loadSubagentLimits(root, false, root);
		expect(loaded.limits.enabled).toBe(true);
		expect(loaded.errors.join(" ")).toMatch(/enabled must be a boolean/);
	});
});

describe("the budget extension in the result", () => {
	it("says what the human decided about a spent budget", () => {
		const result = composeResult(
			child({ ceiling: { reason: "maxTurns", outcome: "granted", turns: 40, minutes: 10 } }),
			"explore",
			20_000,
			90_000,
		);
		const text = (result.content[0] as { text: string }).text;
		expect(text).toContain("budget extended by the user at the turn limit: +40 turns / +10 min");
		// The card reads it off details, and the extension changes what the run was: not a cut, a longer rope.
		expect(result.details.ceiling).toEqual({ reason: "maxTurns", outcome: "granted", turns: 40, minutes: 10 });
	});

	it("names a refused extension, so a spent budget does not read as a glitch", () => {
		const refused = composeResult(
			child({ exit: "timeout", ceiling: { reason: "timeout", outcome: "dismissed", turns: 0, minutes: 0 } }),
			"explore",
			20_000,
			90_000,
		);
		expect((refused.content[0] as { text: string }).text).toContain(
			"extension went unanswered at the time budget (Esc, or the dialog timed out) — the limit stood",
		);
	});

	it("says nothing about budgets for a run that never spent one", () => {
		expect((composeResult(child(), "explore", 20_000, 1000).content[0] as { text: string }).text).not.toContain("budget");
	});

	it("keeps a granted extension on the live card, so a long run says it has more rope", () => {
		const details = progressDetails({ turns: 25, toolCalls: 9, elapsedMs: 40_000, phase: "thinking" }, {
			role: "explore",
			task: "survey the gate",
			model: "local/x (inherited)",
			shimTools: ["read"],
			nestedCalls: 9,
			ceiling: { reason: "maxTurns", outcome: "granted", turns: 20, minutes: 5 },
		});
		expect(details.ceiling).toEqual({ reason: "maxTurns", outcome: "granted", turns: 20, minutes: 5 });
	});

	it("carries the scheduling mode on the live and settled card, so a frontend can badge it", () => {
		const live = progressDetails({ turns: 1, toolCalls: 0, elapsedMs: 1, phase: "thinking" }, {
			role: "explore",
			task: "t",
			shimTools: [],
			nestedCalls: 0,
			executionMode: "parallel",
			maxConcurrent: 3,
			activeRuns: 2,
		});
		expect(live.executionMode).toBe("parallel");
		expect(live.maxConcurrent).toBe(3);
		expect(live.activeRuns).toBe(2);
		const settled = composeResult(child(), "explore", 20_000, 1000, { executionMode: "parallel", maxConcurrent: 3, activeRuns: 2 });
		expect(settled.details.executionMode).toBe("parallel");
		expect(settled.details.maxConcurrent).toBe(3);
		expect(settled.details.activeRuns).toBe(2);
		// A sequential run reports the mode alone: one child at a time has no ceiling and no roster.
		const solo = composeResult(child(), "explore", 20_000, 1000, { executionMode: "sequential" });
		expect(solo.details.executionMode).toBe("sequential");
		expect(solo.details.maxConcurrent).toBeUndefined();
		expect(solo.details.activeRuns).toBeUndefined();
		// A host that names no scheduling says nothing rather than guessing.
		const quiet = progressDetails({ turns: 1, toolCalls: 0, elapsedMs: 1, phase: "thinking" }, { role: "explore", task: "t", shimTools: [], nestedCalls: 0 });
		expect(quiet.executionMode).toBeUndefined();
	});
});
