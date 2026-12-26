/**
 * The `gate` section: `GateConfig`, its shipped default, and the tolerant parsers for `gate.permission`,
 * `gate.deny` and `gate.grants` (plan step 2, split out of `schema.ts`).
 */

import { checkedPattern, readBoolean, readNumber, trimmed } from "./tolerant-parse.ts";
import {
	isAction,
	isDocKey,
	isRecord,
	isRuleOptions,
	type Action,
	type GrantRule,
	type PermissionEntry,
	type PermissionRuleOptions,
	type PermissionValue,
} from "./action-vocabulary.ts";
import { DEFAULT_GUARD_CONFIG, parseGuardConfig, type GuardConfig } from "./guard-section.ts";
import { DEFAULT_LOOP_CONFIG, parseLoopConfig, type LoopConfig } from "./loop-section.ts";
import {
	DEFAULT_SUPERVISOR_CONFIG,
	parseSupervisorConfig,
	type PartialSupervisorConfig,
	type SupervisorConfig,
} from "./supervisor-section.ts";

export interface GateConfig {
	enabled: boolean;
	reviewLog: boolean;
	/** 0 waits forever; any timeout or dismiss resolves to abort, never to allow. */
	promptTimeoutMs: number;
	/** `"read": "allow"` for a class-wide action, or a `{ pattern: action | { action, message } }` map. */
	permission: Record<string, Action | Record<string, PermissionValue>>;
	/**
	 * The locked list (plan step C): a deny evaluated above the whole ladder. Config-only; the dialog never
	 * writes it, it is concatenated across files, and it survives "allow everything".
	 */
	deny: PermissionEntry[];
	/** The output guard (`guard.ts`): a tool call that arrived as text and would have ended the run. */
	guard: GuardConfig;
	/** The loop guard (`loop-guard/`): a call the context has already answered. */
	loop: LoopConfig;
	/** The sudden-stop supervisor (`supervisor/`): an unfinished answer gets one more turn. */
	supervisor: SupervisorConfig;
}

/**
 * The two lines the shipped scan denies carry. Kept short because the model reads one on every blocked
 * call, and every token it reads is paid again on every later turn of the session.
 */
const SCAN_ROOT = "Too broad: the whole filesystem. Name a workspace directory.";
const SCAN_HOME = "Too broad: all of home. Name a directory inside the project.";

/** Matches the shipped default config block in the plan (step 17). */
export const DEFAULT_GATE_CONFIG: GateConfig = {
	enabled: true,
	reviewLog: false,
	promptTimeoutMs: 0,
	permission: {
		"*": "ask",
		read: "allow",
		// Inside the workspace the agent may create and change files without a prompt: the `path`
		// rules, the `external_directory` floor and the protected-path floor still bound it.
		write: "allow",
		edit: "allow",
		grep: "allow",
		find: "allow",
		ls: "allow",
		path: {
			"*": "allow",
			"*.env": "deny",
			"*.env.*": "deny",
			"*.env.example": "allow",
			"*.pem": "deny",
			"*.key": "deny",
			"*id_rsa*": "deny",
			// The filesystem root, whoever names it: a scan rooted here, a `cd` here and then a relative walk, a
			// glob of everything under here. A rule about the LOCATION reaches every command, which no command
			// glob can do — and it is the ONLY rule the scan guard needs now, because a root or home argument is a
			// fact of the call whether the head was `find`, `du`, `ls`, `grep` or `cd`.
			"/": { action: "deny", message: SCAN_ROOT },
			// Home as an argument of its own — `find ~`, `grep -rl pat ~`, `du -sh ~`, and the `cd ~` that starts a
			// relative walk from there. A single-quoted `~` is a character the author searched for, and the
			// extractor keeps that out of the fact, which is why `grep '~' notes.md` stays free.
			"~": { action: "deny", message: SCAN_HOME },
		},
		external_directory: "ask",
		bash: {
			"*": "ask",
		},
		/**
		 * The egress surface (plan step B4): one fact per host a call can reach, allow-by-default so no
		 * existing user is suddenly prompted. Flipping `"*"` to `"ask"` is how you get a prompt for every
		 * host a call touches; a scoped pattern (`"aliyuncs.com": "deny"`) is the targeted form, and
		 *
		 * `gate.deny` is the **mode-proof** one — it still blocks with "allow everything" turned on.
		 *
		 * A surface a config file does not name inherits this default action (`policy.ts::absorb`), which is
		 * what keeps a years-old config from silently acquiring a new prompt — and what makes the *absence* of
		 * a key a decision rather than an accident.
		 */
		network: { "*": "allow" },
		// The subagent tool itself has no side effects; its nested calls are gated individually.
		// (Deviation from the plan's shipped block, which left it at the "*": "ask" default.)
		subagent: "allow",
	},
	/**
	 * Empty by design (plan step C4): a deny class nobody is born with. The key is documented in the seed by
	 * `pi-gate/config-seed.ts` (`==deny*`) and is **config-only** — the dialog never writes it, and neither does
	 * `grants.ts` — because a rule that blocks past "allow everything" has to be human-authored.
	 */
	deny: [],
	guard: DEFAULT_GUARD_CONFIG,
	loop: DEFAULT_LOOP_CONFIG,
	supervisor: DEFAULT_SUPERVISOR_CONFIG,
};

/**
 * One action slot of a `gate.permission` or `gate.grants` entry: the bare `"allow"|"ask"|"deny"`, or the
 * `{ "action": …, "message": … }` object form. `undefined` means "not an action slot", and the caller
 * reports the entry; a bad `message` costs the advice and never the rule.
 */
export function parsePermissionValue(value: unknown, where: string, errors: string[]): PermissionRuleOptions | undefined {
	if (isAction(value)) return { action: value };
	if (!isRuleOptions(value)) return undefined;
	const message = readAdvice(value as unknown as Record<string, unknown>, where, errors);
	return { action: value.action, ...(message === undefined ? {} : { message }) };
}

/** The advice a rule object carries: `message`, or `reason` as an alias, or nothing. */
function readAdvice(value: Record<string, unknown>, where: string, errors: string[]): string | undefined {
	const key = value.message !== undefined ? "message" : value.reason !== undefined ? "reason" : undefined;
	if (key === undefined) return undefined;
	const text = trimmed(value[key]);
	if (text === undefined) {
		errors.push(`${where}.${key} must be a non-empty string, ignored`);
		return undefined;
	}
	return text;
}

/**
 * A pattern key that is really a rule-object key, mistyped one level up:
 * `"bash": { "action": "deny" }` reads as the pattern `action`, which no command ever is.
 */
function misplacedAdvice(pattern: string, where: string, errors: string[]): void {
	if (pattern !== "action" && pattern !== "message" && pattern !== "reason") return;
	errors.push(`${where}["${pattern}"] looks like a rule object written one level too high: the class-wide rule is \"*\": { "action": …, "message": … }`);
}

/** Ordered permission entries of a `gate.permission` map (insertion order is the rule order). */
export function flattenPermission(permission: GateConfig["permission"]): PermissionEntry[] {
	const out: PermissionEntry[] = [];
	for (const [surface, value] of Object.entries(permission)) {
		if (isDocKey(surface)) continue;
		if (isAction(value)) {
			out.push({ surface, pattern: "*", action: value });
		} else if (value && typeof value === "object") {
			for (const [pattern, action] of Object.entries(value)) {
				if (isAction(action)) out.push({ surface, pattern, action });
				else if (isRuleOptions(action)) out.push({ surface, pattern, ...action });
			}
		}
	}
	return out;
}

/**
 * A `gate` block as one config file wrote it: every scalar optional, and `guard`, `loop`, and `supervisor` partial for the same reason
 * — a file that names one knob must not be read as having restated the others.
 */
export type PartialGateConfig = Partial<Omit<GateConfig, "guard" | "loop" | "supervisor">> & {
	guard?: Partial<GuardConfig>;
	loop?: Partial<LoopConfig>;
	supervisor?: PartialSupervisorConfig;
};

export interface ParsedGateConfig {
	config: PartialGateConfig;
	entries: PermissionEntry[];
	grants: { global: GrantRule[]; project: GrantRule[] };
	deny: PermissionEntry[];
	errors: string[];
}

/**
 * Parse the `gate` section of one config file. Never throws: unknown keys, wrong types and invalid
 * actions are returned in `errors` and contribute no rule (the caller notifies and fails closed).
 */
export function parseGateConfig(raw: unknown, where: string): ParsedGateConfig {
	const errors: string[] = [];
	const config: PartialGateConfig = {};
	const grants: ParsedGateConfig["grants"] = { global: [], project: [] };

	if (raw === undefined || raw === null) return { config, entries: [], grants, deny: [], errors };
	const wrapped = isRecord(raw) && "gate" in raw ? raw.gate : raw;
	if (wrapped === undefined || wrapped === null) return { config, entries: [], grants, deny: [], errors };
	if (typeof wrapped !== "object" || Array.isArray(wrapped)) {
		errors.push(`${where}: "gate" must be an object`);
		return { config, entries: [], grants, deny: [], errors };
	}

	const doc = wrapped as Record<string, unknown>;
	const enabled = readBoolean(doc, "enabled", `${where}: gate.enabled`, errors);
	if (enabled !== undefined) config.enabled = enabled;
	const reviewLog = readBoolean(doc, "reviewLog", `${where}: gate.reviewLog`, errors);
	if (reviewLog !== undefined) config.reviewLog = reviewLog;
	const promptTimeoutMs = readNumber(doc, "promptTimeoutMs", `${where}: gate.promptTimeoutMs`, 0, errors);
	if (promptTimeoutMs !== undefined) config.promptTimeoutMs = promptTimeoutMs;

	const entries: PermissionEntry[] = [];
	if (doc.permission !== undefined) {
		if (!isRecord(doc.permission)) {
			errors.push(`${where}: gate.permission must be an object, ignored`);
		} else {
			for (const [surface, value] of Object.entries(doc.permission)) {
				if (isDocKey(surface)) continue; // `==permission`, `==powershell`: prose, not a surface
				if (isAction(value)) {
					entries.push({ surface, pattern: "*", action: value });
				} else if (isRecord(value)) {
					for (const [pattern, action] of Object.entries(value)) {
						const label = `${where}: gate.permission.${surface}["${pattern}"]`;
						if (checkedPattern(pattern, label, errors) === undefined) continue;
						misplacedAdvice(pattern, `${where}: gate.permission.${surface}`, errors);
						const parsed = parsePermissionValue(action, label, errors);
						if (parsed === undefined) {
							errors.push(`${label} is not "allow"|"ask"|"deny" or { "action": …, "message": … }, ignored`);
							continue;
						}
						entries.push({ surface, pattern, ...parsed });
					}
				} else {
					errors.push(`${where}: gate.permission.${surface} must be "allow"|"ask"|"deny" or a pattern map, ignored`);
				}
			}
		}
		config.permission = doc.permission as GateConfig["permission"];
	}

	if (doc.grants !== undefined) {
		if (!isRecord(doc.grants)) {
			errors.push(`${where}: gate.grants must be an object, ignored`);
		} else {
			grants.global = parseGrantList(doc.grants.global, `${where}: gate.grants.global`, errors);
			grants.project = parseGrantList(doc.grants.project, `${where}: gate.grants.project`, errors);
		}
	}

	const deny: PermissionEntry[] = [];
	if (doc.deny !== undefined) deny.push(...parseDenyList(doc.deny, `${where}: gate.deny`, errors));
	// `gate.hardDeny` was this same list under its old name. Both are read, and the file is told once:
	// a guard that silently stopped blocking because a key was renamed is the worst possible failure.
	if (doc.hardDeny !== undefined) {
		deny.push(...parseDenyList(doc.hardDeny, `${where}: gate.hardDeny`, errors));
		errors.push(`${where}: gate.hardDeny is now gate.deny — its ${Array.isArray(doc.hardDeny) ? doc.hardDeny.length : "all"} entries still load, rename the key`);
	}
	if (deny.length > 0) config.deny = deny;
	if (doc.guard !== undefined) config.guard = parseGuardConfig(doc.guard, `${where}: gate.guard`, errors);
	if (doc.loop !== undefined) config.loop = parseLoopConfig(doc.loop, `${where}: gate.loop`, errors);
	if (doc.supervisor !== undefined) config.supervisor = parseSupervisorConfig(doc.supervisor, `${where}: gate.supervisor`, errors);

	return { config, entries, grants, deny, errors };
}

/**
 * Parse one `gate.deny` array — same style as {@link parseGrantList}: a bad entry costs only itself.
 *
 * There is no `action` to validate because there is only one action here, and the absence of a knob is
 * what makes an entry un-coercible by a dialog click. An entry that names no surface is kept as `"*"`:
 * "never let this host through" is the sentence a human actually writes, and a surface-less entry is
 * probed against every fact, path spelling and host the call names. A bare string is the shorthand for
 * exactly that: `"deny": ["169.254.169.254"]`.
 */
export function parseDenyList(raw: unknown, where: string, errors: string[]): PermissionEntry[] {
	if (!Array.isArray(raw)) {
		errors.push(`${where} must be an array, ignored`);
		return [];
	}
	const out: PermissionEntry[] = [];
	raw.forEach((item, i) => {
		const entry = isRecord(item) ? item : typeof item === "string" ? { pattern: item } : undefined;
		if (entry === undefined || typeof entry.pattern !== "string" || !entry.pattern.trim()) {
			errors.push(`${where}[${i}] must be a pattern, or {surface?, pattern, message?}, ignored`);
			return;
		}
		if (entry.surface !== undefined && typeof entry.surface !== "string") {
			errors.push(`${where}[${i}].surface must be a surface name, ignored`);
			return;
		}
		if (entry.action !== undefined) {
			errors.push(`${where}[${i}].action is ignored: every gate.deny entry is a deny — write it under gate.permission for "ask"`);
		}
		if (checkedPattern(entry.pattern, `${where}[${i}].pattern`, errors) === undefined) return;
		const message = readAdvice(entry, `${where}[${i}]`, errors);
		out.push({
			surface: trimmed(entry.surface) ?? "*",
			pattern: entry.pattern,
			action: "deny",
			...(message === undefined ? {} : { message }),
		});
	});
	return out;
}

function parseGrantList(raw: unknown, where: string, errors: string[]): GrantRule[] {
	if (raw === undefined || raw === null) return [];
	if (!Array.isArray(raw)) {
		errors.push(`${where} must be an array, ignored`);
		return [];
	}
	const out: GrantRule[] = [];
	raw.forEach((item, i) => {
		if (!isRecord(item) || typeof item.surface !== "string" || typeof item.pattern !== "string") {
			errors.push(`${where}[${i}] must be {surface, pattern, action}, ignored`);
			return;
		}
		if (checkedPattern(item.pattern, `${where}[${i}].pattern`, errors) === undefined) return;
		const parsed = parsePermissionValue(item.action, `${where}[${i}]`, errors);
		if (parsed === undefined) {
			errors.push(`${where}[${i}].action must be "allow"|"ask"|"deny" or { "action": …, "message": … }, ignored`);
			return;
		}
		// The writer keeps the advice as a sibling key, so a grant round-trips through a click without
		// losing it; the nested `{ action: { action, message } }` form is how a human writes one by hand.
		const message = parsed.message ?? trimmed(item.message);
		out.push({ surface: item.surface, pattern: item.pattern, action: parsed.action, ...(message === undefined ? {} : { message }) });
	});
	return out;
}
