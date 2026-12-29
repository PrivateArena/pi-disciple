/**
 * Result composition (plan step 16), kept out of `index.ts` so it is unit testable without a live provider.
 *
 * Three concerns have since split out, one module per question: the one-child rule and its
 * process-global slot live in `run-guard.ts`; what a card is drawn from — the `@gotgenes/pi-subagents`
 * `details` vocabulary — lives in the `card/` package; the byte budget on a report lives in
 * `report-budget.ts`. This module keeps its name and its whole public surface as the facade over them,
 * and keeps the one thing that was never separable: `composeResult`, the seam that joins a child's report,
 * the byte cap and the card fields into a tool result. Production importers now go to the real module; the
 * tests and `verification/` reach the moved symbols through here.
 */

import { formatSize, type AgentToolResult } from "@earendil-works/pi-coding-agent";
import type { ChildResult } from "./child.ts";
import type { ReportReason, ReportSource } from "./final-report.ts";
import { formatCeiling } from "./labels.ts";
import type { RoleId } from "./roles.ts";
import { uiStatus } from "./card/ui-status.ts";
import { cardFields, type SubagentDetails } from "./card/details.ts";
import { reportHead } from "./report-budget.ts";
import { writeNoTextReport, writeReport } from "./transcript/report-spill.ts";

export { clip } from "./labels.ts";

/**
 * What a run's report source says about the text it is attached to.
 *
 * Only the two kinds that can mislead a reader are ever said: an ordinary report gets no banner, because a
 * banner on every report is a banner nobody reads. `salvaged` is the dangerous one — a fragment of mid-task
 * narration is what a parent will otherwise take for a completed delegation. `cut` is the quieter one: the text
 * *is* a report, and it stops in the middle of a sentence because the child's provider ended the stream and
 * called it a clean stop, which no stop reason in the protocol would ever say.
 */
export function reportNote(
	source: ReportSource | undefined,
	hasText: boolean,
	reason?: ReportReason,
	tail?: string,
): { header?: string; banner?: string } {
	const why = reason === "malformed" ? "on a tool call written as text, which ran nothing" : "without a report";
	if (source === "rescued") {
		// A cut report that came back whole says so, because "the run ended without a report" would be a lie about
		// a report that was two thirds written before the turn was asked for.
		if (reason === "cut") return { header: "report: completed in one tool-less turn — its provider had stopped the first half mid-thought" };
		return { header: `report: written in one tool-less turn, because the run ended ${why}` };
	}
	if (source === "cut") {
		const seam = tail ? `It stopped here: "${tail.replace(/\s+/g, " ").trim()}"` : "Its last line proves the text did not finish";
		const asked = reason === "cut" ? "A continuation turn on the same session was already spent, so the seam may still be in the text." : "";
		return {
			header: `report: CUT OFF — the provider ended the message mid-thought. ${seam}`,
			banner: `⚠ REPORT CUT OFF. ${seam} — this is the child's server ending the stream, not the child giving up, and the bytes after the seam were never written. Do not read this as the whole answer. To finish it, delegate again with the report path above and that seam quoted (a report file says the same in its own header), and ask for what follows. ${asked}`.trim(),
		};
	}
	if (source !== "salvaged") return {};
	return {
		header: "report: NONE — the text below is a fragment, not an answer",
		banner: hasText
			? `⚠ NO FINAL REPORT. This child ended ${why}, so what follows is the last message it managed to send — work it described, not work it finished. Do not treat it as a report.`
			: "⚠ NO FINAL REPORT. This child was cut off before it could summarise and left no text at all. Read the transcript below for what it actually did.",
	};
}

/**
 * The facade over the split-out modules: everything this module exported before is still reachable from
 * here, by the same name. The run guard (`run-guard.ts`) — the only process-global state in the extension,
 * and the reason a `/reload` cannot start a second child.
 */
export { RUN_GUARD_KEY, claimGuard, currentGuard, hasWritableRun, releaseGuard, runningGuards } from "./run-guard.ts";
export type { RunGuard } from "./run-guard.ts";

/**
 * And the frontend `details` contract (`card/`): the status vocabulary the card branches on, the fields the
 * card is drawn from, and the complete `details` a progress update carries.
 */
export type { SubagentUiStatus } from "./card/ui-status.ts";
export { uiStatus } from "./card/ui-status.ts";
export { formatTokens, previewOf, cardFields, formatRate } from "./card/details.ts";
export type { SubagentCardFields, SubagentDetails } from "./card/details.ts";
export { formatProgress, progressDetails } from "./card/progress.ts";
export type { ProgressContext } from "./card/progress.ts";

/**
 * The model-facing result: a status header, then the report.
 *
 * The report is the artifact the delegation was paid for, so it goes back whole up to
 * `subagent.maxResultBytes` — the old habit of cutting it and pointing at the transcript was
 * counter-productive: recovering the tail from a session JSONL costs the parent far more than the bytes it
 * was spared. Beyond the cap, the head (the child's conclusion, which is what leads a report) goes to the
 * model and the complete report is written beside the transcript, which the model is told to read. The
 * card always gets the whole report through `details.report`.
 *
 * The report file is written on *every* run with a transcript and some text, not only past the cap. The extra
 * write is a few kilobytes; what it buys is that a report can be handed to the next child as a path instead of
 * re-typed into its `task` — parent output tokens, paid again per hand-off, for text the parent already has.
 * The head stays inline either way, because the parent still has to read the conclusion to decide anything: the
 * file is for the child that comes after, not a reason for the parent to go and fetch.
 * A run that worked but wrote no text gets a note-only file instead: one harness paragraph naming the transcript
 * as the only copy (`transcript/report-spill.ts::writeNoTextReport`), so the `report:` line still points somewhere.
 *
 * What that file holds is the whole report, byte for byte — the cap above trims the *parent's* copy and never the
 * artifact, because a child handed the path cannot tell a faithful report from a cut one, and will build on it. So
 * a failure of the write is said out loud: a parent that believes a complete report is on disk, with no `report:`
 * line to tell it otherwise, has been handed a rumour instead of a path.
 */
export function composeResult(
	result: ChildResult,
	role: RoleId,
	maxResultBytes: number,
	elapsedMs: number,
	extra: Partial<SubagentDetails> = {},
): AgentToolResult<SubagentDetails> {
	const report = result.text ?? "";
	const cut = reportHead(report, maxResultBytes);
	const body = cut.head.trimEnd();
	const answer = body || "(the subagent returned no text)";
	const note = reportNote(result.reportSource, body !== "", result.reportReason, result.reportTail);
	const sessionFile = result.childSessionFile ?? extra.childSessionFile;
	const childSessionId = result.childSessionId ?? extra.childSessionId;
	const spill = report.trim()
		? writeReport(sessionFile, report, { role, exit: result.exit, source: result.reportSource, task: extra.task, tail: result.reportTail, atMs: Date.now() })
		: writeNoTextReport(sessionFile, { role, exit: result.exit, source: result.reportSource, task: extra.task, turns: result.turns, toolCalls: result.toolCalls, lastTool: result.lastTool });
	const spillFile = spill.file;
	const status = result.exit === "done" ? "DONE" : `INCOMPLETE (${result.exit})`;
	// A run a human ended is the one result whose explanation outranks its own header: the sentence comes from
	// the client that stopped it, verbatim, and a bare `INCOMPLETE (aborted)` is what invites a retry of the
	// command that was just refused. Nothing is invented when there is none — an ordinary run says nothing.
	const stoppedBy =
		typeof extra.stoppedBy === "string" && extra.stoppedBy.trim() ? extra.stoppedBy.trim() : undefined;
	const ceilingNote = formatCeiling(result.ceiling);
	const header =
		`[subagent ${role} · ${status} · ${result.turns} turns · ${result.toolCalls} tool calls · ${(elapsedMs / 1000).toFixed(1)}s]` +
		(stoppedBy ? `\n${stoppedBy}` : "") +
		(result.reminders ? `\nreminders: ${result.reminders} (a tool call written as text runs nothing)` : "") +
		(note.header ? `\n${note.header}` : "") +
		(extra.model ? `\nmodel: ${extra.model}` : "") +
		(extra.thinking ? `\nthinking: ${extra.thinking}` : "") +
		(ceilingNote ? `\n${ceilingNote}` : "") +
		(spillFile ? `\nreport: ${spillFile}` : spill.error ? `\nreport: NOT WRITTEN — the complete report exists only in this message (${spill.error})` : "") +
		(sessionFile ? `\ntranscript: ${sessionFile}` : "") +
		(result.turnLogFile ? `\nrun log: ${result.turnLogFile}` : "") +
		(result.error ? `\nerror: ${result.error}` : "");
	const cutNote = `[… the report is ${formatSize(cut.totalBytes)} and only its first ${formatSize(Buffer.byteLength(answer))} is shown here, per subagent.maxResultBytes`;
	const footer = !cut.truncated
		? ""
		: spillFile
			? `\n\n${cutNote}. The COMPLETE report: ${spillFile} — the same file as the report line above; its header says who wrote it, the rest is the child's own words. Do not re-read the transcript to recover the rest.]`
			: `\n\n${cutNote}; the rest is in the transcript above.]`;
	return {
		content: [{ type: "text", text: `${header}\n\n${note.banner ? `${note.banner}\n\n` : ""}${answer}${footer}` }],
		details: {
			status: uiStatus(result.exit),
			role,
			exit: result.exit,
			ceiling: result.ceiling,
			reportSource: result.reportSource,
			...(result.reportReason ? { reportReason: result.reportReason } : {}),
			...(result.reportTail ? { reportTail: result.reportTail } : {}),
			reminders: result.reminders,
			...(result.turnLogFile ? { turnLogFile: result.turnLogFile } : {}),
			// The trail a running card was showing, kept so a card reloaded after the run still says what the child
			// thought. The model-facing text above never mentions it.
			reasoning: result.reasoning,
			turns: result.turns,
			toolCalls: result.toolCalls,
			// The live card's speed counters, kept so a card opened after the run still says how fast it went.
			generated: result.generated,
			// The whole bill, on the settled card too: `tokens` is this number pre-formatted, and a frontend that
			// draws its own card would otherwise show a running total and then lose it the moment the run ended.
			usage: result.usage,
			// The window on the settled card too: how close a child came is the difference between a thin report and
			// one that was cut off, and a card that lost the figure at the moment the run ended could not tell them.
			contextUsage: result.contextUsage,
			childSessionFile: sessionFile,
			childSessionId,
			truncated: cut.truncated,
			elapsedMs,
			task: extra.task,
			// A fragment is warned about where it is read: `details.report` is what a frontend that draws its own
			// card shows as the report, so the banner goes on in front of it, while the spilled file keeps the child's
			// words verbatim and says what it is in its own header (`transcript/report-spill.ts`) instead.
			report: note.banner ? `${note.banner}\n\n${report}` : report,
			...(spillFile ? { reportFile: spillFile } : {}),
			...cardFields(
				{ role, task: extra.task ?? "", model: extra.model },
				{ toolCalls: result.toolCalls, elapsedMs, agentId: childSessionId, usage: result.usage, report },
			),
			...extra,
		},
		usage: result.usage,
		isError: result.exit === "error",
	};
}
