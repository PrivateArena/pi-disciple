/**
 * Quote-aware bash segmentation: the split into the commands a call runs
 * (plan step 3, split out of `match.ts`).
 *
 * Where a heredoc ends is decided by `heredocTerminator`, imported from `shell-syntax.ts` so that the two
 * passes cannot disagree about it: if they did, the disagreement would itself become a path fact.
 */

import { heredocTerminator } from "./shell-syntax.ts";

// ---------------------------------------------------------------------------
// bash segmentation
// ---------------------------------------------------------------------------
/** Quote-aware split of a command line into every command it can run. */
export function segmentCommands(command: string): string[] {
	const src = command.replace(/\\\r?\n/g, " ");
	const segments: string[] = [];
	let buf = "";
	let quote: '"' | "'" | null = null;
	let parenDepth = 0;

	const flush = () => {
		const seg = buf.trim();
		if (seg) segments.push(seg);
		buf = "";
	};

	for (let i = 0; i < src.length; i++) {
		const c = src[i]!;

		if (quote) {
			buf += c;
			if (c === quote && src[i - 1] !== "\\") quote = null;
			continue;
		}
		if (c === "'" || c === '"') {
			quote = c;
			buf += c;
			continue;
		}
		if (c === "\\") {
			buf += c;
			if (i + 1 < src.length) buf += src[++i];
			continue;
		}

		// Heredoc body: copied verbatim, never split.
		if (c === "<" && src[i + 1] === "<" && src[i + 2] !== "(") {
			const next = consumeHeredoc(src, i);
			buf += src.slice(i, next);
			i = next - 1;
			continue;
		}
		// Process substitution `<(` / `>(`: copied verbatim, never split.
		if ((c === "<" || c === ">") && src[i + 1] === "(") {
			const next = consumeBalanced(src, i + 1);
			buf += src.slice(i, next);
			i = next - 1;
			continue;
		}

		if (c === "(") {
			parenDepth++;
			buf += c;
			continue;
		}
		if (c === ")") {
			parenDepth = Math.max(0, parenDepth - 1);
			buf += c;
			continue;
		}
		if (parenDepth > 0) {
			buf += c;
			continue;
		}

		const two = src.slice(i, i + 2);
		if (two === "&&" || two === "||") {
			flush();
			i++;
			continue;
		}
		// File-descriptor redirects (`2>&1`, `<&`, `&>`) are not command separators.
		if (c === "&" && (src[i - 1] === ">" || src[i - 1] === "<" || src[i + 1] === ">" || src[i + 1] === "&")) {
			buf += c;
			continue;
		}
		if (c === ";" || c === "\n" || c === "|" || c === "&") {
			flush();
			continue;
		}
		buf += c;
	}
	flush();
	return segments;
}

/**
 * Index of the newline that ends the last heredoc body a command line opens.
 *
 * Bash reads one body per `<<` on the line, in order, starting on the line after it. Stopping at the first
 * introducer left the SECOND body's lines to be split as commands of their own, which is how a line of prose
 * became argv again — so this walks every body the line opened, and returns the newline that ends the last one
 * rather than the index past it: the caller copies the heredoc into the current command and must still SEE that
 * newline as the separator it is. Swallowing it glued whatever came after the body onto the heredoc's own
 * command, so `cat > f <<EOF … EOF` and the next call were one segment, judged against a command no shell ran.
 */
function consumeHeredoc(src: string, start: number): number {
	const lineEnd = src.indexOf("\n", start);
	if (lineEnd < 0) return src.length;
	const openers = heredocOpeners(src, start, lineEnd);
	if (openers.length === 0) return start + 2;
	let cursor = lineEnd + 1;
	let last = lineEnd;
	for (const opener of openers) {
		const terminator = heredocTerminator(opener);
		let closed = false;
		while (cursor < src.length) {
			const next = src.indexOf("\n", cursor);
			const line = src.slice(cursor, next < 0 ? src.length : next);
			if (terminator.test(line)) {
				last = next < 0 ? src.length : next;
				cursor = next < 0 ? src.length : next + 1;
				closed = true;
				break;
			}
			if (next < 0) return src.length;
			cursor = next + 1;
		}
		// A body that never ended: bash reads the rest of the call as that body, and so does the gate.
		if (!closed) return src.length;
	}
	return last;
}

/** Every `<<DELIM` on one command line, in the order their bodies follow. */
function heredocOpeners(src: string, from: number, lineEnd: number): Array<{ delim: string; stripTabs: boolean }> {
	const out: Array<{ delim: string; stripTabs: boolean }> = [];
	let i = from;
	let quote: "'" | '"' | null = null;
	while (i < lineEnd) {
		const c = src[i]!;
		if (quote) {
			if (c === quote && src[i - 1] !== "\\") quote = null;
			i++;
			continue;
		}
		if (c === "'" || c === '"') {
			quote = c;
			i++;
			continue;
		}
		if (c === "<" && src[i + 1] === "<" && src[i + 2] !== "(" && src[i + 2] !== "<") {
			let j = i + 2;
			let stripTabs = false;
			if (src[j] === "-") {
				stripTabs = true;
				j++;
			}
			while (src[j] === " " || src[j] === "\t") j++;
			let delim = "";
			const q = src[j];
			if (q === "'" || q === '"' || q === "`") {
				j++;
				while (j < src.length && src[j] !== q) delim += src[j++];
				j++;
			} else {
				while (j < lineEnd && /[^\s|&;<>()]/.test(src[j]!)) delim += src[j++];
			}
			if (delim) out.push({ delim, stripTabs });
			i = j;
			continue;
		}
		i++;
	}
	return out;
}

/** `start` points at "("; returns the index after the matching ")". */
function consumeBalanced(src: string, start: number): number {
	let depth = 0;
	for (let i = start; i < src.length; i++) {
		if (src[i] === "(") depth++;
		else if (src[i] === ")") {
			depth--;
			if (depth === 0) return i + 1;
		}
	}
	return src.length;
}

/** `FOO=1 BAR=x cmd …` → the command part plus the stripped assignment names. */
export function peelEnvPrefix(seg: string): { command: string; stripped: string[] } {
	const tokens = tokenize(seg);
	const stripped: string[] = [];
	let i = 0;
	while (i < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[i]!)) {
		stripped.push(tokens[i]!.split("=")[0]!);
		i++;
	}
	return { command: tokens.slice(i).join(" "), stripped };
}

/** Quote-aware whitespace split. Expansion syntax is preserved, not evaluated. */
export function tokenize(seg: string): string[] {
	return tokenizeSegment(seg).map((token) => token.text);
}

/** One command word and whether every character of it was quoted. */
export interface ShellToken {
	text: string;
	quoted: boolean;
}

/**
 * `tokenize` with the quoting kept: `tr '/' '\\n'` has a `/` that the human quoted because it MEANS a
 * slash, while `find /` has one that names the root directory. The gate cannot tell them apart after the
 * quotes are gone, and a rule about a location should not fire on a delimiter.
 */
export function tokenizeSegment(seg: string): ShellToken[] {
	const out: ShellToken[] = [];
	let buf = "";
	let quotedChars = 0;
	let quote: '"' | "'" | null = null;
	const push = () => {
		if (buf) out.push({ text: buf, quoted: quotedChars === buf.length });
		buf = "";
		quotedChars = 0;
	};
	for (let i = 0; i < seg.length; i++) {
		const c = seg[i]!;
		if (quote) {
			if (c === quote && seg[i - 1] !== "\\") quote = null;
			else {
				buf += c;
				quotedChars++;
			}
			continue;
		}
		if (c === "'" || c === '"') {
			quote = c;
			continue;
		}
		if (c === "\\") {
			buf += seg[++i] ?? "";
			continue;
		}
		if (/\s/.test(c)) {
			push();
			continue;
		}
		buf += c;
	}
	push();
	return out;
}

/** Command substitution, backticks and process substitution are not parsed: they always escalate. */
export function hasUnparsedExpansion(seg: string): boolean {
	let quote: "'" | null = null;
	for (let i = 0; i < seg.length; i++) {
		const c = seg[i]!;
		if (c === "'") quote = quote ? null : "'";
		if (quote) continue;
		if (seg.startsWith("$(", i) || seg.startsWith("`", i) || seg.startsWith("<(", i) || seg.startsWith(">(", i)) return true;
	}
	return false;
}
