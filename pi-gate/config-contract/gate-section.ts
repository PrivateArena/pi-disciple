/**
 * The `gate` section: `GateConfig`, its shipped default, and the tolerant parsers for `gate.permission`,
 * `gate.hardDeny` and `gate.grants` (plan step 2, split out of `schema.ts`).
 */

import { checkedPattern, readBoolean, readNumber, trimmed } from "./tolerant-parse.ts";
import {
	isAction,
	isDocKey,
	isRecord,
	isRuleOptions,
	type Action,
	type GrantRule,
	type HardDenyRule,
	type PermissionEntry,
	type PermissionRuleOptions,
	type PermissionValue,
} from "./action-vocabulary.ts";
import { DEFAULT_GUARD_CONFIG, parseGuardConfig, type GuardConfig } from "./guard-section.ts";
import { DEFAULT_LOOP_CONFIG, parseLoopConfig, type LoopConfig } from "./loop-section.ts";

export interface GateConfig {
	enabled: boolean;
	reviewLog: boolean;
	/** 0 waits forever; any timeout or dismiss resolves to abort, never to allow. */
	promptTimeoutMs: number;
	/** `"read": "allow"` for a class-wide action, or a `{ pattern: action | { action, message } }` map. */
	permission: Record<string, Action | Record<string, PermissionValue>>;
	/** Deny rules above the mode and above any matching allow. Config-only; the dialog never writes them. */
	hardDeny: HardDenyRule[];
	/** The output guard (`guard.ts`): a tool call that arrived as text and would have ended the run. */
	guard: GuardConfig;
	/** The loop guard (`loop-guard/`): a call the context has already answered. */
	loop: LoopConfig;
}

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
		},
		external_directory: "ask",
		bash: { "*": "ask" },
		/**
		 * The egress surface (plan step B4): one fact per host a call can reach, allow-by-default so no
		 * existing user is suddenly prompted. Flipping `"*"` to `"ask"` is how you get a prompt for every
		 * host a call touches; a scoped pattern (`"aliyuncs.com": "deny"`) is the targeted form, and
		 * `gate.hardDeny` is the **mode-proof** one — it still blocks with "allow everything" turned on.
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
	 * Empty by design (plan step C4): a deny class nobody is born with. The key is documented in
	 * `config.json` (repo root) and is **config-only** — the dialog never writes it, and neither does
	 * `grants.ts` — because a rule that blocks past "allow everything" has to be human-authored.
	 */
	hardDeny: [],
	guard: DEFAULT_GUARD_CONFIG,
	loop: DEFAULT_LOOP_CONFIG,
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
 * A `gate` block as one config file wrote it: every scalar optional, and `guard` partial for the same reason
 * — a file that names one guard knob must not be read as having restated the other eight.
 */
export type PartialGateConfig = Partial<Omit<GateConfig, "guard" | "loop">> & { guard?: Partial<GuardConfig>; loop?: Partial<LoopConfig> };

export interface ParsedGateConfig {
	config: PartialGateConfig;
	entries: PermissionEntry[];
	grants: { global: GrantRule[]; project: GrantRule[] };
	hardDeny: HardDenyRule[];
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

	if (raw === undefined || raw === null) return { config, entries: [], grants, hardDeny: [], errors };
	const wrapped = isRecord(raw) && "gate" in raw ? raw.gate : raw;
	if (wrapped === undefined || wrapped === null) return { config, entries: [], grants, hardDeny: [], errors };
	if (typeof wrapped !== "object" || Array.isArray(wrapped)) {
		errors.push(`${where}: "gate" must be an object`);
		return { config, entries: [], grants, hardDeny: [], errors };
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

	const hardDeny = doc.hardDeny === undefined ? [] : parseHardDenyList(doc.hardDeny, `${where}: gate.hardDeny`, errors);
	if (doc.hardDeny !== undefined) config.hardDeny = hardDeny;
	if (doc.guard !== undefined) config.guard = parseGuardConfig(doc.guard, `${where}: gate.guard`, errors);
	if (doc.loop !== undefined) config.loop = parseLoopConfig(doc.loop, `${where}: gate.loop`, errors);

	return { config, entries, grants, hardDeny, errors };
}

/**
 * Parse one `gate.hardDeny` array — same style as {@link parseGrantList}: a bad entry costs only itself.
 *
 * There is no `action` to validate because there is only one action here. An entry that names no
 * surface is kept as `"*"`: "never let this host through" is the sentence a human actually writes.
 */
export function parseHardDenyList(raw: unknown, where: string, errors: string[]): HardDenyRule[] {
	if (!Array.isArray(raw)) {
		errors.push(`${where} must be an array, ignored`);
		return [];
	}
	const out: HardDenyRule[] = [];
	raw.forEach((item, i) => {
		if (!isRecord(item) || typeof item.pattern !== "string" || !item.pattern.trim()) {
			errors.push(`${where}[${i}] must be {surface?, pattern, reason?} with a non-empty pattern, ignored`);
			return;
		}
		if (item.surface !== undefined && typeof item.surface !== "string") {
			errors.push(`${where}[${i}].surface must be a surface name, ignored`);
			return;
		}
		if (item.reason !== undefined && typeof item.reason !== "string") {
			errors.push(`${where}[${i}].reason must be a string, ignored`);
			return;
		}
		if (item.message !== undefined && typeof item.message !== "string") {
			errors.push(`${where}[${i}].message must be a string, ignored`);
			return;
		}
		if (checkedPattern(item.pattern, `${where}[${i}].pattern`, errors) === undefined) return;
		// `message` is the permission-rule spelling of the same advice, and a typo here would otherwise
		// leave a rule that blocks in silence.
		const reason = trimmed(item.reason) ?? trimmed(item.message);
		out.push({
			surface: trimmed(item.surface) ?? "*",
			pattern: item.pattern,
			...(reason !== undefined ? { reason } : {}),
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
		out.push({ surface: item.surface, pattern: item.pattern, ...parsed });
	});
	return out;
}
