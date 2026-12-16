/**
 * The gate's shared vocabulary: actions, scopes, the shape of a rule, and the two reader predicates
 * every other config module needs (plan step 2, split out of `schema.ts`).
 *
 * A leaf module — it imports nothing, so the whole config contract can sit on top of it.
 */

export type Action = "allow" | "ask" | "deny";

/** Precedence order, lowest first: a later layer breaks a tie between rules that name the same amount. */
export type Scope =
	| "builtin"
	| "global"
	| "project"
	| "grants.global"
	| "grants.project"
	| "grants.session";

export const SCOPE_PRECEDENCE: readonly Scope[] = [
	"builtin",
	"global",
	"project",
	"grants.global",
	"grants.project",
	"grants.session",
];

/** `deny > ask > allow`, used when combining the facts of one call (most restrictive wins). */
export const ACTION_SEVERITY: Record<Action, number> = { allow: 0, ask: 1, deny: 2 };

export function isAction(value: unknown): value is Action {
	return value === "allow" || value === "ask" || value === "deny";
}

/** True when a `gate.permission` map value is the `{ action, … }` object form rather than a bare action. */
export function isRuleOptions(value: unknown): value is PermissionRuleOptions {
	return typeof value === "object" && value !== null && !Array.isArray(value) && isAction((value as PermissionRuleOptions).action);
}

export function mostRestrictive(a: Action, b: Action): Action {
	return ACTION_SEVERITY[a] >= ACTION_SEVERITY[b] ? a : b;
}

/**
 * The object form of one `gate.permission` map value: the action, plus the sentence the human wants the
 * model to read when that rule speaks. `{ "action": "deny", "message": "…" }`.
 *
 * `reason` is accepted as an alias for `message` (the `gate.deny` spelling) because a rule that silently
 * drops the advice the author wrote is the failure this whole field exists to avoid.
 */
export interface PermissionRuleOptions {
	action: Action;
	message?: string;
}

/** One value of a `gate.permission` pattern map: `"deny"` or `{ action, message }`. */
export type PermissionValue = Action | PermissionRuleOptions;

/**
 * One rule the gate knows how to answer a fact with, wherever it was written:
 * a `gate.permission` entry, a `gate.grants` entry, or a `gate.deny` entry (whose `action` is always
 * `"deny"`). One shape for all three, because all three are matched by the same matcher, carry the same
 * advice, and end up in the same block text; what separates them is only *where* they are evaluated from.
 */
export interface PermissionEntry {
	surface: string;
	/** `"*"` for the shorthand string form (`"read": "allow"`). */
	pattern: string;
	action: Action;
	/**
	 * Model-facing advice written next to the rule (`{ "action": …, "message": … }`).
	 *
	 * Its position follows the action it belongs to: on a `deny` it IS the block text the model reads, and
	 * on a rule that let the call run it rides the tool result as a note. One field, one reader — the human
	 * reads the dialog, which already shows the rule.
	 */
	message?: string;
}

/** A persisted grant: `gate.grants.global` / `gate.grants.project` in a config file. */
export interface GrantRule {
	surface: string;
	pattern: string;
	action: Action;
	/** Same meaning and same placement as {@link PermissionEntry.message}. */
	message?: string;
}

/** A `==`-prefixed key is documentation in this file, so no layer of the gate may read it as config. */
export function isDocKey(key: string): boolean {
	return key.startsWith("==");
}

export function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
