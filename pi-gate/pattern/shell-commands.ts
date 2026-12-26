/**
 * Command classification: wrappers, interpreters, arity, destructive heads, suggested grant patterns
 * (plan step 3, split out of `match.ts`).
 */

import { peelEnvPrefix, tokenize } from "./shell-segmentation.ts";
import { hasHeredocBody, parseShellWords, type ShellWord } from "./shell-syntax.ts";

/**
 * Commands that run something *else*, so an `allow` on them is meaningless: they always escalate to
 * `ask` (FM-8). Interpreters are listed separately because `python3 script.py` is only a wrapper
 * when it executes a code string (`-c` / `-e`) or appears in a pipe chain (`curl x | sh`).
 */
export const WRAPPER_COMMANDS: readonly string[] = [
	"sudo",
	"doas",
	"pkexec",
	"su",
	"env",
	"eval",
	"exec",
	"command",
	"nohup",
	"xargs",
	"watch",
	"timeout",
	"time",
	"npx",
	"dlx",
	"uvx",
];

export const INTERPRETER_COMMANDS: readonly string[] = [
	"sh",
	"bash",
	"zsh",
	"fish",
	"dash",
	"ksh",
	"python",
	"python3",
	"node",
	"deno",
	"bun",
	"perl",
	"ruby",
	"php",
];

export function commandName(seg: string): string {
	const head = tokenize(peelEnvPrefix(seg).command)[0] ?? "";
	return head.split("/").pop() ?? head;
}

/** True when the segment wraps another command or executes a code string. */
export function isWrappedSegment(seg: string, inPipeline = false): boolean {
	const name = commandName(seg);
	if (!name) return false;
	if (WRAPPER_COMMANDS.includes(name)) return true;
	if (!INTERPRETER_COMMANDS.includes(name)) return false;
	const tokens = tokenize(seg);
	if (tokens.some((t) => /^-[a-z]*c$/.test(t) || t === "-e" || t === "--exec" || t === "--eval")) return true;
	// A program handed in on stdin is `-c` with the quotes taken off: `python3 - <<PY` runs whatever the body
	// holds, and a body is exactly the text the gate refuses to read as argv, so no fact can see into it. The
	// floor is the only honest answer, and it is the same one `sh -c` already gets.
	if (hasHeredocBody(seg)) return true;
	return inPipeline;
}

/** Sub-command depth of the grantable prefix (git→2, so `git status *` rather than `git *`). */
export const BASH_ARITY: Record<string, number> = {
	git: 2,
	npm: 2,
	pnpm: 2,
	yarn: 2,
	bun: 2,
	go: 2,
	cargo: 2,
	docker: 2,
	pip: 2,
	pip3: 2,
	uv: 2,
	gh: 2,
	kubectl: 2,
	apt: 2,
	"apt-get": 2,
	brew: 2,
};

export function normaliseCommand(seg: string): string {
	return seg.replace(/\s+/g, " ").trim();
}

/**
 * Suggested grant pattern for a bash segment.
 *
 * `persisted` scopes (project / all projects) get the **exact** command (FM-10): `pnpm *` would be
 * arbitrary code execution committed to git from one click. Wildcards are only used in memory —
 * and never for a wrapper or interpreter segment, whose wildcard would outlive the call it came
 * from (`sh evil.sh` must not be covered by a session grant made for `curl x | sh`).
 */
export function suggestBashPattern(seg: string): string {
	const normalised = normaliseCommand(seg);
	if (isWrappedSegment(normalised, true) || isDestructiveHead(normalised)) return normalised;
	const tokens = tokenize(peelEnvPrefix(normalised).command);
	if (tokens.length === 0) return normalised;
	const name = tokens[0]!.split("/").pop()!;
	const arity = BASH_ARITY[name] ?? 1;
	return `${tokens.slice(0, Math.min(arity, tokens.length)).join(" ")} *`;
}

/**
 * Commands whose wildcard form is far broader than the call the human actually looked at: `rm *` is not
 * "the same kind of thing" as `rm -rf build`, it is permission to delete anything. These keep the
 * exact command in every scope, which is what the dialog text promises.
 */
export const DESTRUCTIVE_HEADS: ReadonlySet<string> = new Set([
	"rm",
	"rmdir",
	"unlink",
	"shred",
	"truncate",
	"dd",
	"mkfs",
	"fdisk",
	"parted",
	"mount",
	"umount",
	"mv",
	"chown",
	"chgrp",
	"chmod",
	"kill",
	"pkill",
	"killall",
	"sudo",
	"doas",
	"su",
	"systemctl",
	"service",
	"shutdown",
	"reboot",
	"halt",
	"poweroff",
	"nsenter",
	"useradd",
	"userdel",
	"usermod",
	"crontab",
]);

export function isDestructiveHead(seg: string): boolean {
	const tokens = tokenize(peelEnvPrefix(normaliseCommand(seg)).command);
	const name = (tokens[0] ?? "").split("/").pop() ?? "";
	return DESTRUCTIVE_HEADS.has(name);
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
export function headCarriesPattern(head: string, args: readonly ShellWord[]): boolean {
	if (!PATTERN_ARG_COMMANDS.includes(head)) return false;
	// `-e PATTERN` and `-f SCRIPT` put the text in a flag argument, which leaves the first positional a file:
	// `grep -e secret ~/.aws/credentials` really does read the credentials.
	if (args.some((word) => /^-[a-z]*[ef]$/.test(word.text) || word.text.startsWith("--regexp") || word.text.startsWith("--file") || word.text.startsWith("--expression"))) return false;
	return true;
}

/** Collapse a word's interior whitespace so the rendered shape is one line of single-spaced words. */
function oneLine(text: string): string {
	return text.replace(/\s+/g, " ").trim();
}

/**
 * The command's *shape*: the words the shell passes on, and none of the text the call carries.
 *
 * A locked deny about what a call does must answer to argv and not to the bytes around it: a comment, a
 * heredoc body, or a printed string naming `rm -rf /` is prose, while the quoted string of `sh -c '…'`, the
 * words of a `$( … )`, and the body of `sh <<EOF` are programs that really run. This is the rendering the
 * shell-surface rules of `gate.deny` match against, so a documented command can never trip a command-shape
 * deny and a hidden one can never dodge it.
 *
 * The head decides what is data:
 *  - an interpreter keeps its code strings — a `python -c` argument is argv of the process that will run, and
 *    each line of its heredoc body is mined the same way;
 *  - a printing head (`echo`, `printf`) loses quoted words, which are only text on stdout;
 *  - a search head loses its pattern — every quoted word and the first positional — because `grep "rm -rf /"`
 *    searches for a shape, it does not perform it;
 *  - every other head keeps all its words.
 *
 * Environment assignments and wrapper heads (`sudo`, `env`, `timeout`, …) are peeled, so `sudo rm -rf .`
 * renders the same shape as `rm -rf .`.
 */
export function argvText(segment: string): string {
	const syntax = parseShellWords(segment);
	if (syntax.words.length === 0) return "";
	const args = syntax.words.filter((word) => word.role === "arg");
	// Walk the argument words to the real head: past assignments, past wrappers, one level at a time.
	const skip = new Set<number>();
	let headName = "";
	let headIndex = -1;
	for (let i = 0; i < args.length; i++) {
		const raw = oneLine(args[i]!.text);
		if (!raw || /^[A-Za-z_][A-Za-z0-9_]*=/.test(raw)) {
			skip.add(i);
			continue;
		}
		const name = raw.split("/").pop() ?? raw;
		if (WRAPPER_COMMANDS.includes(name)) {
			skip.add(i);
			continue;
		}
		headName = name;
		headIndex = i;
		break;
	}
	const kind = INTERPRETER_COMMANDS.includes(headName) ? "code" : NON_LOCATING_COMMANDS.includes(headName) ? "print" : PATTERN_ARG_COMMANDS.includes(headName) ? "pattern" : "plain";
	const out: string[] = [];
	let patternPending = kind === "pattern" && headCarriesPattern(headName, args);
	let argAt = 0;
	for (const word of syntax.words) {
		if (word.role !== "arg") {
			out.push(`${word.role === "output" ? ">" : "<"} ${oneLine(word.text)}`);
			continue;
		}
		const index = argAt++;
		if (skip.has(index)) continue;
		const text = oneLine(word.text);
		if (!text) continue;
		if (index === headIndex) {
			out.push(text);
			continue;
		}
		if (kind === "print" && (word.quoted || text.includes("$(") || text.includes("`"))) continue;
		if (kind === "pattern") {
			if (word.quoted) {
				patternPending = false;
				continue;
			}
			if (patternPending && !text.startsWith("-")) {
				patternPending = false;
				continue;
			}
		}
		out.push(text);
	}
	if (kind === "code") {
		// The body of `sh <<EOF` is the program: its words run, so they are part of the shape. Each line is
		// its own command, joined like one pipeline, so a rule's head anchor still sees each head.
		const lines: string[] = [];
		for (const body of syntax.bodies) {
			for (const line of body.split(/\r?\n/)) {
				const words = parseShellWords(line).words.map((word) => oneLine(word.text)).filter(Boolean);
				if (words.length) lines.push(words.join(" "));
			}
		}
		if (lines.length) out.push(lines.join(" ; "));
	}
	return out.join(" ").replace(/\s+/g, " ").trim();
}
