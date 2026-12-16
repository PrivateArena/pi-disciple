/**
 * What the *shape* of a rule says about it, independent of the surface it is written for
 * (plan step 3, split out of `match.ts`).
 */

import { expandHome } from "./glob.ts";
import { isRegexPattern } from "./regex-dialect.ts";

/** Where a glob starts guessing. */
const GLOB_METACHAR = /[*?]/;
/** Where a regular expression starts guessing (alternation, classes, quantifiers, anchors). */
const REGEX_METACHAR = /[*+?\[\]{}()|.^$]/;
/** The same two, global, for stripping every guess out of a pattern's text. */
const GLOB_NOISE_G = /[*?]/g;
const REGEX_NOISE_G = /[*+?\[\]{}()|.^$\\]/g;

/**
 * What a rule says before it starts guessing: the literal characters up to its first wildcard
 * (`find / *` says 7, `find *` says 5, `*.env` says 0). For a `re:` rule, up to its first metacharacter,
 * so `re:^find / ` says 7 and `re:(find|du) / ` says nothing.
 *
 * Used only by {@link refines}, never as a ranking on its own: a leading-wildcard rule (`*.env`,
 * `*id_rsa*`) says nothing here and is still the most specific thing on earth about `/repo/.env`. Two
 * rules with prefixes that do not contain each other are talking about different shapes and no character
 * count may say which one wins.
 *
 * `~` is expanded first, because spelling out the home directory is literal text the author chose.
 */
export function literalPrefix(pattern: string): number {
	const source = patternSource(pattern);
	const found = (isRegexPattern(pattern) ? REGEX_METACHAR : GLOB_METACHAR).exec(source);
	return found === null ? source.length : found.index;
}

/** The literal characters a rule spells out before it starts guessing. */
function literalText(pattern: string): string {
	const source = patternSource(pattern);
	const found = (isRegexPattern(pattern) ? REGEX_METACHAR : GLOB_METACHAR).exec(source);
	return found === null ? source : source.slice(0, found.index);
}

/** Everything a rule spells out, with the wildcards taken out: the text it insists on being present. */
function literalContent(pattern: string): string {
	return patternSource(pattern).replace(isRegexPattern(pattern) ? REGEX_NOISE_G : GLOB_NOISE_G, "");
}

/** The pattern's text, with `re:` and an anchoring `^` removed, `~`/`$HOME` expanded. */
function patternSource(pattern: string): string {
	return isRegexPattern(pattern) ? pattern.slice(3).replace(/^\^/, "") : expandHome(pattern);
}

/**
 * True when `challenger` is a written-down EXCEPTION to `incumbent` — the only thing that lets a rule in a
 * later layer (a grant the dialog wrote, a project file) release a `deny` written in an earlier one.
 *
 * A deny says one of two things, and the exception has to speak the same language:
 *
 * - a rule that OPENS with literal text (`find /home/*`, `/repo/*`) is about everything below that head,
 *   so only a rule with the SAME head and a longer one is inside it: `find /home/me/proj/*` yes,
 *   `find *` no (it says less), `cat *` no (a different argument class entirely);
 * - a rule that opens with a wildcard (`*.env`, `*id_rsa*`, `re:.*evil\.com.*`) is about a SHAPE anywhere
 *   in the name, so an exception must still say all of that shape and more of it: `*.env.example` inside
 *   `*.env` yes, `~/.ssh/id_rsa.pub` inside `*id_rsa*` yes, `/repo/**` inside `*.env` NO — a folder grant
 *   is every other file in the tree, which is exactly the fail-open a secret deny exists to prevent.
 *
 * A pattern with no wildcard at all names one call and is the strongest exception there is. Everything
 * else has to be measured, and a click that wrote `find *` never measured anything: it never saw the deny.
 */
export function refines(challenger: string, incumbent: string): boolean {
	if (!isRegexPattern(challenger) && !/[?*]/.test(challenger)) return true;
	if (literalPrefix(incumbent) > 0) {
		return literalPrefix(challenger) > literalPrefix(incumbent) && literalText(challenger).startsWith(literalText(incumbent));
	}
	const from = literalContent(incumbent);
	const to = literalContent(challenger);
	return from.length > 0 && to.length > from.length && to.includes(from);
}

/**
 * True when a rule's pattern *is* the value — the human named this exact call, not a class of calls.
 * That distinction is what makes a floor survivable: `npx vitest run` allowed by name is a decision,
 * `npx *` allowed is a shortcut over arbitrary code, and only the second one the floor must refuse.
 */
export function isExactRule(rule: { pattern: string }, value: string): boolean {
	if (rule.pattern === "*") return value === "*";
	return rule.pattern === value || expandHome(rule.pattern) === value;
}

/**
 * True when a rule names a specific class of things (`/secrets/*`, `git push *`) rather than a whole
 * surface (`"*"`, or the tool-name wildcard). A scoped rule is a decision about *this* location or
 * command class, which is what lets a folder grant answer an `external_directory` floor.
 */
export function isScopedRule(rule: { surface: string; pattern: string } | undefined): boolean {
	if (!rule) return false;
	return rule.surface !== "*" && rule.pattern !== "*" && rule.pattern !== "";
}
