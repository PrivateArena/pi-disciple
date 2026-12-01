/**
 * The human's own reporting rules for a child (`subagent.reportPromptFile`), and the only route by which a file
 * outside this extension reaches a child's context.
 *
 * Why a file and not more of our prose: what a good report looks like is the project's business, not ours, and
 * it is already the case that a person who wants a child to answer differently writes it into the `task` of
 * every call — parent *output* tokens, paid again per delegation, squatting in the parent's context forever.
 * One path in the config moves the same text to child *input* tokens the parent never pays, and lets it be three
 * lines or three hundred without this code caring. So the split is: the shape of the hand-off is ours and
 * mechanical (`transcript/report-spill.ts`), the house style is theirs, and this module only reads it.
 *
 * It travels as the child's one *context file* (`child.ts::makeNullLoader`), not as a skill: the child's loader
 * answers `skills: []` on purpose — no extensions, no discovery — and force-injecting a skill body would pay its
 * whole length on every turn, which is the one thing progressive disclosure exists to avoid.
 *
 * Deliberately uncached, unlike the config file beside it: a style document is the kind of thing a person edits
 * between two runs and expects the next child to obey.
 */

import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, resolve } from "node:path";

/**
 * What a report-rules document is worth on the wire. Beyond it the file is doing something else (a whole
 * styleguide, a manual) and the child would rather spend its context on the code; the surplus is reported, not
 * silently kept.
 */
export const REPORT_PROMPT_MAX_BYTES = 16_000;

export interface ReportPrompt {
	/** The resolved path, which is what the child is shown as the file's own name. */
	path: string;
	content: string;
}

export interface ReportPromptRead {
	prompt?: ReportPrompt;
	/** A problem worth telling the human about; nothing here changes the run otherwise. */
	error?: string;
}

/** `~` and cwd-relative spellings are what a person writes in a config file, so both are honoured. */
export function resolveReportPromptPath(file: string, cwd: string): string {
	const text = file.trim().replace(/^~(?=$|[/\\])/, () => homedir());
	return isAbsolute(text) ? text : resolve(cwd, text);
}

/**
 * Read `subagent.reportPromptFile`, or explain why it could not be read. Every failure is an error *string*:
 * a missing style document is not a reason to refuse a delegation, and an unreadable one is not a reason to
 * run a child without its rules either — both are worth a line in the parent's notices.
 */
export function readReportPrompt(file: string | undefined, cwd: string): ReportPromptRead {
	const text = file?.trim();
	if (!text) return {};
	const path = resolveReportPromptPath(text, cwd);
	if (!existsSync(path)) return { error: `subagent.reportPromptFile names no file: ${path}` };
	// A directory would read as an error on some platforms and as nothing on others; name the mistake instead.
	if (statSync(path).isDirectory()) return { error: `subagent.reportPromptFile is a directory, not a file: ${path}` };
	let raw: string;
	try {
		raw = readFileSync(path, "utf8");
	} catch (error) {
		return { error: `subagent.reportPromptFile could not be read (${path}): ${(error as Error).message}` };
	}
	const content = raw.trim();
	if (!content) return { error: `subagent.reportPromptFile is empty: ${path}` };
	const bytes = Buffer.byteLength(content, "utf8");
	if (bytes > REPORT_PROMPT_MAX_BYTES) {
		return { error: `subagent.reportPromptFile is ${bytes} bytes and ${REPORT_PROMPT_MAX_BYTES} is the limit, so it is not sent: ${path}` };
	}
	return { prompt: { path, content } };
}
