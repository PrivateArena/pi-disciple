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

import { isShellTool, redirectTargets } from "../inspect.ts";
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
	"cat", "head", "nl", "tac", "od", "hexdump", "xxd", "strings", "fold", "fmt", "rev", "col",
	"ls", "dir", "exa", "eza", "tree", "find", "fd", "fdfind", "locate",
	"wc", "sort", "uniq", "cut", "tr", "comm", "join", "column", "numfmt",
	"diff", "cmp", "md5sum", "sha1sum", "sha224sum", "sha256sum", "sha384sum", "sha512sum", "b2sum", "cksum",
	"stat", "file", "du", "df", "realpath", "readlink", "basename", "dirname",
	"which", "whereis", "type", "pwd", "echo", "printf", "true", "test",
	// pi spawns every `bash` call in a fresh shell at the session's cwd (`core/tools/bash.js`), so a `cd` in
	// one call cannot change what the next one sees — which is exactly why the model prefixes `cd … &&`.
	"cd",
	"ps", "pgrep", "lsof", "id", "whoami", "groups", "env", "printenv", "date", "uname", "hostname", "uptime", "free", "locale",
	"jq", "yq", "less", "more", "bat", "seq", "expr", "bc",
]);

/** Heads whose *second word* decides: `git status` reads, `git commit` does not. */
export const READ_ONLY_SUBCOMMANDS: ReadonlySet<string> = new Set(["git", "cargo", "go", "npm", "pnpm", "yarn", "bun", "docker", "kubectl", "pip", "pip3", "uv", "gh", "rustup", "systemctl", "service"]);

/** The readers each of those heads can run. A subcommand not listed here is a `"write"`. */
const READ_ONLY_ACTIONS: Record<string, readonly string[]> = {
	git: ["status", "log", "diff", "show", "blame", "grep", "ls-files", "ls-tree", "shortlog", "rev-parse", "rev-list", "describe", "cat-file", "show-ref", "reflog", "whatchanged", "config --get", "config --list", "config -l"],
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
 * Flags that turn a reader into something else: `find -delete`, `tail -f`, `sort -o out`.
 *
 * `tail -f` is the interesting one — it is a reader whose answer genuinely changes with time, so it must
 * never be answered from memory, and a follow is also how a human watches a build, which the guard has no
 * business interrupting.
 */
const WRITE_FLAGS: Record<string, readonly string[]> = {
	find: ["-delete", "-exec", "-execdir", "-ok", "-okdir"],
	tail: ["-f", "-F", "--follow"],
	head: ["-f", "--follow"],
	sort: ["-o"],
};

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
	// An output redirect is a write even when the head is `cat`. `/dev/null` is not a target (see `redirectTargets`).
	if (redirectTargets(seg).length > 0) return false;
	if (config.readOnlyCommands.some((pattern) => wildcardMatch(pattern, normalised))) return true;

	const tokens = tokenize(peelEnvPrefix(normalised).command);
	const head = (tokens[0] ?? "").split("/").pop() ?? "";
	if (!head) return false;
	for (const flag of WRITE_FLAGS[head] ?? []) {
		if (tokens.includes(flag)) return false;
	}
	if (READ_ONLY_COMMANDS.has(head)) return true;
	if (READ_ONLY_SUBCOMMANDS.has(head)) {
		const rest = tokens.slice(1).filter((token) => !token.startsWith("-"));
		const sub = rest[0] ?? "";
		const second = rest[1] ?? "";
		const actions = READ_ONLY_ACTIONS[head] ?? [];
		// `git config --get x` is a two-token question, and `gh pr view` a two-word one: try the pair first,
		// then the single word, so a reader spelled in two parts still reads as one.
		if (actions.includes(`${sub} ${second}`.trim())) return true;
		return actions.includes(sub);
	}
	// `tool --version` / `tool --help` on an unknown binary: harmless, and not the shape of a loop.
	const args = tokens.slice(1);
	return args.length > 0 && args.every((arg) => INFO_FLAGS.includes(arg) || /^\d+$/.test(arg) || arg === "n");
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
