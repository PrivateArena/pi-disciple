/**
 * Transcript retention: which of a role's transcripts survive a run, and what happens to the reports of the ones
 * that do not (FM-15). Split out of `child.ts`, which keeps re-exporting it as its facade.
 *
 * Reports used to follow their transcript exactly. They do not any more, because a report is now the one
 * artifact a *later* child is pointed at (`pi-subagent/run.ts` prints its path on every run, and
 * `pi-subagent/prompt.ts` teaches a child to read one): a report deleted the moment its bulky transcript aged out
 * was a pointer pulled out from under a hand-off three turns old. So transcripts keep FM-15's rule, and a report
 * whose transcript is gone is kept a little longer on its own account — long enough that a path a parent was
 * given since the last `keep` runs still resolves, bounded so a long session cannot leave an endless shelf.
 *
 * Which transcripts fill the `keep` slots is not plain newest-first: a transcript whose report survives on the
 * orphan shelf is redundant, so it is deleted before a sole-copy transcript (one with no report beside it) is
 * touched. Debug-log dirs hold no `.report.md` at all, so every file ties there and behaviour is unchanged.
 */

import { existsSync, readdirSync, statSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { reportFileFor } from "./paths.ts";

function mtimeMsOf(path: string): number {
	try {
		return statSync(path).mtimeMs;
	} catch {
		/* unreadable entries sort oldest, so they are the first to go */
		return 0;
	}
}

function newestFirst(paths: string[]): string[] {
	return paths.map((path) => ({ path, mtimeMs: mtimeMsOf(path) })).sort((a, b) => b.mtimeMs - a.mtimeMs).map((entry) => entry.path);
}

/**
 * Keep `keep` transcripts per dir and delete the rest (FM-15), preferring the sole copies: a transcript with a
 * report beside it is redundant (the report survives its deletion on the orphan shelf), so report-ful
 * transcripts go before any report-less one is touched, oldest-first within each class. A report owned by a kept
 * transcript always survives with it; a report whose transcript is being deleted now, or went earlier, survives
 * only while there are fewer than `keep` such orphans, newest first — at most `2 * keep` reports on disk either way.
 *
 * A dir with no reports (the debug-log dir) ties on every file, which is plain newest-`keep`.
 *
 * The returned count is transcripts, which is what the model is told and what the word means on the card.
 */
export async function pruneTranscripts(dir: string, keep: number): Promise<number> {
	if (!existsSync(dir)) return 0;
	let names: string[];
	try {
		names = readdirSync(dir);
	} catch {
		return 0;
	}
	const transcripts = newestFirst(names.filter((name) => name.endsWith(".jsonl")).map((name) => join(dir, name)));
	// A transcript with no report beside it is the only copy of its run; a report-ful one is redundant while the
	// orphan shelf keeps its report. `Array#sort` is stable, so newest-first order survives inside each class.
	const soleCopy = (path: string) => !existsSync(reportFileFor(path));
	const ranked = [...transcripts].sort((a, b) => Number(soleCopy(b)) - Number(soleCopy(a)));
	const kept = new Set(ranked.slice(0, Math.max(0, keep)));
	const victims = transcripts.filter((path) => !kept.has(path));
	const owned = new Set([...kept].map((path) => reportFileFor(path)));
	// Every other report file: orphaned by an earlier pass, or by the victims listed above.
	const orphans = newestFirst(names.filter((name) => name.endsWith(".report.md")).map((name) => join(dir, name)).filter((report) => !owned.has(report)));
	const spared = orphans.slice(0, Math.max(0, keep));
	let removed = 0;
	for (const victim of [...victims, ...orphans.filter((report) => !spared.includes(report))]) {
		try {
			await rm(victim, { force: true });
			removed += victim.endsWith(".jsonl") ? 1 : 0;
		} catch {
			/* best effort */
		}
	}
	return removed;
}
