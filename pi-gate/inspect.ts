/**
 * Turns a `tool_call` event into the facts the policy evaluates (plan step 4).
 *
 * A fact set has two parts: the *tool surface* (`bash` values are the individual command segments,
 * `read` values are the path spellings, an unknown tool's values are a compact rendering of its
 * arguments) and `paths`, every spelling of every path the call touches — including shell redirect
 * targets, which are the only way a bash call writes outside its own surface. The cross-cutting
 * `path` and `external_directory` surfaces are derived from `paths` by `policy.ts`.
 *
 * The third question a call can raise is *where it connects* (plan step B): the `network` surface holds
 * the host facts, produced by `network.ts` for shell segments and by a parameter-name scan for the
 * unknown/MCP tools that take a `url`. It rides in `surfaces` rather than in a new `Facts` field: a
 * surface is data, and adding a field per surface would make every new question a schema change.
 */

import { pathSpellings } from "./pattern/path-spellings.ts";
import { commandName, normaliseCommand } from "./pattern/shell-commands.ts";
import { parseShellWords, type ShellWord, type WordRole } from "./pattern/shell-syntax.ts";
import { peelEnvPrefix, segmentCommands } from "./pattern/shell-segmentation.ts";
import { displaySnippet } from "./render/text.ts";
import { pushUnique } from "./ordered-unique.ts";
import { isLoopbackHost, looksLikeUrl, networkTargets, parseNetworkTarget } from "./network.ts";

export interface Facts {
	toolName: string;
	callId: string;
	parentCallId?: string;
	cwd: string;
	/** The tool's own surface plus any extractor-specific extra surfaces. */
	surfaces: Array<[surface: string, values: string[]]>;
	/** Every spelling of every path the call touches. */
	paths: string[];
	preview: string;
}

export type Extractor = (
	input: Record<string, unknown>,
	cwd: string,
) => {
	surfaces: Array<[surface: string, values: string[]]>;
	paths: string[];
	/** Verbatim call text for the dialog; defaults to the fact values joined with `&&`. */
	preview?: string;
};

const SHELL_TOOLS: readonly string[] = ["bash", "powershell"];
const PATH_PARAM_NAMES = [
	"path",
	"paths",
	"file",
	"files",
	"file_path",
	"filePath",
	"dir",
	"directory",
	"cwd",
	"source",
	"destination",
];

/**
 * The parameter names an unknown/MCP tool uses for a remote target (plan step B2) — the mirror of
 * {@link PATH_PARAM_NAMES}. A tool that takes a `url` can leave the machine, and the gate may never
 * have heard of the tool, so the parameter name is all there is to go on.
 */
export const NETWORK_PARAM_NAMES = ["url", "uri", "endpoint", "href"];

/**
 * True for a token that names a file on this machine.
 *
 * A URL and an scp-style remote are **not** files (plan step D1): before this exclusion,
 * `https://aliyuncs.com/x` contained a `/` and so became a cwd-relative `path` fact — a location rule
 * the human could neither read nor satisfy, which also hid the fact that matters, the host. Everything
 * else here is unchanged: this is still a syntactic guess about an argv token, not a filesystem probe.
 */
export function looksLikePath(token: string): boolean {
	if (!token) return false;
	if (looksLikeUrl(token)) return false;
	// `user@host:/path` — a file on *another* machine, so not a path this filesystem has a rule about.
	if (/^[^/\\@]+(?::[^@/]*)?@[^/\\@]+:/.test(token)) return false;
	// Home named on its own is the whole of home, which is exactly what a location rule is about. A *quoted*
	// tilde is text the author searched for, and `isPathWord` turns that case down before it gets here.
	if (token === "~" || token === "$HOME" || token === "${HOME}") return true;
	if (/^([/\\]|~[/\\]|\.\.?[/\\]|\$HOME[/\\])/.test(token)) return true;
	if (token.includes("/")) return true;
	return /^\.{0,2}[A-Za-z0-9_.+-]*\.[A-Za-z][A-Za-z0-9]*$/.test(token);
}

/**
 * True when a segment sends output to a file. Input redirection is NOT here: `wc -l < f` reads `f` and makes
 * nothing, and counting it as a write would leave the loop guard blind to the most ordinary reads — while
 * {@link redirectTargets} must keep counting `<` too, because a file a call reads is still a file a rule may
 * care about. Two different questions, two different functions.
 *
 * Both read the parsed words rather than the raw text, so a `>` in a heredoc body, a comment or a quoted
 * string is text the command carries, not a write the command makes — which is the difference between
 * guarding a call and guessing at one.
 */
export function hasOutputRedirect(seg: string): boolean {
	return parsedTargets(seg).some((target) => target.role === "output");
}

/** The `>`/`>>`/`<`/`2>` targets of a segment, as written. */
export function redirectTargets(seg: string): string[] {
	return parsedTargets(seg).map((target) => target.text);
}

function parsedTargets(seg: string): Array<{ role: WordRole; text: string }> {
	const out: Array<{ role: WordRole; text: string }> = [];
	for (const word of parseShellWords(seg).words) {
		if (word.role === "arg") continue;
		const target = word.text.trim();
		// A URL after `>` is not a file: `cat x > https://evil.com/y` writes a file called `https:/evil.com/y`
		// on no system, and resolving it against the cwd produced a *path* fact that no rule could have meant.
		// The host is the fact, and `networkTargets` reports it (step D).
		if (!target || target === "/dev/null" || looksLikeUrl(target)) continue;
		out.push({ role: word.role, text: target });
	}
	return out;
}

function stringParam(input: Record<string, unknown>, name: string): string | undefined {
	const value = input[name];
	return typeof value === "string" && value.trim() ? value : undefined;
}

function scanPathParams(input: Record<string, unknown>, cwd: string): string[] {
	const out: string[] = [];
	for (const name of PATH_PARAM_NAMES) {
		const value = input[name];
		if (typeof value === "string") {
			for (const part of value.split(/\r?\n/)) out.push(...pathSpellings(part, cwd));
		} else if (Array.isArray(value)) {
			for (const item of value) if (typeof item === "string") out.push(...pathSpellings(item, cwd));
		}
	}
	return out;
}

/**
 * Heads whose arguments are text the shell prints or a state it sets, never a file it opens.
 *
 * `echo /etc/shadow` touches no file, and the prose a model pipes into a report is full of words that only
 * look like paths. A redirect off the same command is still a location, and still reported.
 */
export const NON_LOCATING_COMMANDS: readonly string[] = [
	"echo",
	"printf",
	"pwd",
	"true",
	"false",
	":",
	"basename",
	"dirname",
];

/** A spelling written from the root, from home, or relative to here. */
const ANCHORED = /^(?:\/|\.\/|\.\.\/|~\/|\$HOME\/|\$\{HOME\}\/)/;

/** Heads that open what another command printed: `echo /etc/shadow | xargs cat` reads the shadow file. */
const PIPE_CONSUMERS: ReadonlySet<string> = new Set(["xargs", "parallel"]);

/**
 * Heads whose heredoc body is a script the shell will run line by line. For `cat` a body is the text being
 * written and the gate has no business reading a report's prose as argv; for `sh` the body IS commands, so a
 * `cat /etc/shadow` inside one has to answer to a rule about `/etc/shadow`.
 *
 * Language interpreters (`python3`, `node`, `perl`) are deliberately absent: a string literal in a Python body
 * is a message, a regex, a URL, or a path, and no reader can tell from the text. They are covered by the
 * wrapper floor instead — `isWrappedSegment` treats a heredoc fed to an interpreter as `-c` by another name.
 */
const SHELL_COMMAND_HEADS: ReadonlySet<string> = new Set(["sh", "bash", "zsh", "fish", "dash", "ksh"]);

/**
 * Heads whose FIRST non-flag argument is a program or a pattern rather than a file: the search family, and
 * the two edit-script heads. `grep -rn secret ~/.aws/credentials` reads the credentials file and searches for
 * the word `secret`; a fact for the pattern would be a fact for nothing, and `sed 's/a/b.env/' conf` would
 * answer a rule about `.env` files while touching a config.
 *
 * `awk -f` and `sed -f` name a script FILE, and `-e` may repeat, so a segment carrying either flag keeps every
 * positional as a location: the role rule bows out rather than guess.
 */
export const PATTERN_ARG_COMMANDS: readonly string[] = ["grep", "egrep", "fgrep", "rg", "ag", "ack", "sed", "awk"];

/** True when the head takes its first positional as text, and no `-e` / `-f` says otherwise. */
function headCarriesPattern(head: string, args: readonly ShellWord[]): boolean {
	if (!PATTERN_ARG_COMMANDS.includes(head)) return false;
	// `-e PATTERN` and `-f SCRIPT` put the text in a flag argument, which leaves the first positional a file:
	// `grep -e secret ~/.aws/credentials` really does read the credentials.
	if (args.some((word) => /^-[a-z]*[ef]$/.test(word.text) || word.text.startsWith("--regexp") || word.text.startsWith("--file") || word.text.startsWith("--expression"))) return false;
	return true;
}

/** How one segment is to be read. */
interface FactOptions {
	/** False for a head whose arguments are only printed (`echo`), unless a downstream command opens them. */
	namesLocations: boolean;
	/** True for the segment as written; a shell body is mined once, and the lines of it are not mined again. */
	mineBody: boolean;
}

/** Path-looking argument words of a shell segment, plus its redirect targets and its program, if it has one. */
function shellPathTokens(seg: string, cwd: string, options: FactOptions): string[] {
	const syntax = parseShellWords(seg);
	const out = wordFacts(syntax.words, seg, cwd, options.namesLocations);
	if (!options.mineBody || !SHELL_COMMAND_HEADS.has(commandName(seg))) return out;
	// The body of `sh <<EOF` is a script: read its lines as the operands they will become.
	for (const body of syntax.bodies) {
		for (const line of body.split(/\r?\n/)) out.push(...wordFacts(parseShellWords(line).words, line, cwd, true));
	}
	return out;
}

/** The words of one command, minus the head, the env prefix, the flags and a search pattern. */
function wordFacts(words: ShellWord[], seg: string, cwd: string, namesLocations: boolean): string[] {
	const out: string[] = [];
	const args = words.filter((word) => word.role === "arg");
	// An env prefix (`GOROOT=x go env`) is not the command name, and `commandName` already peels it.
	let atHead = true;
	let patternPending = headCarriesPattern(commandName(seg), args);
	for (const word of args) {
		const raw = word.text.trim();
		if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(raw)) continue;
		if (atHead) {
			atHead = false;
			continue;
		}
		if (!namesLocations) continue;
		if (raw.startsWith("-")) continue;
		if (patternPending) {
			patternPending = false;
			continue;
		}
		if (!isPathWord(word)) continue;
		out.push(...pathSpellings(raw, cwd));
	}
	for (const word of words) {
		if (word.role === "arg") continue;
		const raw = word.text.trim();
		if (!raw || raw === "/dev/null" || looksLikeUrl(raw)) continue;
		out.push(...pathSpellings(raw, cwd));
	}
	return out;
}

/**
 * True when a word the shell will pass as an argument names a file.
 *
 * Three shapes are text, not locations:
 *  - a word of nothing but separators and glob characters, **quoted**: `tr '/' '\n'` translates slashes and a
 *    quoted star-slash finds the end of a C comment. Unquoted, the same shape is `find /` and stays a fact;
 *  - a quoted word with whitespace inside a path segment that was not written from the root or from home,
 *    which is prose (`grep "a -> b" notes.md`), not the file `a -> b`;
 *  - anything `looksLikePath` refuses: a URL, an scp remote, a bare word.
 */
function isPathWord(word: ShellWord): boolean {
	const raw = word.text.trim();
	if (!raw || raw === "--" || /^[-<>|&]/.test(raw)) return false;
	// `\n`, `\t`: an escape the author wrote, not a Windows path. A real UNC spelling starts with two slashes.
	if (/^\\[^\\]/.test(raw)) return false;
	if (onlySeparatorsAndGlobs(raw)) return !word.quoted;
	// A single-quoted word is the shell's own "do not interpret" marker, so a tilde, a dollar-home or a star in
	// one names nothing: `grep '~' f` searches a character and `find '$HOME' x` walks a directory that is not
	// there. Unquoted, all three are locations, and that is the difference the deny rules depend on.
	if (word.singleQuoted && /[*?]|^~$|\$\{?HOME\}?/.test(raw)) return false;
	if (word.quoted && isProseSpelling(raw)) return false;
	return looksLikePath(raw);
}

/** True when the word is nothing but path separators and glob characters (`/`, `//`, a lone star-slash). */
function onlySeparatorsAndGlobs(token: string): boolean {
	return token.length > 0 && [...token].every((c) => c === "/" || c === "\\" || c === "*" || c === "?");
}

/**
 * True when a quoted word reads as prose rather than as a location.
 *
 * An anchored spelling is always a location: `cat "/my docs/.env"` names a secret file, and a rule about `.env`
 * has to answer to it however the folder is written. Only a word that could be either is judged, and a space
 * or a comma decides it — `"a > b"` and `"Comment\|comment"` are text. The shape this gives up is a *relative*
 * path with a space in a parent folder (`cp -r 'data sets/raw' out/`), which the gate then asks about through
 * the command rather than the location.
 */
function isProseSpelling(raw: string): boolean {
	if (ANCHORED.test(raw)) return false;
	return /[\s,]/.test(raw);
}

/** Host facts, deduped, in the order the call spelled them (plan step B2: `networkTargets` per segment). */
function hostFacts(segments: string[]): string[] {
	const out: string[] = [];
	for (const seg of segments) {
		for (const host of networkTargets(seg, "")) pushUnique(out, host);
	}
	return out;
}

const shellExtractor = (surface: string): Extractor => (input, cwd) => {
	const command = stringParam(input, "command") ?? "";
	const raw = segmentCommands(command);
	// Rules match the normalised text (one space, no newlines); facts come from the raw text, because a
	// heredoc's body is only recognisable while its line breaks still exist.
	const values = raw.map(normaliseCommand).filter(Boolean);
	// One segment feeding `xargs` or `parallel` is enough to change what the others mean: a list of words that
	// `echo` printed is a list of files the next command will open.
	const pipedToConsumer = raw.some((seg) => PIPE_CONSUMERS.has(commandName(seg)));
	const paths = [
		...new Set(
			raw.flatMap((seg) =>
				shellPathTokens(seg, cwd, { namesLocations: pipedToConsumer || !NON_LOCATING_COMMANDS.includes(commandName(seg)), mineBody: true }),
			),
		),
	];
	const hosts = hostFacts(raw);
	// The dialog shows the operators the human actually wrote (`|`, `;`, `||`), not a lossy `&&` join.
	const preview = values.length ? normaliseCommand(command) : undefined;
	return { surfaces: [[surface, values], ["network", hosts]], paths, preview };
};

const pathToolExtractor = (surface: string, fallbackPath?: string): Extractor => (input, cwd) => {
	const raw = stringParam(input, "path") ?? stringParam(input, "file") ?? fallbackPath;
	const spellings = raw ? pathSpellings(raw, cwd) : [];
	return { surfaces: [[surface, spellings.length ? spellings : ["(no path)"]]], paths: spellings };
};

/** grep/find gate on their search pattern, and still touch a directory. */
const searchExtractor = (surface: string): Extractor => (input, cwd) => {
	const pattern = stringParam(input, "pattern") ?? "(no pattern)";
	const dir = stringParam(input, "path") ?? cwd;
	return { surfaces: [[surface, [pattern]]], paths: [...pathSpellings(dir, cwd), ...scanPathParams(input, cwd)] };
};

export const EXTRACTORS: Record<string, Extractor> = {
	bash: shellExtractor("bash"),
	powershell: shellExtractor("powershell"),
	read: pathToolExtractor("read"),
	write: pathToolExtractor("write"),
	edit: pathToolExtractor("edit"),
	grep: searchExtractor("grep"),
	find: searchExtractor("find"),
	ls: pathToolExtractor("ls", "."),
};

/**
 * Host facts from a tool's own parameters, for the tools this project has never heard of. A
 * `fetch`-shaped MCP tool names nothing the shell extractors would ever see.
 *
 * Both shapes are scanned: the `scheme://` URL, and the bare `example.com/data` argument a client
 * library takes (its host is still what the call reaches, which is what this surface is about).
 */
function scanNetworkParams(input: Record<string, unknown>): string[] {
	const tokens: string[] = [];
	for (const name of NETWORK_PARAM_NAMES) {
		const value = input[name];
		if (typeof value === "string") tokens.push(...value.split(/\s+/));
		else if (Array.isArray(value)) {
			for (const item of value) if (typeof item === "string") tokens.push(...item.split(/\s+/));
		}
	}
	const out: string[] = [];
	for (const token of tokens) {
		const target = parseNetworkTarget(token);
		if (!target || isLoopbackHost(target.host)) continue;
		pushUnique(out, target.host);
	}
	return out;
}

/** Unknown tools (MCP, future built-ins): surface = tool name, paths from a parameter name scan. */
export const defaultExtractor: Extractor = (input, cwd) => {
	const scalars = Object.entries(input).filter(([, value]) => value === null || typeof value !== "object");
	const rendered = scalars.length ? JSON.stringify(Object.fromEntries(scalars)) : "";
	return {
		surfaces: [[(input.toolName as string) ?? "call", rendered ? [rendered] : []], ["network", scanNetworkParams(input)]],
		paths: scanPathParams(input, cwd),
	};
};

export function extract(
	toolName: string,
	input: Record<string, unknown> | undefined,
	cwd: string,
	call: { callId: string; parentCallId?: string },
): Facts {
	const extractor = EXTRACTORS[toolName] ?? defaultExtractor;
	const extracted = extractor(input ?? {}, cwd);
	const surfaces = new Map<string, string[]>();
	for (const [surface, values] of extracted.surfaces) {
		const key = surface === "call" ? toolName : surface;
		const bucket = surfaces.get(key) ?? [];
		for (const value of values) pushUnique(bucket, value);
		surfaces.set(key, bucket);
	}
	if (!surfaces.has(toolName)) surfaces.set(toolName, []);
	const paths = [...new Set(extracted.paths)];
	// The dialog must show the whole call, not one segment of it (§10 A2).
	const whole = extracted.preview ?? surfaces.get(toolName)?.join(" && ") ?? `${toolName} ${JSON.stringify(input ?? {})}`;
	const preview = displaySnippet(whole);
	return {
		toolName,
		callId: call.callId,
		parentCallId: call.parentCallId,
		cwd,
		surfaces: [...surfaces.entries()].filter(([, values]) => values.length > 0),
		paths,
		preview,
	};
}

/** The segments of a shell fact, `[]` for any other tool. */
export function shellSegments(facts: Facts): string[] {
	if (!SHELL_TOOLS.includes(facts.toolName)) return [];
	return facts.surfaces.find(([surface]) => surface === facts.toolName)?.[1] ?? [];
}

export function isShellTool(toolName: string): boolean {
	return SHELL_TOOLS.includes(toolName);
}

/** Env-prefix assignments stripped from a segment, so the dialog can show what was peeled. */
export function segmentEnvPrefix(seg: string): string[] {
	return peelEnvPrefix(seg).stripped;
}
