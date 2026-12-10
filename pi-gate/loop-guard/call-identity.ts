/**
 * The identity of one call, for the loop guard.
 *
 * Two calls are "the same call" when the model asked the same tool the same question: the same tool name and
 * a canonicalised argument tree (keys sorted, so `{b,a}` and `{a,b}` are one question). The one thing that is
 * *not* compared is JSON formatting of whitespace inside a shell command's quotes — `"a  b"` and `"a b"` are
 * different grep patterns and must stay different questions, which is why the whitespace normalisation below
 * stops at a quote and does not cross it.
 */

import { isShellTool } from "../inspect.ts";

const KEY_SEPARATOR = "\u0000";

/** The guard's key for one call. */
export function callKey(toolName: string, input: Record<string, unknown> | undefined): string {
	const name = toolName.toLowerCase();
	const shell = isShellTool(name);
	const canonical = canonicalise(input ?? {}, shell);
	return `${name}${KEY_SEPARATOR}${JSON.stringify(canonical) ?? "{}"}`;
}

/** Sort keys, so an argument the model spelled in another order is still the same question. */
function canonicalise(value: unknown, shell: boolean): unknown {
	if (Array.isArray(value)) return value.map((item) => canonicalise(item, shell));
	if (value instanceof Set) return [...value].map((item) => canonicalise(item, shell));
	if (value === null || typeof value !== "object") return value;
	const out: Record<string, unknown> = {};
	for (const [key, item] of Object.entries(value as Record<string, unknown>).sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
		// Only a shell command is re-flowed: it is the one argument whose layout the model picks freely.
		out[key] = key === "command" && shell && typeof item === "string" ? collapseSpacing(item) : canonicalise(item, shell);
	}
	return out;
}

/**
 * One space between tokens, a newline kept as a newline, `trim`med — outside quotes only.
 *
 * `grep -rn  foo  src` and `grep -rn foo src` are one question; `grep "a  b"` and `grep "a b"` are not. A run
 * of whitespace that contains a newline collapses to a newline rather than to a space, because folding the
 * two together once merged two different heredoc bodies onto one key — a false block, the one mistake this
 * function is not allowed to make. A layout difference across a newline therefore costs a missed block, which
 * is the cheap direction: the call runs, and the context pays once.
 */
export function collapseSpacing(command: string): string {
	let out = "";
	let quote: '"' | "'" | null = null;
	let previous = "";
	let blanks = "";
	const flush = () => {
		if (blanks) out += blanks.includes("\n") || blanks.includes("\r") ? "\n" : " ";
		blanks = "";
	};
	for (const char of command) {
		if (quote) {
			out += char;
			if (char === quote && !(quote === '"' && previous === "\\")) quote = null;
			continue;
		}
		if (char === '"' || char === "'") {
			flush();
			out += char;
			quote = char;
			continue;
		}
		if (/\s/.test(char)) {
			blanks += char;
			continue;
		}
		flush();
		out += char;
		previous = char;
	}
	// A trailing `;` is not part of the question: `git status` and `git status;` are the same call, and the
	// model types both depending on whether it meant to chain something it then did not.
	return out.replace(/;+\s*$/, "").trim();
}
