/**
 * The `delegation` system prompt section (opt-out with `subagent.delegationPrompt`).
 *
 * Why this file exists: a tool's own `description` is the only place the *reason* to call it can live,
 * and pi renders `promptGuidelines` as two flat bullets at the tail of `<rules>` next to the bash and read
 * tool's bullets. That is enough to tell a model *what* the tool is and never enough to make it reach for
 * the tool, which is why a blocking subagent tool goes unused while the model reads forty files inline.
 * pi renders a registered section as its own `<delegation>` block, so the *policy* — when to hand work to a
 * child, and what a child needs to be useful — gets stated where it is actually weighed.
 *
 * Pure string building; `index.ts` decides whether to inject it.
 */

import { MAX_LISTED_ROLES, ROLES, isWritableRole, type RoleId, type RoleTable } from "./roles.ts";

/** Section name in pi's structured system prompt (`^[a-z][a-z0-9_-]*$`). */
export const DELEGATION_SECTION = "delegation";

/**
 * Rough ceiling for the section, asserted in tests: it is sent on every run that delegates. It was 260 up to the
 * hand-off line, which is the section's cheapest sentence — twenty-odd words per run against a report re-typed
 * into a `task` at parent output prices, every hop. The `cut` line joined it at 301 for the same arithmetic: one
 * delegation's whole report is on the other side of a parent that cannot tell an answer from half of one. The
 * file-handoff line joined it at 339 — 38 words, the price of never re-typing a brief. Inline, a long brief is
 * paid for at parent output prices on every retry, and a call the harness refuses for malformed JSON is paid for
 * twice more: `pi-ai` answers it with `Received arguments:` and the model's own text whole, and that text IS the
 * tool result. A path costs nothing to resend. The promoted plan and verify role lines joined it at 367.
 */
export const DELEGATION_WORD_BUDGET = 380;

export interface DelegationPromptInput {
	/** The role an unnamed call gets, from config, so the section never contradicts the tool. */
	defaultRole: RoleId;
	/** The effective table, so a role added under `subagent.roles` is described to the model too. */
	roles?: RoleTable;
	/** `subagent.parallel` as the config settled it: one line turns "one at a time" into the multi-call rule. */
	parallel?: { enabled: boolean; maxConcurrent: number };
}

/** One line per role, named the way the tool accepts them. */
function roleLines(defaultRole: RoleId, roles: RoleTable): string[] {
	const names = Object.keys(roles).filter((name) => roles[name].description);
	const listed = names.slice(0, MAX_LISTED_ROLES); // the word budget is a real limit, and an unnamed role is unhelpful to list
	const lines = listed.map((name) => {
		const role = roles[name];
		// The same rule the parallel admission uses: a role is writable when its tools say so, not only when
		// they say `"*"` — a hand-made role naming `edit` can write too, and the concurrency line says so.
		const tools = isWritableRole(role) ? "may edit" : "reads only";
		return `- ${name}: ${role.description.toLowerCase()} (${tools})${name === defaultRole ? " — what an unnamed call gets" : ""}`;
	});
	if (names.length > listed.length) lines.push(`- ${names.length - listed.length} more role(s) defined by the config: ${names.slice(MAX_LISTED_ROLES).join(", ")}`);
	return lines;
}

export function buildDelegationSection({ defaultRole, roles = ROLES, parallel }: DelegationPromptInput): string {
	const concurrencyLine = parallel?.enabled
		// The multi-call rule, in one line: how to fan out, and the one conflict the harness will not absorb —
		// two children writing. A call past the cap or the writable rule is refused, and this is where the model
		// learns that before it pays for the call.
		? `- the call blocks; up to ${parallel.maxConcurrent} children run together when you issue several \`subagent\` calls in ONE message — all of them read-only roles, or exactly one writable role with the rest read-only; a call past the cap or a second writable child is refused, not queued; the child's own calls go through this session's permission checks;`
		: "- the call blocks, and one runs at a time; the child's own calls go through this session's permission checks;";
	return [
		"Delegate the work you would otherwise do by filling your own context.",
		"Reach for `subagent` when:",
		"- the answer needs more than about three reads or greps — \"how does X work\", \"who calls Y\", a directory you have not seen;",
		"- only a verdict matters, from bulky output — a test suite, a build, a long log, git history, a dependency tree;",
		"- a bounded change can be described completely: name the files, the constraints and how to verify it, then review what it reports;",
		"- the work deserves a second opinion: a plan, the diff you just wrote, a conclusion you are not certain of.",
		"Only a child's final report enters your context, never its searching. A wrong delegation costs one report; reading forty files costs the rest of the session.",
		"Do not delegate a single read or edit you can do yourself, work the user asked to watch, or the answer you give the user.",
		"To make a child useful:",
		"- it sees none of this conversation, so put every path, symbol, command and constraint in `task`;",
		// The long-brief rule. Inline, a brief is re-typed at parent output prices on every retry, and a call the
		// harness refuses for malformed JSON is re-typed *and* read back: the error the model gets carries its own
		// arguments whole. Handed over as a path, the same failure costs one short call.
		"- a brief you would not want to retype is a file, not a string: write it to `/tmp/prompt-<topic>.md`, then make `task` say \"read /tmp/prompt-<topic>.md and follow it\" — reusable, editable, and a refused call costs a path;",
		"- say what to report back: file:line, a verdict plus evidence, the exact changes made;",
		// The hand-off rule, and the reason every run prints a report path: the alternative is the parent typing one
		// child's words into the next child's task, which is parent output tokens per hop and a second, worse copy of
		// a report the session already holds.
		"- a previous child's report is a path, not a paragraph: hand over its result's `report:` line, never re-typed text;",
		// A child's provider can end its stream mid-sentence and call it a clean stop, and the harness says so with a
		// `cut` label and a quoted seam. Without this line the parent's only move is to read half a report and hope.
		"- a `cut` report stopped mid-thought, not mid-task: hand its path and its quoted seam to a child and ask for the rest;",
		concurrencyLine,
		"- roles:",
		...roleLines(defaultRole, roles).map((line) => `  ${line}`),
	].join("\n");
}

/** Word count of the section, for the budget test. */
export function delegationSectionWords(section: string): number {
	return section.split(/\s+/).filter(Boolean).length;
}
