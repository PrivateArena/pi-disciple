/**
 * The human's own reporting rules for a child (`subagent.reportPromptTemplate`), turned into the one context file a
 * child is given.
 *
 * Why config text and not a side file: what a good report looks like is the project's business, not ours, and it is
 * already the case that a person who wants a child to answer differently writes it into the `task` of every call —
 * parent *output* tokens, paid again per delegation, squatting in the parent's context forever. A few lines beside
 * the keys that decide what else a child is moves the same text to child *input* tokens the parent never pays, and
 * they are as live as a file ever was: `config-file.ts::loadSubagentLimits` runs on every call and busts its cache
 * on the file's mtime, so an edit lands on the next child. The value may be one string or a list of them, which the
 * config readers settle to lines (`pi-gate/config-contract/subagent-section.ts`), so this module only says what
 * that text is worth and where it came from.
 *
 * It travels as the child's one *context file* (`child.ts::makeNullLoader`), not as a skill: the child's loader
 * answers `skills: []` on purpose — no extensions, no discovery. Note what that costs, because it is the one thing
 * a person writing these rules can get wrong: pi renders a context file into the system prompt of *every* request
 * the child makes, so the rules are paid once per child turn rather than once per run. They are a rules document and
 * not a manual, and `/subagentc limits` prints their size.
 */

/** The config key these rules come from, which is also what a child is told they came from. */
export const REPORT_PROMPT_KEY = "subagent.reportPromptTemplate";

export interface ReportPrompt {
	/** Where the rules came from, in a spelling the child can quote back: `<config file>#subagent.reportPromptTemplate`. */
	path: string;
	content: string;
}

/** The provenance a child sees for its reporting rules — the config file that carries them, or the key alone. */
function reportPromptPath(origin?: string): string {
	return origin ? `${origin}#${REPORT_PROMPT_KEY}` : REPORT_PROMPT_KEY;
}

/**
 * The config's report-rules lines as a context file, or `undefined` when the key is absent or says nothing. No
 * length is refused here: a person who pastes a manual into the config is making a decision they can see the price
 * of in `/subagentc limits`, and the alternative — sending nothing quietly while they believe the child has rules —
 * is the failure this module used to have.
 */
export function buildReportPrompt(lines: string[] | undefined, origin?: string): ReportPrompt | undefined {
	const content = (lines ?? []).join("\n").trim();
	return content ? { path: reportPromptPath(origin), content } : undefined;
}
