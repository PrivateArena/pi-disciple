/**
 * Surface-aware rule matching: which rule of which scope wins for one value of one surface
 * (plan step 6, split out of `policy.ts`).
 */

import { wildcardMatch } from "../pattern/glob.ts";
import { refines } from "../pattern/rule-shape.ts";
import { pathPatternMatches } from "../pattern/path-spellings.ts";
import { compoundPatternParts, matchesSegmentPattern } from "../pattern/compound-patterns.ts";
import { hostDomainMatches } from "../network.ts";
import { type Policy, type Rule, SPECIFICITY, isNetworkSurface } from "./call-decision.ts";

// ---------------------------------------------------------------------------

export function patternMatches(surface: string, pattern: string, value: string, segments?: readonly string[]): boolean {
	if (pattern === "*") return true;
	// A chained pattern (only ever offered for shell surfaces) describes the whole call, not one part.
	if (segments) {
		const parts = compoundPatternParts(pattern);
		if (parts) return matchesSegmentPattern(parts, segments);
	}
	// A host is matched as a *domain*, not as a spelling: `aliyuncs.com` has to cover `oss.aliyuncs.com`,
	// which no glob the human would write says and which `wildcardMatch` would answer by substring.
	if (isNetworkSurface(surface)) return hostDomainMatches(pattern, value);
	if (surface === "path" || surface === "external_directory") return pathPatternMatches(pattern, value);
	return wildcardMatch(pattern, value);
}

/**
 * Which class of rule a fact ends on: the tool-name wildcard is a default, a class-wide rule is a
 * statement about a whole surface, and everything else is about a named class of calls or locations.
 */
export function ruleClass(rule: Rule): number {
	if (rule.surface === "*") return SPECIFICITY.generic;
	return rule.pattern === "*" ? SPECIFICITY.classWide : SPECIFICITY.scoped;
}

/**
 * The winning rule for one fact, walking the ladder in order.
 *
 * Two things decide it, and both are the documented behaviour of the gate:
 *
 * - a rule on the fact's own surface answers for it; the `permission["*"]` tool-name wildcard is the
 *   DEFAULT for tools nobody configured and must never silence `path` / `external_directory`;
 * - among those rules, **the last one that matches wins** — that is the ladder (`builtin → global →
 *   project → grants`, and file order inside a scope). It is what lets a project override a global
 *   default, and an exception sit under the rule it excepts (`"*.env": "deny"`, then
 *   `"*.env.example": "allow"`).
 *
 * One thing holds that order back: across LAYERS, a rule may not release a `deny` unless it is a
 * written-down exception to it ({@link refines}). A grant is appended by a click taken with the dialog on
 * screen and the rule file not, and "Allow `find *` for this project" must not disarm the
 * `find / *` deny somebody typed while reading it. Inside ONE layer the author had both lines
 * in front of them, and the later one is theirs.
 *
 * `ask` is not protected, on purpose: "a project or session `allow` overrides a global `ask`" is the
 * mechanism the plan documents, and a question a human answers is not a rule anyone leaned on.
 */
export function matchRule(surface: string, value: string, policy: Policy, isToolSurface: boolean, segments?: readonly string[]): Rule | undefined {
	let named: Rule | undefined;
	let generic: Rule | undefined;
	for (const rule of policy.rules) {
		// permission["*"] is the tool-name wildcard: it may answer a tool's own surface, never a location.
		if (rule.surface !== surface && !(rule.surface === "*" && isToolSurface)) continue;
		if (!patternMatches(surface, rule.pattern, value, segments)) continue;
		if (rule.surface !== surface) {
			generic = rule;
			continue;
		}
		named = releasesDeny(rule, named) ? rule : named;
	}
	return named ?? generic;
}

/** True when the later rule takes the fact from the one written before it. */
function releasesDeny(challenger: Rule, incumbent: Rule | undefined): boolean {
	if (incumbent === undefined) return true;
	if (incumbent.action !== "deny" || challenger.action === "deny") return true;
	// One file, one author, both lines on screen: the later rule is the exception they meant to write.
	if (incumbent.scope === challenger.scope) return true;
	return refines(challenger.pattern, incumbent.pattern);
}

/** {@link matchRule} plus how specifically the winning rule talks about this value. */
export function matchFact(surface: string, value: string, policy: Policy, isToolSurface: boolean, segments?: readonly string[]): { rule?: Rule; specificity: number } {
	const rule = matchRule(surface, value, policy, isToolSurface, segments);
	if (!rule) return { specificity: SPECIFICITY.fallback };
	return { rule, specificity: ruleClass(rule) };
}
