/**
 * What one call does to the world, which is the only question the loop guard asks before it is allowed to
 * answer a repeat from memory.
 *
 * `"read"` means *this call cannot change anything, and nothing else can have changed between two runs of
 * it*, so its answer is already in the context and a second run costs tokens for a copy. Anything else is
 * `"write"` — including everything the guard cannot prove is a read, because the failure mode of guessing
 * wrong is a call the model wanted that did not run. A guard that stays quiet on an unknown command is a
 * guard that still stops the 104-identical-grep spiral, which is the spiral this exists for.
 */

import { hasOutputRedirect, isShellTool } from "../inspect.ts";
import { commandName, normaliseCommand } from "../pattern/shell-commands.ts";
import { peelEnvPrefix, segmentCommands, tokenize } from "../pattern/shell-segmentation.ts";
import { wildcardMatch } from "../pattern/glob.ts";
import type { LoopConfig } from "../config-contract/loop-section.ts";

/** `"read"` may be answered from the context; `"write"` changes state, or we cannot tell that it does not. */
export type CallEffect = "read" | "write";

/** pi's own read tools. Everything not named here is a `"write"` unless the human declares it otherwise. */
export const READ_ONLY_TOOLS: readonly string[] = ["read", "grep", "find", "ls"];

/**
 * Shell heads that only ever read. Deliberately a list of *boring* commands: `awk`, `sed`, `python` and the
 * interpreters can write files from inside themselves, so they stay out and their repeats stay free.
 */
export const READ_ONLY_COMMANDS: ReadonlySet<string> = new Set([
	"grep", "egrep", "fgrep", "rg", "ag", "ack",
	"cat", "head", "tail", "nl", "tac", "od", "hexdump", "xxd", "strings", "fold", "fmt", "rev", "col",
	"ls", "dir", "exa", "eza", "tree", "find", "fd", "fdfind", "locate",
	"wc", "sort", "uniq", "cut", "tr", "comm", "join", "column", "numfmt",
	"diff", "cmp", "md5sum", "sha1sum", "sha224sum", "sha256sum", "sha384sum", "sha512sum", "b2sum", "cksum",
	"stat", "file", "du", "df", "realpath", "readlink", "basename", "dirname",
	"which", "whereis", "type", "pwd", "echo", "printf", "true", "test",
	// pi spawns every `bash` call in a fresh shell at the session's cwd (`core/tools/bash.js`), so a `cd` in
	// one call cannot change what the next one sees — which is exactly why the model prefixes `cd … &&`.
	"cd",
	"ps", "pgrep", "lsof", "id", "whoami", "groups", "printenv", "date", "uname", "hostname", "uptime", "free", "locale",
	"jq", "yq", "bat", "seq", "expr", "bc",
]);

/**
 * Heads that are never a reader, whatever follows them.
 *
 * `env FOO=1 cargo build` runs a build through a head that otherwise only prints variables, and it was a
 * `"read"` until this list existed. `xargs` and `parallel` run their arguments, `watch` re-runs them forever
 * (so its answer is never the one in the context), `sudo`/`nohup`/`eval`/`exec` and the shell builtins that
 * replace the process all mean "look at what I am really running", which is a question this function answers
 * by refusing to guess. Removing a head from {@link READ_ONLY_COMMANDS} costs only loop detection — the call
 * runs every time, and a human who wants it judged can name it in `gate.loop.readOnlyCommands`.
 */
export const NEVER_READ_HEADS: ReadonlySet<string> = new Set([
	"env", "xargs", "parallel", "watch", "nohup", "sudo", "doas", "eval", "exec", "command", "builtin", "trap", "at",
]);

/**
 * Heads whose whole job is to let time pass.
 * A wait retires every answer in its own command and every answer cached before it, because the world aged even though no call wrote.
 * `sleep 1; tail -2 build.log` is the batch-shaped `tail -f`: the model is waiting for the world to change, and it does — the clock moves, and whatever runs outside the gate (a soak test, a build, a server) writes.
 * Same rule as {@link WRITE_FLAGS}' `tail -f`: a reader whose answer genuinely changes with time must never be answered from memory.
 * Classified a write, so the call runs freely AND retires the ledger — after a wait the earlier answers are stale too, because the world aged.
 * The head decides, and the segmentation puts the wait at a head of its own for every shape a wait takes: `;`, `&&`, a newline and a pipe stage each split it out (`cat f | sleep 1` is judged on its `sleep 1` stage), and the path and the env prefix are peeled before the head is read (`/bin/sleep 1`, `FOO=1 sleep 1`).
 * A sleep as an *argument* is not a wait: `grep -c sleep build.log` stays a read.
 */
export const WAIT_HEADS: ReadonlySet<string> = new Set(["sleep"]);

/** Heads whose *second word* decides: `git status` reads, `git commit` does not. */
export const READ_ONLY_SUBCOMMANDS: ReadonlySet<string> = new Set(["git", "cargo", "go", "npm", "pnpm", "yarn", "bun", "docker", "kubectl", "pip", "pip3", "uv", "gh", "rustup", "systemctl", "service"]);

/** The readers each of those heads can run. A subcommand not listed here is a `"write"`. */
const READ_ONLY_ACTIONS: Record<string, readonly string[]> = {
	git: ["status", "log", "diff", "show", "blame", "grep", "ls-files", "ls-tree", "shortlog", "rev-parse", "rev-list", "describe", "cat-file", "show-ref", "reflog", "whatchanged", "stash list", "config --get", "config --get-regexp", "config --list", "config -l"],
	cargo: ["metadata", "tree", "locate-project", "pkgid", "version"],
	go: ["list", "env", "version", "vet"],
	npm: ["ls", "list", "view", "why", "outdated", "ping"],
	pnpm: ["ls", "list", "why", "outdated", "view"],
	yarn: ["info", "why", "list"],
	bun: ["pm ls"],
	docker: ["ps", "images", "inspect", "version", "logs", "port"],
	kubectl: ["get", "describe", "logs", "top", "explain", "version"],
	pip: ["list", "show", "freeze", "check"],
	pip3: ["list", "show", "freeze", "check"],
	uv: ["list", "pip list", "tree"],
	gh: ["status", "pr view", "pr list", "issue view", "issue list", "api --method GET"],
	rustup: ["show", "component list", "toolchain list"],
	systemctl: ["status", "show", "list-units", "is-enabled", "is-active", "cat"],
	service: ["status"],
};

/**
 * Flags that turn a reader into something else: `find -delete`, `tail -f`, `sort -o out`, `date -s`.
 *
 * `tail -f` is the interesting one — it is a reader whose answer genuinely changes with time, so it must
 * never be answered from memory, and a follow is also how a human watches a build, which the guard has no
 * business interrupting. `date -s` is the one that was hiding in plain sight: `date` prints the clock and
 * `date -s` *sets* it, and both look like the same head until you read the flag.
 */
const WRITE_FLAGS: Record<string, readonly string[]> = {
	find: ["-delete", "-exec", "-execdir", "-ok", "-okdir", "-fprint", "-fprint0", "-fls", "-fprintf"],
	tail: ["-f", "-F", "--follow"],
	head: ["-f", "--follow"],
	sort: ["-o", "--output", "--compress-prog"],
	date: ["-s", "--set", "--set-utc", "--file"],
	git: ["--output"],
};

/**
 * Does the command carry this writing flag, in either spelling it can appear in? `--flag` and `--flag=value`
 * are one question to the shell and two strings to a token list, which is how `sort --output=out in` first
 * slipped past this check. Short flags are matched exactly, so `-o` does not catch a bare `-or` bundle.
 */
function carriesWriteFlag(tokens: readonly string[], flag: string): boolean {
	return tokens.some((token) => token === flag || (flag.startsWith("--") && token.startsWith(`${flag}=`)));
}

/** Nothing changed between two of these, but a version probe is not what a loop of reads looks like. */
const INFO_FLAGS: readonly string[] = ["--version", "-V", "--help", "-h"];

export function classifyCall(toolName: string, input: Record<string, unknown>, config: LoopConfig): CallEffect {
	const name = toolName.toLowerCase();
	if (config.excludeTools.includes(name)) return "write";
	if (READ_ONLY_TOOLS.includes(name)) return "read";
	if (!isShellTool(name)) return "write";
	const command = typeof input.command === "string" ? input.command : "";
	if (!command.trim()) return "write";
	const segments = segmentCommands(command);
	if (segments.length === 0) return "write";
	return segments.every((seg) => isReadOnlySegment(seg, config)) ? "read" : "write";
}

/** One `&&`/`;`/pipe-free piece of a command line. */
export function isReadOnlySegment(seg: string, config: LoopConfig): boolean {
	const normalised = normaliseCommand(seg);
	if (!normalised) return false;
	if (config.mutatingCommands.some((pattern) => wildcardMatch(pattern, normalised))) return false;
	// A substitution runs whatever it holds, and the guard does not read programs, only command lines.
	if (normalised.includes("$(") || normalised.includes("`") || normalised.includes("<(") || normalised.includes(">(")) return false;
	// An output redirect is a write even when the head is `cat`. An input redirect is not: it reads a file.
	if (hasOutputRedirect(seg)) return false;
	if (config.readOnlyCommands.some((pattern) => wildcardMatch(pattern, normalised))) return true;

	const tokens = tokenize(peelEnvPrefix(normalised).command);
	const head = (tokens[0] ?? "").split("/").pop() ?? "";
	if (!head || NEVER_READ_HEADS.has(head) || WAIT_HEADS.has(head)) return false;
	for (const flag of WRITE_FLAGS[head] ?? []) {
		if (carriesWriteFlag(tokens, flag)) return false;
	}
	if (READ_ONLY_COMMANDS.has(head)) return true;
	if (!READ_ONLY_SUBCOMMANDS.has(head)) {
		// `tool --version` / `tool --help` on an unknown binary: harmless, and not the shape of a loop.
		const args = tokens.slice(1);
		return args.length > 0 && args.every((arg) => INFO_FLAGS.includes(arg) || /^\d+$/.test(arg) || arg === "n");
	}
	// Match the RAW tokens from the subcommand on, not the flag-filtered ones: `git config --get user.name` is
	// a reader whose whole identity is a flag, and filtering flags made every two-word entry in
	// READ_ONLY_ACTIONS unreachable — a list of dead entries that looked like coverage. Prefix-matching the
	// sequence keeps `git log --oneline` answering to "log" and `docker ps -a` to "ps", while
	// `git config --add x y` answers to nothing and stays a write.
	const subAt = tokens.findIndex((token, index) => index > 0 && !token.startsWith("-"));
	if (subAt < 0) return false;
	const sequence = tokens.slice(subAt, subAt + 3).join(" ");
	return (READ_ONLY_ACTIONS[head] ?? []).some((action) => sequence === action || sequence.startsWith(`${action} `));
}

/** The command head, for status text: the first segment that is not a `cd` the model had to type. */
export function callHead(toolName: string, input: Record<string, unknown>): string {
	if (isShellTool(toolName)) {
		const command = typeof input.command === "string" ? input.command : "";
		const segments = segmentCommands(command).filter((seg) => commandName(seg) !== "cd");
		const first = segments[0] ?? segmentCommands(command)[0];
		if (first) {
			const name = commandName(first);
			const sub = tokenize(peelEnvPrefix(normaliseCommand(first)).command)[1] ?? "";
			return READ_ONLY_SUBCOMMANDS.has(name) && sub ? `${name} ${sub}` : name;
		}
	}
	return toolName;
}
