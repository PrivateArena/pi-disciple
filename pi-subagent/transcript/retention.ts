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
 * Keep the newest `keep` transcripts and delete the rest (FM-15). A report owned by a kept transcript always
 * survives with it; a report whose transcript is being deleted now, or went earlier, survives only while there
 * are fewer than `keep` such orphans, newest first — at most `2 * keep` reports on disk either way.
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
	const kept = transcripts.slice(0, Math.max(0, keep));
	const victims = transcripts.slice(kept.length);
	const owned = new Set(kept.map((path) => reportFileFor(path)));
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
