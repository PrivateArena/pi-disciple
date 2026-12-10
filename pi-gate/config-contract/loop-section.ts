/**
 * The `gate.loop` section: the loop guard's types, its shipped default, its tolerant parser and the fold
 * that merges one block per config file (same layering rule as `gate.guard`).
 *
 * The guard is about *turns*, not permissions: a run that re-asks a question the context already answers
 * pays a full context read for a copy of an answer it already has, and a model that cannot stop re-asking
 * costs the run. `maxRepeats` is the only number a human needs to trust it: how many times the same
 * read-only call is really executed before the harness answers it with a pointer instead.
 */

import { checkedPattern, readBoolean, readNumber, trimmed } from "./tolerant-parse.ts";
import { isRecord } from "./action-vocabulary.ts";

export interface LoopConfig {
	enabled: boolean;
	/**
	 * How many times one identical read-only call is *executed* while nothing could have changed its
	 * answer. The next one is blocked with a note. `1` means "ask once, the context keeps the answer";
	 * `0` is refused (it would block the first call, which has never been answered).
	 */
	maxRepeats: number;
	/** How many calls back the guard remembers an identical read-only call, per actor (this session, or one child run). */
	windowCalls: number;
	/** Globs matched against one normalised shell segment that READ, so they can be answered from the context. */
	readOnlyCommands: string[];
	/** Globs that WRITE, and so retire every earlier answer. Checked before {@link readOnlyCommands}. */
	mutatingCommands: string[];
	/** Tool names the guard never judges (their repeats are the tool's own business). */
	excludeTools: string[];
	/**
	 * How much the blocked call is told. The note REPLACES the result, so its length is spent from the same
	 * budget the guard is saving: `terse` (default) is one line with the asking count in it, `full` explains
	 * the mechanism as well. The count is in both on purpose — a note that reads the same every time puts the
	 * same text in front of a model that is already repeating itself, which is the failure being treated.
	 */
	note: "terse" | "full";
}

/** The two note styles, and the shipped one. */
export const LOOP_NOTE_STYLES = ["terse", "full"] as const;

/**
 * On by default: the loop it stops costs the whole run, and what it costs on a false positive is one call
 * the model is told how to re-ask properly.
 */
export const DEFAULT_LOOP_CONFIG: LoopConfig = {
	enabled: true,
	maxRepeats: 2,
	windowCalls: 24,
	readOnlyCommands: [],
	mutatingCommands: [],
	excludeTools: [],
	note: "terse",
};

/** Bounds a config can be told: a guard that counts forever is a leak, and one that counts nothing is off. */
export const LOOP_WINDOW_LIMIT = 512;

/**
 * Parse one `gate.loop` block of one config file, returning only the keys that file wrote — the
 * written-keys-only rule that lets {@link mergeLoopConfigs} layer files the way the rest of `gate` does.
 */
export function parseLoopConfig(raw: unknown, where: string, errors: string[]): Partial<LoopConfig> {
	const loop: Partial<LoopConfig> = {};
	if (!isRecord(raw)) {
		errors.push(`${where} must be an object, ignored`);
		return loop;
	}
	const doc = raw as Record<string, unknown>;
	const enabled = readBoolean(doc, "enabled", `${where}.enabled`, errors);
	if (enabled !== undefined) loop.enabled = enabled;
	const maxRepeats = readNumber(doc, "maxRepeats", `${where}.maxRepeats`, 1, errors);
	if (maxRepeats !== undefined) loop.maxRepeats = maxRepeats;
	const windowCalls = readNumber(doc, "windowCalls", `${where}.windowCalls`, 1, errors);
	if (windowCalls !== undefined) {
		if (windowCalls > LOOP_WINDOW_LIMIT) {
			errors.push(`${where}.windowCalls is capped at ${LOOP_WINDOW_LIMIT}, using that`);
			loop.windowCalls = LOOP_WINDOW_LIMIT;
		} else {
			loop.windowCalls = windowCalls;
		}
	}
	const list = (key: "readOnlyCommands" | "mutatingCommands" | "excludeTools"): string[] | undefined => {
		const value = doc[key];
		if (value === undefined) return undefined;
		if (!Array.isArray(value)) {
			errors.push(`${where}.${key} must be an array of patterns, ignored`);
			return undefined;
		}
		const out: string[] = [];
		for (const item of value) {
			if (typeof item !== "string" || !item.trim()) {
				errors.push(`${where}.${key} entries must be non-empty patterns, one ignored`);
				continue;
			}
			// A bare name (`zcodegraph`) is the spelling a human reaches for; make it mean the command and
			// its arguments, so the list is not silently inert for the one call it was written about.
			const pattern = item.trim();
			const shape = key === "excludeTools" ? pattern : pattern.includes(" ") || pattern.includes("*") ? pattern : `${pattern} *`;
			if (key !== "excludeTools" && checkedPattern(shape, `${where}.${key} "${pattern}"`, errors) === undefined) continue;
			out.push(shape);
		}
		return out;
	};
	const readOnly = list("readOnlyCommands");
	if (readOnly) loop.readOnlyCommands = readOnly;
	const mutating = list("mutatingCommands");
	if (mutating) loop.mutatingCommands = mutating;
	const excluded = list("excludeTools");
	if (excluded) loop.excludeTools = excluded.map((name) => name.toLowerCase());
	const note = trimmed(doc.note);
	if (note !== undefined) {
		if (!LOOP_NOTE_STYLES.includes(note as (typeof LOOP_NOTE_STYLES)[number])) {
			errors.push(`${where}.note must be one of ${LOOP_NOTE_STYLES.join(" | ")}, ignored`);
		} else {
			loop.note = note as LoopConfig["note"];
		}
	}
	return loop;
}

/**
 * Fold the `gate.loop` blocks the policy read, lowest precedence first.
 *
 * Scalars are last-file-wins like every other gate key. The three *lists* are concatenated, like
 * `gate.hardDeny`: naming one more read-only command in a project file is an addition, and must not be
 * able to delete what the global file declared — least-privilege in the safe direction (an extra read-only
 * name only widens what the guard may answer from the context, which is the one thing worth being careful
 * about, so it is the human's own file that can do it).
 */
export function mergeLoopConfigs(files: readonly (Partial<LoopConfig> | undefined)[]): LoopConfig {
	const merged: LoopConfig = { ...DEFAULT_LOOP_CONFIG, readOnlyCommands: [], mutatingCommands: [], excludeTools: [] };
	for (const loop of files) {
		if (!loop) continue;
		for (const key of ["enabled", "maxRepeats", "windowCalls", "note"] as const) {
			const value = loop[key];
			if (value !== undefined) Object.assign(merged, { [key]: value });
		}
		merged.readOnlyCommands.push(...(loop.readOnlyCommands ?? []));
		merged.mutatingCommands.push(...(loop.mutatingCommands ?? []));
		merged.excludeTools.push(...(loop.excludeTools ?? []));
	}
	return merged;
}
