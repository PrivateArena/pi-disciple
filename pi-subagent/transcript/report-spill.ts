/**
 * Where a spilled report goes and how it is written: the file a run's report is copied to, and the harness
 * header that says what kind of text follows it.
 *
 * Split out of `pi-subagent/run.ts`; `run.ts` imports `writeReport` and does *not* re-export it, because it was
 * never part of its public surface. Naming the file is `transcript/paths.ts::reportFileFor`'s job — imported from
 * the sibling directly, never through the `child.ts` facade.
 *
 * Why the file exists at all, and not only past the byte budget: the path is how a report reaches the *next*
 * child. A parent that re-types a report into another `task` pays for it in output tokens, again per hand-off,
 * and keeps a copy of something it had already delegated. A path costs one line, and the reader spends its own
 * context on the bytes.
 */

import { renameSync, rmSync, writeFileSync } from "node:fs";
import type { ReportSource } from "../final-report.ts";
import { reportFileFor } from "./paths.ts";

/** What the harness knows about the run that wrote a report file, and what a reader cannot re-derive. */
export interface ReportProvenance {
	role: string;
	exit: string;
	/** Whether the body is the report, the report of a tool-less rescue turn, or a fragment (`final-report.ts`). */
	source?: ReportSource;
	/** What the child was asked to do, on one line — without it, a handed-off report has no question attached. */
	task?: string;
	/** Where a `cut` report stopped (`report-tail.ts`): the seam the reader has to continue from. */
	tail?: string;
	/** When the run was answered. Absent means now, which is the run's end for every caller here. */
	atMs?: number;
}

/** Enough of the task to identify the delegation; the child's own words are the artifact, not this. */
const TASK_CHARS = 200;

/**
 * Said in the file, in the reader's own language. `run.ts` warns the *parent* in front of a fragment, but a
 * second child handed this path reads the file and nothing else — so the warning travels with the text.
 */
const SALVAGED_WARNING = "the body below is the last message the child managed to send, not a report — work it described, not work it finished (do not read it as an answer)";

/**
 * Said in the file for a report that *is* an answer and stops in the middle of one. A reader that cannot see the
 * difference between "the child finished" and "the child's server closed the stream" will build on a half report,
 * and the `cut:` seam under it is the one line that says where the rest belongs.
 */
const CUT_WARNING = "the child's provider ended this message in the middle of the report: everything after the `cut:` seam below was never written — continue from it, do not treat the text as complete";

/** One line, no quotes that would close the value early, no length a header should not carry. */
function oneLine(text: string): string {
	return text.replace(/[\r\n]+/g, " ").replace(/"/g, "'").trim().slice(0, TASK_CHARS);
}

/**
 * The front matter a report file opens with.
 *
 * Only the facts a reader cannot recover from the body and must not guess: who wrote it, whether the run actually
 * finished, whether the text is a report at all, when, and how many bytes the answer is. Everything after the
 * closing `---` is the child's own words, unedited — the header is the harness speaking once, at the door, and
 * then being quiet. Every value is quoted or colon-free, because front matter a machine cannot parse is a claim
 * about the report rather than a fact: `bytes:` is what lets a child prove it read the whole thing.
 */
function reportHeader(provenance: ReportProvenance, bodyBytes: number): string {
	const at = new Date(provenance.atMs ?? Date.now()).toISOString();
	return [
		"---",
		"kind: subagent-report",
		`role: ${provenance.role}`,
		`exit: ${provenance.exit}`,
		provenance.source ? `report: ${provenance.source}` : "",
		provenance.source === "salvaged" ? `warning: "${SALVAGED_WARNING}"` : "",
		provenance.source === "cut" ? `warning: "${CUT_WARNING}"` : "",
		provenance.source === "cut" && provenance.tail ? `cut: "${oneLine(provenance.tail)}"` : "",
		`at: ${at}`,
		provenance.task?.trim() ? `task: "${oneLine(provenance.task)}"` : "",
		`bytes: ${bodyBytes}`,
		"---",
	]
		.filter(Boolean)
		.join("\n");
}

/** What a spill attempt produced: the path the parent should cite, or the reason it cannot. */
export interface ReportSpill {
	file?: string;
	/** Why there is no file. Said to the parent, so a missing report is a fact and not a mystery to guess at. */
	error?: string;
}

/**
 * Write a run's report beside its transcript (`reportFileFor` names it). A file holding *only* the report — plus
 * the header above — is the cheap recovery path twice over: for a parent whose budget cut the text, and for a
 * later child asked to work from it instead of a re-typed summary.
 *
 * The text is written whole and untouched: no byte cap, no redaction, no line endings changed. The parent's copy
 * is what `maxResultBytes` trims, and a child handed this path has to be able to trust it is holding the answer
 * and not the middle of one — which is also why a failure is returned as an `error` instead of swallowed: the
 * parent must not be told a complete report is on disk when nothing was written.
 *
 * The write goes to a sibling `.tmp` and is renamed, so the reader that arrives mid-write either sees the previous
 * file or the complete one, never a half of it with a `report: final` header on the front.
 */
export function writeReport(transcriptFile: string | undefined, report: string, provenance?: ReportProvenance): ReportSpill {
	if (!transcriptFile || !report.trim()) return {};
	const file = reportFileFor(transcriptFile);
	const body = `${report}\n`;
	const header = reportHeader(provenance ?? { role: "unknown", exit: "unknown" }, Buffer.byteLength(body, "utf8"));
	const temp = `${file}.tmp`;
	try {
		writeFileSync(temp, `${header}\n\n${body}`, "utf8");
		renameSync(temp, file);
		return { file };
	} catch (error) {
		const reason = (error as Error).message;
		// A failed write leaves a `.tmp` behind, and removing it is the one piece of this failure worth cleaning
		// up — it is never renamed onto the real file, which is exactly how a half-written report would reach a
		// reader. A failure to clean up is not worth a second error.
		try {
			rmSync(temp, { force: true });
		} catch {
			/* nothing of ours survived */
		}
		return { error: reason };
	}
}
