import { beginRegexRound, compileRegexPattern, regexSource } from "../pattern/regex-dialect.ts";
import { wildcardMatch } from "../pattern/glob.ts";
import { displaySnippet } from "../render/text.ts";
import { redact } from "../log.ts";
import {
	DEFAULT_SUPERVISOR_FINAL_PATTERNS,
	DEFAULT_SUPERVISOR_NARRATION_PATTERNS,
	type SupervisorConfig,
} from "../config-contract/supervisor-section.ts";
import { type SupervisorMessageShape } from "./message.ts";
import { SUPERVISOR_EVIDENCE_CHARS } from "./limits.ts";

/** One detector fired on a finished assistant message. */
export interface SupervisorHit {
	rules: string[];
	label: string;
	advice?: string;
	evidence: string;
}

export interface SupervisorInput {
	shape: SupervisorMessageShape;
	config: SupervisorConfig;
	/** Rule ids disabled for this session through `/gatec supervisor`. */
	sessionDisabled?: ReadonlySet<string>;
}

function matches(pattern: string, text: string): string | undefined {
	const regex = compileRegexPattern(pattern);
	if (regex) return regexSource(regex, text) ? regex.exec(text)?.[0] ?? text.slice(-SUPERVISOR_EVIDENCE_CHARS) : undefined;
	return wildcardMatch(pattern, text) ? text.slice(-SUPERVISOR_EVIDENCE_CHARS) : undefined;
}

function anyMatch(patterns: readonly string[], text: string): boolean {
	return patterns.some((pattern) => matches(pattern, text) !== undefined);
}

function wordCount(text: string): number {
	const trimmed = text.trim();
	return trimmed ? trimmed.split(/\s+/).length : 0;
}

function evidence(text: string): string {
	return displaySnippet(redact(text), SUPERVISOR_EVIDENCE_CHARS);
}

function makeHit(rules: string[], label: string, advice: string | undefined, text: string): SupervisorHit {
	return { rules, label, ...(advice === undefined ? {} : { advice }), evidence: evidence(text) };
}

/**
 * Detect a turn that stopped before a final answer. The built-in rules are intentionally conservative:
 * a thinking-only message needs actual thinking text, and a short visible answer must look like narration
 * and must not already look like a final summary. Custom rules are explicit escape hatches for other shapes.
 */
export function detectSuddenStop(input: SupervisorInput): SupervisorHit | undefined {
	const { shape, config } = input;
	if (shape.hasToolCall) return undefined;
	const disabled = new Set([...config.disableRules, ...(input.sessionDisabled ?? [])]);
	const visible = shape.text.trim();
	const thinking = shape.thinking.trim();
	const scan = (visible || thinking).slice(-config.scanTailChars);
	beginRegexRound();

	// A human veto wins over every built-in and custom detector.
	if (anyMatch(config.allowPatterns, scan)) return undefined;

	const fired = new Map<string, { label: string; advice?: string; evidence: string }>();
	if (config.checkThinkingOnly && !disabled.has("thinking-only") && shape.hasThinking && thinking && !visible) {
		fired.set("thinking-only", {
			label: "thinking ended without a visible answer",
			evidence: thinking.slice(-config.scanTailChars),
		});
	}

	if (config.checkShortText && !disabled.has("short-text") && visible) {
		const short = config.shortText;
		const charLimited = short.maxChars > 0 && visible.length > short.maxChars;
		const wordLimited = short.maxWords > 0 && wordCount(visible) > short.maxWords;
		const hasLimit = short.maxChars > 0 || short.maxWords > 0;
		const tooShort = hasLimit && !charLimited && !wordLimited;
		const thinkingTooShort = short.minThinkingChars > 0 && shape.hasThinking && thinking.length < short.minThinkingChars;
		const finalAnswer = anyMatch(short.finalPatterns ?? DEFAULT_SUPERVISOR_FINAL_PATTERNS, visible);
		const narration = anyMatch(short.narrationPatterns ?? DEFAULT_SUPERVISOR_NARRATION_PATTERNS, visible);
		const narrationRequired = !short.requireNarration || narration;
		const thinkingRequired = short.requireThinking && !shape.hasThinking;
		if (tooShort && !thinkingTooShort && !finalAnswer && narrationRequired && !thinkingRequired) {
			fired.set("short-text", {
				label: "a short narration ended without a final summary",
				evidence: visible.slice(-config.scanTailChars),
			});
		}
	}

	for (const rule of config.rules) {
		if (disabled.has(rule.id)) continue;
		const found = matches(rule.pattern, scan);
		if (found !== undefined) {
			fired.set(rule.id, {
				label: rule.label ?? `a message matching supervisor rule "${rule.id}"`,
				...(rule.advice === undefined ? {} : { advice: rule.advice }),
				evidence: found,
			});
		}
	}

	const first = fired.entries().next();
	if (first.done) return undefined;
	const detail = first.value[1];
	return makeHit([...fired.keys()], detail.label, detail.advice, detail.evidence);
}

/** Rule ids currently enabled, for `/gatec status` and session diagnostics. */
export function activeSupervisorRuleIds(config: SupervisorConfig, sessionDisabled: ReadonlySet<string> = new Set()): string[] {
	const disabled = new Set([...config.disableRules, ...sessionDisabled]);
	const ids: string[] = [];
	if (config.checkThinkingOnly && !disabled.has("thinking-only")) ids.push("thinking-only");
	if (config.checkShortText && !disabled.has("short-text")) ids.push("short-text");
	ids.push(...config.rules.map((rule) => rule.id).filter((id) => !disabled.has(id)));
	return ids;
}
