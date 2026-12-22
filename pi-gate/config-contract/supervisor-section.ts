/**
 * The `gate.supervisor` section: detect an assistant turn that ended before its work was finished.
 *
 * The two built-in detectors are deliberately separate from custom pattern rules. Built-ins are selected with
 * `checkThinkingOnly` and `checkShortText`, or switched off by id in `disableRules`; custom rules have the same
 * shape as `gate.guard.rules`. This keeps list merging predictable across global and project config files.
 */

import { REGEX_PROBE_LIMIT } from "../pattern/regex-dialect.ts";
import { isRecord } from "./action-vocabulary.ts";
import { isGuardAction, type GuardAction } from "./guard-section.ts";
import { checkedPattern, readBoolean, readNumber, trimmed } from "./tolerant-parse.ts";

export type SupervisorAction = GuardAction;

export const SUPERVISOR_BUILTIN_RULE_IDS = ["thinking-only", "short-text"] as const;
export type SupervisorBuiltinRuleId = (typeof SUPERVISOR_BUILTIN_RULE_IDS)[number];

/** A human-written detector, matched against the tail of the visible answer (or thinking when there is none). */
export interface SupervisorRuleConfig {
	id: string;
	pattern: string;
	label?: string;
	advice?: string;
}

export interface SupervisorShortTextConfig {
	/** A zero disables the character limit. */
	maxChars: number;
	/** A zero disables the word limit. A message is short only when every enabled limit is within its bound. */
	maxWords: number;
	/** Require a thinking block before the short-text detector can fire. Off by default so non-thinking models are covered. */
	requireThinking: boolean;
	/** Require plan/narration language before the short-text detector can fire. */
	requireNarration: boolean;
	/** Ignore thinking blocks shorter than this many characters; zero disables the check. */
	minThinkingChars: number;
	/** Unset uses the built-in final-answer vetoes; an explicit empty array disables that veto. */
	finalPatterns?: string[];
	/** Unset uses the built-in narration patterns; an explicit empty array means no narration pattern can match. */
	narrationPatterns?: string[];
}

export interface SupervisorConfig {
	enabled: boolean;
	/** `remind` appends the continuation and asks Pi for another turn; `notify` only reports it. */
	action: SupervisorAction;
	/** Continuations per session, refilled by the next real tool call. */
	maxContinuations: number;
	/** The instruction appended to the assistant context when a continuation is due. */
	prompt: string;
	/** Characters of the message tail read by custom rules and pattern vetoes. */
	scanTailChars: number;
	checkThinkingOnly: boolean;
	checkShortText: boolean;
	shortText: SupervisorShortTextConfig;
	/** Built-in ids (`thinking-only`, `short-text`) or custom rule ids to switch off. */
	disableRules: string[];
	/** Extra pattern detectors, concatenated across config files like `gate.guard.rules`. */
	rules: SupervisorRuleConfig[];
	/** A match here vetoes every supervisor detector for this message. */
	allowPatterns: string[];
	/** Provider stop reasons eligible for supervision. */
	stopReasons: string[];
}

export type PartialSupervisorConfig = Partial<Omit<SupervisorConfig, "shortText">> & {
	shortText?: Partial<SupervisorShortTextConfig>;
};

export const DEFAULT_SUPERVISOR_PROMPT =
	"Your previous message stopped before the task was finished. Continue from where it left off. Do not restart, repeat, or merely summarize the work; finish the remaining steps and then give the final result. Do not stop again until the task is complete.";

export const DEFAULT_SUPERVISOR_STOP_REASONS = ["stop", "length"];

/**
 * These vetoes recognize a closing answer without rejecting a brief plan such as "I'll inspect the file".
 * The last two cover shapes a completed turn ends on: a message that hands the next step to the human as a
 * question ("I should rerun the probe?"), and the closing idiom "let me know".
 */
export const DEFAULT_SUPERVISOR_FINAL_PATTERNS: readonly string[] = [
	"re:^\\s*(?:done|finished|complete|completed|summary|final answer|in conclusion|overall|thus|therefore|here (?:is|are)|the (?:result|answer|summary))\\b",
	"re:^\\s*(?:i(?:'|’)ve\\s+(?:done|finished|completed)|i have\\s+(?:done|finished|completed)|we(?:'|’)ve\\s+(?:done|finished|completed)|we have\\s+(?:done|finished|completed))\\b",
	"re:\\b(?:all (?:tests|checks) (?:pass|passed)|tests? (?:pass|passed)|checks? (?:pass|passed)|work (?:is )?complete|task (?:is )?complete|final (?:answer|summary|report)|in conclusion|summar\\w*)\\b",
	"re:\\b(?:done|finished|completed)\\b",
	"re:\\b(?:is|was|are|were)\\s+complete\\b",
	"re:\\blet me know\\b",
	"re:\\?\\s*$",
];

/**
 * The short-text rule starts with these conservative narration patterns unless the config replaces them.
 * The openers name the model's own pending work ("I'll inspect", "Reading the config", "Now I need"):
 * a bare sentence-opening "Next", "Now", "First" or "Then" is deliberately absent, because prose that
 * explains or instructs the human opens that way too, and chasing it costs a turn off a finished answer.
 */
export const DEFAULT_SUPERVISOR_NARRATION_PATTERNS: readonly string[] = [
	"re:^\\s*(?:i(?:'|’)ll|i will|i need(?: to)?|i should|i must|let me|now i|next i|first i|then i|starting (?:with|to))\\b",
	"re:^\\s*(?:reading|inspecting|checking|running|editing|writing|creating|updating|fixing|implementing|looking|searching|testing|building|verifying)\\b",
];

export const DEFAULT_SUPERVISOR_CONFIG: SupervisorConfig = {
	enabled: true,
	action: "remind",
	maxContinuations: 2,
	prompt: DEFAULT_SUPERVISOR_PROMPT,
	scanTailChars: REGEX_PROBE_LIMIT,
	checkThinkingOnly: true,
	checkShortText: true,
	shortText: {
		maxChars: 180,
		maxWords: 0,
		requireThinking: false,
		requireNarration: true,
		minThinkingChars: 0,
	},
	disableRules: [],
	rules: [],
	allowPatterns: [],
	stopReasons: [...DEFAULT_SUPERVISOR_STOP_REASONS],
};

function parsePatternList(value: unknown, key: string, where: string, errors: string[]): string[] | undefined {
	if (!Array.isArray(value)) {
		errors.push(`${where}.${key} must be an array of patterns, ignored`);
		return undefined;
	}
	const patterns: string[] = [];
	for (const pattern of value) {
		if (typeof pattern !== "string" || !pattern.trim()) {
			errors.push(`${where}.${key} entries must be non-empty patterns, one ignored`);
			continue;
		}
		if (checkedPattern(pattern, `${where}.${key} "${pattern}"`, errors) !== undefined) patterns.push(pattern);
	}
	if (value.length > 0 && patterns.length === 0) return undefined;
	return patterns;
}

function parseStringList(value: unknown, key: string, where: string, errors: string[]): string[] | undefined {
	if (!Array.isArray(value)) {
		errors.push(`${where}.${key} must be an array of strings, ignored`);
		return undefined;
	}
	const out: string[] = [];
	for (const item of value) {
		if (typeof item !== "string" || !item.trim()) {
			errors.push(`${where}.${key} entries must be non-empty strings, one ignored`);
			continue;
		}
		out.push(item.trim());
	}
	if (value.length > 0 && out.length === 0) return undefined;
	return out;
}

/** Parse the optional `shortText` object without filling in keys the file did not write. */
function parseShortText(raw: unknown, where: string, errors: string[]): Partial<SupervisorShortTextConfig> | undefined {
	if (!isRecord(raw)) {
		errors.push(`${where} must be an object, ignored`);
		return undefined;
	}
	const short: Partial<SupervisorShortTextConfig> = {};
	for (const key of ["maxChars", "maxWords", "minThinkingChars"] as const) {
		const value = readNumber(raw, key, `${where}.${key}`, 0, errors);
		if (value !== undefined) short[key] = value;
	}
	for (const key of ["requireThinking", "requireNarration"] as const) {
		const value = readBoolean(raw, key, `${where}.${key}`, errors);
		if (value !== undefined) short[key] = value;
	}
	for (const key of ["finalPatterns", "narrationPatterns"] as const) {
		if (raw[key] === undefined) continue;
		const value = parsePatternList(raw[key], key, where, errors);
		if (value !== undefined) short[key] = value;
	}
	return short;
}

/**
 * Parse one `gate.supervisor` block. Wrong keys are reported and ignored; a written empty list is meaningful,
 * so `rules: []`, `allowPatterns: []`, or `stopReasons: []` is not confused with an omitted key.
 */
export function parseSupervisorConfig(raw: unknown, where: string, errors: string[]): PartialSupervisorConfig {
	const supervisor: PartialSupervisorConfig = {};
	if (!isRecord(raw)) {
		errors.push(`${where} must be an object, ignored`);
		return supervisor;
	}
	const doc = raw as Record<string, unknown>;
	const enabled = readBoolean(doc, "enabled", `${where}.enabled`, errors);
	if (enabled !== undefined) supervisor.enabled = enabled;
	if (doc.action !== undefined) {
		// `continue` is a readable alias for the same action as `gate.guard`’s `remind`.
		if (doc.action === "continue") supervisor.action = "remind";
		else if (isGuardAction(doc.action)) supervisor.action = doc.action;
		else errors.push(`${where}.action must be "off"|"notify"|"remind" (or "continue"), ignored`);
	}
	const maxContinuations = readNumber(doc, "maxContinuations", `${where}.maxContinuations`, 0, errors);
	if (maxContinuations !== undefined) supervisor.maxContinuations = maxContinuations;
	// Accept the guard-style budget name as an alias without making it the documented spelling.
	if (supervisor.maxContinuations === undefined && doc.maxReminders !== undefined) {
		const alias = readNumber(doc, "maxReminders", `${where}.maxReminders`, 0, errors);
		if (alias !== undefined) supervisor.maxContinuations = alias;
	}
	const promptKey = doc.prompt !== undefined ? "prompt" : doc.continuePrompt !== undefined ? "continuePrompt" : undefined;
	if (promptKey !== undefined) {
		const prompt = trimmed(doc[promptKey]);
		if (prompt === undefined) errors.push(`${where}.${promptKey} must be a non-empty string, ignored`);
		else supervisor.prompt = prompt;
	}
	const scanTailChars = readNumber(doc, "scanTailChars", `${where}.scanTailChars`, 256, errors);
	if (scanTailChars !== undefined) {
		if (scanTailChars > REGEX_PROBE_LIMIT) {
			errors.push(`${where}.scanTailChars is capped at ${REGEX_PROBE_LIMIT}, using that`);
			supervisor.scanTailChars = REGEX_PROBE_LIMIT;
		} else supervisor.scanTailChars = scanTailChars;
	}
	for (const key of ["checkThinkingOnly", "checkShortText"] as const) {
		const value = readBoolean(doc, key, `${where}.${key}`, errors);
		if (value !== undefined) supervisor[key] = value;
	}
	if (doc.shortText !== undefined) {
		const short = parseShortText(doc.shortText, `${where}.shortText`, errors);
		if (short !== undefined) supervisor.shortText = short;
	}
	if (doc.disableRules !== undefined) {
		const value = parseStringList(doc.disableRules, "disableRules", where, errors);
		if (value !== undefined) supervisor.disableRules = value;
	}
	if (doc.rules !== undefined) {
		if (!Array.isArray(doc.rules)) errors.push(`${where}.rules must be an array, ignored`);
		else {
			const rules: SupervisorRuleConfig[] = [];
			doc.rules.forEach((item, i) => {
				const at = `${where}.rules[${i}]`;
				if (!isRecord(item) || typeof item.pattern !== "string" || !item.pattern.trim()) {
					errors.push(`${at} must be {id, pattern, label?, advice?} with a non-empty pattern; built-in detectors use checkThinkingOnly, checkShortText, or disableRules, ignored`);
					return;
				}
				for (const key of ["id", "label", "advice"] as const) {
					const value = item[key];
					if (value !== undefined && typeof value !== "string") errors.push(`${at}.${key} must be a string, ignored`);
				}
				if (checkedPattern(item.pattern, `${at}.pattern`, errors) === undefined) return;
				const id = trimmed(item.id) ?? `rule-${i + 1}`;
				if ((SUPERVISOR_BUILTIN_RULE_IDS as readonly string[]).includes(id)) {
					errors.push(`${at}.id "${id}" is a built-in supervisor detector; use disableRules or its check flag instead`);
					return;
				}
				rules.push({
					id,
					pattern: item.pattern,
					...(trimmed(item.label) !== undefined ? { label: trimmed(item.label) } : {}),
					...(trimmed(item.advice) !== undefined ? { advice: trimmed(item.advice) } : {}),
				});
			});
			supervisor.rules = rules;
		}
	}
	if (doc.allowPatterns !== undefined) {
		const value = parsePatternList(doc.allowPatterns, "allowPatterns", where, errors);
		if (value !== undefined) supervisor.allowPatterns = value;
	}
	if (doc.stopReasons !== undefined) {
		const value = parseStringList(doc.stopReasons, "stopReasons", where, errors);
		if (value !== undefined) supervisor.stopReasons = value;
	}
	return supervisor;
}

/**
 * Fold global and project blocks into one effective config. Scalars are last-file-wins. Detector and veto lists
 * are additions, while `stopReasons` is a selection and therefore replaces the earlier selection. Pattern lists
 * inside `shortText` replace their inherited list so a project can remove a false-positive veto.
 */
export function mergeSupervisorConfigs(files: readonly (PartialSupervisorConfig | undefined)[]): SupervisorConfig {
	const merged: SupervisorConfig = {
		...DEFAULT_SUPERVISOR_CONFIG,
		shortText: { ...DEFAULT_SUPERVISOR_CONFIG.shortText },
		disableRules: [],
		rules: [],
		allowPatterns: [],
		stopReasons: [...DEFAULT_SUPERVISOR_CONFIG.stopReasons],
	};
	for (const supervisor of files) {
		if (!supervisor) continue;
		for (const key of ["enabled", "action", "maxContinuations", "prompt", "scanTailChars", "checkThinkingOnly", "checkShortText"] as const) {
			const value = supervisor[key];
			if (value !== undefined) Object.assign(merged, { [key]: value });
		}
		if (supervisor.shortText) merged.shortText = { ...merged.shortText, ...supervisor.shortText };
		if (supervisor.stopReasons !== undefined) merged.stopReasons = [...supervisor.stopReasons];
		merged.disableRules.push(...(supervisor.disableRules ?? []));
		merged.rules.push(...(supervisor.rules ?? []).map((rule) => ({ ...rule })));
		merged.allowPatterns.push(...(supervisor.allowPatterns ?? []));
	}
	return merged;
}
