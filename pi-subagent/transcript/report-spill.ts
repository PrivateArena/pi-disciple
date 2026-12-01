/**
 * Where a spilled report goes and how it is written: the file a run's report is copied to, and the harness
 * header that says what kind of text follows it.
 *
 * Split out of `pi-subagent/run.ts`; `run.ts` imports these two functions and does *not* re-export them, because
 * they were never part of its public surface. Naming the file is `transcript/paths.ts::reportFileFor`'s job —
 * imported from the sibling directly, never through the `child.ts` facade.
 *
 * Why the file exists at all, and not only past the byte budget: the path is how a report reaches the *next*
 * child. A parent that re-types a report into another `task` pays for it in output tokens, again per hand-off,
 * and keeps a copy of something it had already delegated. A path costs one line, and the reader spends its own
 * context on the bytes.
 */

import { writeFileSync } from "node:fs";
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
	/** When the run was answered. Absent means now, which is the run's end for every caller here. */
	atMs?: number;
}

/** Enough of the task to identify the delegation; the child's own words are the artifact, not this. */
const TASK_CHARS = 200;

/**
 * Said in the file, in the reader's own language. `run.ts` warns the *parent* in front of a fragment, but a
 * second child handed this path reads the file and nothing else — so the warning travels with the text.
 */
const SALVAGED_WARNING = "the body below is the last message the child managed to send, not a report: work it described, not work it finished";

/** One line, no quotes that would close the value early, no length a header should not carry. */
function oneLine(text: string): string {
	return text.replace(/[\r\n]+/g, " ").replace(/"/g, "'").trim().slice(0, TASK_CHARS);
}

/**
 * The front matter a report file opens with.
 *
 * Only the four facts a reader cannot recover from the body and must not guess: who wrote it, whether the run
 * actually finished, whether the text is a report at all, and when. Everything after the closing `---` is the
 * child's own words, unedited — the header is the harness speaking once, at the door, and then being quiet.
 */
export function reportHeader(provenance: ReportProvenance): string {
	const at = new Date(provenance.atMs ?? Date.now()).toISOString();
	return [
		"---",
		"kind: subagent-report",
		`role: ${provenance.role}`,
		`exit: ${provenance.exit}`,
		provenance.source ? `report: ${provenance.source}` : "",
		provenance.source === "salvaged" ? `warning: ${SALVAGED_WARNING}` : "",
		`at: ${at}`,
		provenance.task?.trim() ? `task: "${oneLine(provenance.task)}"` : "",
		"---",
	]
		.filter(Boolean)
		.join("\n");
}

/**
 * Write a run's report beside its transcript and return the path (`reportFileFor` names it), or `undefined` when
 * there is nowhere to write or nothing worth writing. A file holding *only* the report — plus the header above —
 * is the cheap recovery path twice over: for a parent whose budget cut the text, and for a later child asked to
 * work from it instead of a re-typed summary.
 */
export function writeReport(transcriptFile: string | undefined, report: string, provenance?: ReportProvenance): string | undefined {
	if (!transcriptFile || !report.trim()) return undefined;
	const file = reportFileFor(transcriptFile);
	const header = reportHeader(provenance ?? { role: "unknown", exit: "unknown" });
	try {
		writeFileSync(file, `${header}\n\n${report}\n`, "utf8");
		return file;
	} catch {
		return undefined;
	}
}
