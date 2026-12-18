/**
 * One pass over a shell segment that separates *command words* from *data* (plan step 3, the second seam after
 * `shell-segmentation.ts`).
 *
 * `tokenizeSegment` answers "what are the words of this string", which is the right question for matching a
 * command against a pattern and the wrong question for "which files does this call touch". A heredoc body, a
 * `#` comment and a quoted string are all *text the command carries*; only argv and a redirect target are
 * locations the shell will open. The gate learned this the hard way: a report written with
 * `cat > notes.md <<'EOF' … EOF` whose prose said "4,800 rps / 200 ms" produced a path fact of `/`, and a deny
 * rule about the root of the filesystem stopped the call that was naming a file in `/tmp`.
 *
 * What this module guarantees:
 *  - a heredoc body, and the delimiter word that opens it, are never words; the body comes back as `data`;
 *  - `<<` is never an input redirect (the old regex read `<<'EOF'` as "read the file called EOF");
 *  - a redirect target is a word on the SAME line as its operator, so a `>` in a string, in a comment, or in an
 *    arrow two lines above a block comment cannot reach across the newline;
 *  - `2>&1`, `>&2`, `<&0` are descriptor dups and name no file;
 *  - `<(cmd)` is parsed as the command it is (its words are facts), and the text of a `$(cmd)` is never read as
 *    words of the word that contains it;
 *  - every word keeps `quoted`, and whether it was quoted with `'`, because a slash the author quoted is text
 *    and a slash they did not quote is a separator the shell will honour.
 *
 * It is a scanner, not a shell: it does not expand variables and does not parse `for`/`if` grammar, and it
 * leaves expansions inside the word that carries them (`$HOME/x` stays `$HOME/x`, which `path-spellings.ts`
 * expands). Where it must agree with `segmentCommands` — the shape of a heredoc terminator — it agrees on
 * purpose: if the two passes disagreed about where a body ends, the disagreement itself would become a fact.
 */

/** Why the shell saw a word: a command argument, or the target of a redirect. */
export type WordRole = "arg" | "output" | "input";

export interface ShellWord {
	/** The word as the program would receive it: quotes and escapes removed, expansions intact. */
	text: string;
	/** True when every character came from inside quotes, so the author was carrying text, not a location. */
	quoted: boolean;
	/**
	 * True when the word is quoted and every quoted run used `'`, the shell's own "do not interpret" marker:
	 * inside `'…'` a `$HOME` expands to nothing, a `*` matches no file, and a `~` is one character.
	 */
	singleQuoted: boolean;
	role: WordRole;
}

export interface ShellSyntax {
	/** argv words and redirect targets, in the order they were written. */
	words: ShellWord[];
	/** The body of each heredoc, in order — a program when the head is an interpreter, text when it is `cat`. */
	bodies: string[];
	/**
	 * Every heredoc the segment opened, in the order bash reads their bodies. `segmentCommands` walks past all of
	 * them: consuming one per `<<` would leave the second body's prose to be read as commands.
	 */
	heredocs: Array<{ delim: string; stripTabs: boolean }>;
	/**
	 * Regions that name no location of this command: heredoc bodies, comments, the text of a `$( … )`.
	 * Kept so a test can see what the scanner decided to ignore, and a dialog could show it.
	 */
	data: string[];
}

/** Characters that end a word wherever they appear unquoted. */
const WORD_END = new Set([" ", "\t", "\n", "\r", ";", "&", "|", "(", ")", "<", ">"]);

/** Longest first: `&>>` before `&>`, `<<<` before `<<`, `<&` before `<`. */
const REDIRECT_OPS = ["&>>", "&>", "<<<", "<<-", "<<", "<&", ">&", ">>", ">", "<"] as const;

/**
 * Split a segment into the words the shell will pass on, plus the data it will not.
 *
 * `segmentCommands` already removed the operators that separate commands, so this sees one simple command,
 * which may still hold a `(...)` group and any number of heredocs.
 */
export function parseShellWords(segment: string): ShellSyntax {
	const words: ShellWord[] = [];
	const bodies: string[] = [];
	const heredocs: Array<{ delim: string; stripTabs: boolean }> = [];
	const data: string[] = [];
	const pending: Heredoc[] = [];
	let i = 0;
	let atWordStart = true;

	while (i < segment.length) {
		const c = segment[i]!;

		if (c === "\n" || c === "\r") {
			let next = i + 1;
			if (pending.length > 0) next = consumeHeredocs(segment, next, pending, data, bodies, "lines");
			i = next;
			atWordStart = true;
			continue;
		}
		if (/\s/.test(c)) {
			i++;
			atWordStart = true;
			continue;
		}
		// A body is pending on a line that will never end (call text flattened onto one line): read the bodies
		// as words, so a normalised command cannot smuggle its heredoc back into argv.
		if (pending.length > 0 && !segment.includes("\n", i)) {
			i = consumeHeredocs(segment, i, pending, data, bodies, "words");
			continue;
		}
		// A comment runs to the end of its line and says nothing about any file.
		if (c === "#" && atWordStart) {
			const newline = segment.indexOf("\n", i);
			const end = newline < 0 ? segment.length : newline;
			data.push(segment.slice(i, end));
			i = end;
			continue;
		}
		// A group bracket the splitter left inside the segment is punctuation, not a word.
		if (c === "(" || c === ")") {
			i++;
			atWordStart = true;
			continue;
		}

		const redirect = readRedirect(segment, i);
		if (!redirect) {
			const word = readWord(segment, i);
			if (word.text) words.push(word.word);
			pushNested(word.nested, words, data);
			// A word the scanner cannot consume (an operator it does not know) must not spin the loop, but a word
			// it DID consume must not lose its next character either — that character is usually a space.
			i = word.end === i ? i + 1 : word.end;
			atWordStart = false;
			continue;
		}

		// `> file` and `<< EOF` put what comes next on the same line, after any amount of inline space — but
		// never after a newline, which is why this skips spaces and tabs only.
		i = skipInlineSpace(segment, redirect.afterOperator);
		if (redirect.kind === "dup") {
			// `2>&1`: skip the descriptor number so it cannot be read as a word.
			while (i < segment.length && /[\s\d]/.test(segment[i]!)) i++;
			atWordStart = false;
			continue;
		}
		if (redirect.kind === "herestring") {
			// `wc -l <<< one` feeds the word itself to stdin: the shell opens no file, so it is data.
			const value = readWord(segment, i);
			if (value.text) data.push(value.text);
			i = value.end === i ? i + 1 : value.end;
			atWordStart = false;
			continue;
		}
		if (redirect.kind === "substitution") {
			// `<(cmd)` / `>(cmd)`: a pipe with a name, holding a command that really runs — `diff <(sort a) >(tee b)`
			// reads `a` and writes `b`. Its words are facts of their own.
			const inner = skipBalanced(segment, redirect.afterOperator);
			for (const word of parseShellWords(segment.slice(inner.open, inner.close)).words) words.push(word);
			i = inner.after;
			atWordStart = false;
			continue;
		}
		if (redirect.kind === "heredoc") {
			const delim = readWord(segment, i);
			if (delim.text) heredocs.push({ delim: delim.text, stripTabs: redirect.stripTabs });
			pending.push({
				delim: delim.text,
				stripTabs: redirect.stripTabs,
				// A delimiter that came from `$( … )` cannot be matched, so the body is unknowable: all data.
				unknown: delim.text.length === 0 || delim.text.includes("$(") || delim.text.includes("`"),
			});
			for (const nested of delim.nested) data.push(nested);   // a delimiter is not a command
			i = delim.end;
			atWordStart = false;
			continue;
		}

		const target = readWord(segment, i);
		if (target.text) words.push({ ...target.word, role: redirect.role });
		pushNested(target.nested, words, data);
		// `> file` has a target; `>` at the end of a line has none, and the newline is the next thing to read.
		i = target.end === i && !target.text ? i + 1 : target.end;
		atWordStart = false;
	}

	// A heredoc whose body never terminated (a truncated call): whatever is left is data either way.
	if (pending.length > 0) data.push(segment.slice(i));
	return { words, bodies, heredocs, data };
}

interface Heredoc {
	delim: string;
	stripTabs: boolean;
	/** True when the delimiter came from a substitution, so its terminator cannot be known here. */
	unknown: boolean;
}

/**
 * The text of a `$( … )` that sat inside a word. A substitution is a command the shell runs, so its own words
 * are facts — `cat "$(cat ~/.ssh/id_rsa)"` reads the key — even though its text is not an argument of the word
 * that carried it. Same rule `<( … )` gets by parsing.
 */
function pushNested(nested: string[], words: ShellWord[], data: string[]): void {
	for (const text of nested) {
		if (!text) continue;
		data.push(text);
		for (const word of parseShellWords(text).words) words.push(word);
	}
}

interface ReadWord {
	/** The word as the program would receive it. */
	text: string;
	/** The word, with its quoting flags, ready to be pushed as some role. */
	word: ShellWord;
	/** The text of any `$( … )` / backtick inside it — a command, but never this command's argv. */
	nested: string[];
	end: number;
}

/** One word: quotes removed, escapes unwrapped, expansions kept verbatim. */
function readWord(src: string, start: number): ReadWord {
	let buf = "";
	const nested: string[] = [];
	let quotedChars = 0;
	let sawQuote = false;
	let sawDouble = false;
	let i = start;
	while (i < src.length) {
		const c = src[i]!;
		if (c === "'" || c === '"') {
			sawQuote = true;
			if (c === '"') sawDouble = true;
			const run = readQuoted(src, i, c, nested);
			buf += run.text;
			quotedChars += run.text.length;
			i = run.end;
			continue;
		}
		if (c === "\\") {
			buf += src[i + 1] ?? "";
			i += 2;
			continue;
		}
		const expansion = readExpansion(src, i);
		if (expansion) {
			buf += src.slice(i, expansion.end);
			if (expansion.command) nested.push(src.slice(expansion.inner.open, expansion.inner.close));
			i = expansion.end;
			continue;
		}
		if (WORD_END.has(c)) break;
		buf += c;
		i++;
	}
	const quoted = sawQuote && quotedChars === buf.length && buf.length > 0;
	const role: WordRole = "arg";
	return {
		text: buf,
		word: { text: buf, quoted, singleQuoted: quoted && !sawDouble, role },
		nested,
		end: i,
	};
}

/** The inside of a quoted run that starts at `open`, with the shell's own escape rules for `"`. */
function readQuoted(src: string, open: number, quote: "'" | '"', nested?: string[]): { text: string; end: number } {
	let text = "";
	let i = open + 1;
	while (i < src.length) {
		const c = src[i]!;
		if (c === "\\") {
			const next = src[i + 1] ?? "";
			// Inside `"`, a backslash escapes `$`, `` ` ``, `"`, `\` and nothing else; inside `'`, it escapes nothing.
			if (quote === "'" || !/[`$"'\\]/.test(next)) {
				text += c;
				i++;
				continue;
			}
			text += next;
			i += 2;
			continue;
		}
		// A double quote is the one quoting that still expands, so a substitution inside it still runs.
		if (quote === '"') {
			const expansion = readExpansion(src, i);
			if (expansion) {
				const raw = src.slice(i, expansion.end);
				text += raw;
				if (expansion.command && nested) nested.push(src.slice(expansion.inner.open, expansion.inner.close));
				i = expansion.end;
				continue;
			}
		}
		if (c === quote) return { text, end: i + 1 };
		text += c;
		i++;
	}
	return { text, end: src.length };
}

interface ReadExpansion {
	end: number;
	/** The span of the command itself, for `$( … )` and backticks; braces have none. */
	inner: { open: number; close: number };
	command: boolean;
}

/** `$(` … `)`, `${` … `}`, `` ` `` … `` ` `` — the shell's own text, returned verbatim. */
function readExpansion(src: string, i: number): ReadExpansion | undefined {
	if (src.startsWith("$(", i)) {
		const span = skipBalanced(src, i + 1);
		return { end: span.after, inner: { open: span.open, close: span.close }, command: true };
	}
	if (src.startsWith("${", i)) {
		const close = src.indexOf("}", i + 2);
		const end = close < 0 ? src.length : close + 1;
		return { end, inner: { open: i, close: end }, command: false };
	}
	if (src[i] === "`") {
		const close = src.indexOf("`", i + 1);
		const end = close < 0 ? src.length : close + 1;
		return { end, inner: { open: i + 1, close: close < 0 ? src.length : close }, command: true };
	}
	return undefined;
}

interface Span {
	/** Index just after the `(`. */
	open: number;
	/** Index just before the matching `)`. */
	close: number;
	/** Index just after the matching `)`. */
	after: number;
}

/** The span of the text inside the `(` at `open`, and where the group ends. */
function skipBalanced(src: string, open: number): Span {
	let depth = 0;
	for (let i = open; i < src.length; i++) {
		const c = src[i];
		if (c === "'" || c === '"') {
			i = readQuoted(src, i, c).end - 1;
			continue;
		}
		if (c === "(") depth++;
		else if (c === ")") {
			depth--;
			if (depth <= 0) return { open: open + 1, close: i, after: i + 1 };
		}
	}
	return { open: open + 1, close: src.length, after: src.length };
}

/** Index of the first character that is not a space or a tab, from `start`. */
function skipInlineSpace(src: string, start: number): number {
	let i = start;
	while (i < src.length && (src[i] === " " || src[i] === "\t")) i++;
	return i;
}

type RedirectKind = "heredoc" | "herestring" | "input" | "output" | "dup" | "substitution";

interface ReadRedirect {
	kind: RedirectKind;
	role: WordRole;
	/** Index just after the operator, where the target (if any) begins. */
	afterOperator: number;
	stripTabs: boolean;
}

/** A redirect operator at the start of a word, or `undefined` when the word there is a plain word. */
function readRedirect(src: string, start: number): ReadRedirect | undefined {
	let i = start;
	while (i < src.length && /\d/.test(src[i]!)) i++;
	// `123` is a word; `2>` is an fd and an operator.
	if (i > start && (i >= src.length || !"<>&".includes(src[i]!))) return undefined;
	const make = (kind: RedirectKind, afterOperator: number, stripTabs = false): ReadRedirect => ({
		kind,
		role: kind === "input" || kind === "heredoc" ? "input" : "output",
		afterOperator,
		stripTabs,
	});

	for (const op of REDIRECT_OPS) {
		if (!src.startsWith(op, i)) continue;
		const after = i + op.length;
		if (op === "<<" || op === "<<-") return make("heredoc", after, op === "<<-");
		if (op === "<<<") return make("herestring", after);
		if (src.startsWith("(", after)) return make("substitution", after);
		if (op === "<&" || op === ">&") {
			// `2>&1` names a descriptor, not a file; `>&file` names a file.
			return /\d/.test(src.slice(after).replace(/^\s+/, "")[0] ?? "x") ? make("dup", after) : make("output", after);
		}
		return make(op === "<" ? "input" : "output", after);
	}
	return undefined;
}

/**
 * Consume every pending heredoc body and return the index after the last terminator.
 *
 * `lines` is the shell's own rule: a body runs from the line after the command line to the first line that is
 * nothing but the delimiter. `words` is the same body in call text already flattened onto one line (a
 * normalised segment, or a truncated call), where the only thing left to look for is a word that is the
 * delimiter. Either way the body is data: the gate has no business reading a report's prose as argv.
 *
 * Bash reads bodies in order, one per `<<`, so `cat <<A <<B` takes two consecutive regions.
 */
function consumeHeredocs(src: string, from: number, pending: Heredoc[], data: string[], bodies: string[], mode: "lines" | "words"): number {
	let cursor = from;
	for (const heredoc of pending.splice(0, pending.length)) {
		if (heredoc.unknown) {
			// The delimiter came from a substitution, so its terminator is unknowable: the remainder is data.
			data.push(src.slice(cursor));
			bodies.push(src.slice(cursor));
			return src.length;
		}
		const end = mode === "lines" ? findLineTerminator(src, cursor, heredoc) : findWordTerminator(src, cursor, heredoc.delim);
		const body = trimTrailingNewlines(src.slice(cursor, end.bodyEnd));
		// Every body counts, even an empty one: `sh <<EOF` with a blank program still ran a program.
		bodies.push(body);
		if (body) data.push(body);
		cursor = end.after;
	}
	return cursor;
}

interface BodyEnd {
	/** Index where the body text stops (the start of the terminator line, or of the terminator word). */
	bodyEnd: number;
	/** Index after the terminator. */
	after: number;
}

/** Where a `lines`-mode body ends: the first line that is nothing but the delimiter, or the end of input. */
function findLineTerminator(src: string, from: number, heredoc: Heredoc): BodyEnd {
	let cursor = from;
	while (cursor < src.length) {
		const newline = src.indexOf("\n", cursor);
		const line = src.slice(cursor, newline < 0 ? src.length : newline);
		if (heredocTerminator(heredoc).test(line)) return { bodyEnd: cursor, after: newline < 0 ? src.length : newline + 1 };
		if (newline < 0) return { bodyEnd: src.length, after: src.length };
		cursor = newline + 1;
	}
	return { bodyEnd: src.length, after: src.length };
}

/** Where a `words`-mode body ends: the run of words up to the one that is the delimiter. */
function findWordTerminator(src: string, from: number, delim: string): BodyEnd {
	let i = from;
	while (i < src.length) {
		const word = readWord(src, i);
		if (word.text === delim) return { bodyEnd: i, after: word.end };
		// Whitespace, or an operator the scanner does not consume: step one character and keep looking.
		i = word.end === i ? i + 1 : word.end;
	}
	return { bodyEnd: src.length, after: src.length };
}

/**
 * True when the segment fed a heredoc body to its command — the question `isWrappedSegment` asks of an
 * interpreter, whose body is then a program rather than text.
 */
export function hasHeredocBody(segment: string): boolean {
	return parseShellWords(segment).bodies.length > 0;
}

/**
 * The line that ends a heredoc body — one rule, shared with `segmentCommands` so the two passes cannot disagree
 * about where a body stops, which is the only way a disagreement could become a fact.
 *
 * Bash is exact, and its exactness is what makes the FP go away: `<<` needs the delimiter alone on the line, so
 * a body about heredocs (`echo \`cat <<EOF … EOF\``) that quotes one on an indented line keeps the real body
 * intact, and `<<-` strips leading TABS only — a space-indented delimiter is still text.
 */
export function heredocTerminator(heredoc: { delim: string; stripTabs: boolean }): RegExp {
	const lead = heredoc.stripTabs ? "\t*" : "";
	// A trailing `\r` is tolerated: a call written with CRLF endings must not swallow its own tail into a body.
	return new RegExp(`^${lead}${escapeForRegex(heredoc.delim)}\r?$`);
}

function trimTrailingNewlines(value: string): string {
	return value.replace(/\s+$/, "");
}

function escapeForRegex(value: string): string {
	return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
