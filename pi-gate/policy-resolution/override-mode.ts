/**
 * The layer above the precedence ladder: "allow everything" mode and the `gate.deny` list a mode cannot
 * swallow (plan step 7, split out of `policy.ts`).
 */

import type { Policy, Rule } from "./call-decision.ts";
import { type Facts, isShellTool } from "../inspect.ts";
import { patternMatches } from "./surface-matching.ts";

/**
 * "Allow everything" mode. `until === null` runs until the session ends; a timestamp closes the window
 * then.
 *
 * It is absolute: while it is active no `tool_call` reaches the dialog — not a protected path, not
 * pi's own config, not a config file too broken to parse. That is the point: it is chosen by a human
 * who is about to walk away (an overnight run), and a switch that keeps asking is not a switch.
 * Floors stay as *labels* on a decision, so an audit log still says why a call looked unusual.
 *
 * Two things still hold, and neither can produce a dialog: a `deny` rule blocks (an explicit
 * instruction outranks a mode), and the mode is never inferable from config or from the model.
 */
export interface AllowAll {
	until: number | null;
}

/** Length of the "Allow everything for 5 minutes" window. */
export const ALLOW_ALL_WINDOW_MS = 5 * 60 * 1000;

/** The same window in the unit the human is told it in. */
export const ALLOW_ALL_WINDOW_MINUTES = Math.round(ALLOW_ALL_WINDOW_MS / 60_000);

/**
 * The `gate.deny` check: the one deny the "allow everything" mode cannot swallow.
 *
 * It looks at **everything** the call touches — every fact value on every surface, every path spelling,
 * every host — because the thing a human wrote a locked deny about is a thing, not a surface: a host
 * appears as a `network` fact, inside a `bash` segment and inside a `curl` argument rendering, and a rule
 * that only checked the surface it was keyed to would miss the call that spells it differently. Surface
 * filtering is by {@link patternMatches} semantics, so a `path` rule uses the path matcher, a `network`
 * rule the domain matcher, and a shell segment still matches a chained pattern segment by segment.
 *
 * A shell-surface rule is probed against the command's **shape** ( {@link Facts.argvs} ), not its raw text:
 * the words the shell passes on — comments, heredoc prose, and printed strings out; interpreter code strings
 * and command substitutions in. A deny about what a call *does* must answer to what will *run*: a report
 * that mentions `rm -rf /` is prose, and `sh -c 'rm -rf /'` is a deletion.
 *
 * That cross-surface probe is the whole reason this list is not just more `gate.permission` rules: the
 * ladder answers one fact at a time, and "never this thing, however it is spelled" is one rule here.
 *
 * First match wins, and the offending value comes back so the block text can name what tripped.
 */
export function matchLockedRule(facts: Facts, policy: Policy): { rule: Rule; value: string } | undefined {
	if (policy.locked.length === 0) return undefined;
	const shell = isShellTool(facts.toolName);
	// A shell segment answers a locked rule as its shape; a tool that reports no shapes keeps answering as
	// its text, so a fact source without the argv field behaves exactly as before it existed.
	const useShapes = shell && facts.argvs.length > 0;
	const probes: Array<{ surface: string; value: string; segments?: readonly string[] }> = [];
	for (const [surface, values] of facts.surfaces) {
		if (useShapes && surface === facts.toolName) {
			for (const shape of facts.argvs) probes.push({ surface, value: shape, segments: facts.argvs });
			continue;
		}
		const segments = shell && surface === facts.toolName ? values : undefined;
		for (const value of values) probes.push({ surface, value, ...(segments ? { segments } : {}) });
	}
	for (const spelling of facts.paths) probes.push({ surface: "path", value: spelling });
	for (const rule of policy.locked) {
		for (const probe of probes) {
			if (rule.surface !== "*" && rule.surface !== probe.surface && rule.surface !== facts.toolName) continue;
			if (patternMatches(probe.surface, rule.pattern, probe.value, probe.segments)) return { rule, value: probe.value };
		}
	}
	return undefined;
}

export function allowAllActive(allowAll: AllowAll | undefined, now: number): boolean {
	if (!allowAll) return false;
	return allowAll.until === null || now < allowAll.until;
}
