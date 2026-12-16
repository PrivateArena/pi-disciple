/**
 * The one dialog the whole design hangs on (plan step 7).
 *
 * Standard `ctx.ui.select` + `ctx.ui.input` only, so every pi front-end (TUI, RPC/Pendant) renders
 * it. Text is shown in full — the human chooses on what they can see, and the option list scrolls.
 * Anything other than an explicit allow choice — Esc, dismiss, timeout, no UI — resolves to
 * `abort`: a timeout never grants permission (FM-11).
 *
 * Two choices chain one `ctx.ui.input` for a note: `abort_reason` blocks with it, `allow_reason` lets
 * the call run and hands the note to the agent on the tool result (`handle.ts` `attachNote`). So the
 * human can steer a running agent instead of only vetoing it.
 */

import type { ExtensionContext, ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { ALLOW_ALL_WINDOW_MINUTES } from "./policy-resolution/override-mode.ts";
import type { Decision, GrantOffer } from "./policy-resolution/call-decision.ts";
import { getGlobalConfigFile } from "./config-file.ts";
import { codeSpan, displaySnippet, shorten } from "./render/text.ts";

export type Choice = "once" | "allow_reason" | "session" | "project" | "global" | "abort" | "abort_reason" | "all_session" | "all_timed";

/** Index-aligned with {@link optionLabels}. */
export const CHOICES: readonly Choice[] = ["once", "allow_reason", "session", "project", "global", "abort", "abort_reason", "all_session", "all_timed"];


/**
 * Option labels stay single-line (displaySnippet) and long enough to identify the rule; the whole rule
 * is repeated verbatim in the title (`rule:` line), so nothing is only ever available in cut form.
 */
const LABEL_PATTERN_CHARS = 200;

/** The rule a choice would write, as the human reads it: single line, code-wrapped, full text in {@link ruleLine}. */
function grantSummary(offer: Decision["grant"]): string {
	return codeSpan(shorten(displaySnippet(offer?.label ?? "*"), LABEL_PATTERN_CHARS));
}

/** The whole rule, verbatim and uncapped — what the grant scopes really write, surface by surface. */
function ruleLine(decision: Decision): string {
	const grant = decision.grant;
	const patterns = grant?.patterns;
	if (!patterns?.length) return "";
	const surfaces = [grant!.surface, ...(grant!.alsoSurfaces ?? [])];
	const body = (surface: string) =>
		(grant!.surfacePatterns?.[surface] ?? patterns).map((pattern) => codeSpan(displaySnippet(pattern))).join("  ");
	if (surfaces.length === 1) return `\nrule: ${body(surfaces[0]!)}`;
	return `\nrule: ${surfaces.map((surface) => `${body(surface)} (on ${codeSpan(surface)})`).join("  \u00b7  ")}`;
}

export function optionLabels(decision: Decision, cwd: string): string[] {
	const grant = grantSummary(decision.grant);
	return [
		"Allow once",
		"Allow with reason…",
		`Allow ${grant} for this session`,
		`Allow ${grant} for this project (${cwd})`,
		`Allow ${grant} for all projects`,
		"Abort",
		"Abort with reason…",
		"Allow everything for this session",
		`Allow everything for ${ALLOW_ALL_WINDOW_MINUTES} minutes`,
	];
}

export function dialogTitle(decision: Decision, sub?: { role: string; task: string }, note?: string): string {
	const { facts } = decision;
	const floors = decision.floors.length ? ` [floor: ${decision.floors.join(", ")}]` : "";
	const origin = sub ? `\nfrom subagent(${sub.role}): ${displaySnippet(sub.task)}` : "";
	const banner = note ? `\n${note}` : "";
	// One call can raise two questions (what it does / where it goes); say which one is being answered, so
	// a second dialog is never mistaken for the first one coming back unanswered.
	const question =
		decision.question && decision.question.total > 1 ? ` \u2014 question ${decision.question.index} of ${decision.question.total}` : "";
	const heading =
		decision.stage === "location" ? `${facts.toolName} \u00b7 location` : decision.stage === "network" ? `${facts.toolName} \u00b7 network` : facts.toolName;
	// A protected location has no grantable rule of its own (its answer is the exact command, which the
	// command question already offered), and a dialog must not imply one that is not there.
	const closable = decision.grant || decision.action !== "ask" ? "" : "\nno rule can close this question \u2014 \"Allow once\" lets this call through";
	return `pi-gate: ${heading}${question} \u2014 ${codeSpan(displaySnippet(facts.preview))}${floors}${origin}${banner}${adviceLine(decision)}${ruleLine(decision)}${closable}\n${surfaceSummary(decision)}`;
}

/**
 * The advice the author of the rule that is asking wrote for their own future reference, shown to the
 * human at the moment they answer for it. Silent unless a rule that decided this call carries a message.
 */
function adviceLine(decision: Decision): string {
	const advice = decision.matched?.message ?? decision.checks.find((check) => check.rule?.message)?.rule?.message;
	return advice ? `\nadvice: ${displaySnippet(advice)}` : "";
}

function surfaceSummary(decision: Decision): string {
	return decision.checks
		.filter((check) => check.surface !== decision.facts.toolName)
		.map((check) => `${check.surface}: ${codeSpan(displaySnippet(check.value))} = ${check.action}${check.floor ? ` (${check.floor})` : ""}`)
		.join("\n");
}

export interface AskResult {
	choice: Choice;
	/** Verbatim human instruction when `choice === "abort_reason"` or `choice === "allow_reason"`. */
	reason?: string;
}

/**
 * Model-facing text for a call that does not run.
 *
 * One or two short markdown lines: the decision, and the human's words when there are any. No config
 * syntax (a JSON snippet in a tool result invites the model to edit config it was not asked to edit)
 * and no prohibitions — an instruction not to retry reads as a challenge to a determined agent, and the
 * dialog is not going to re-approve the call either way. The fix belongs to the human, and `no_ui` is
 * the only case where the model is the one who can carry it out (FM-12).
 */
export function blockReason(decision: Decision, kind: "policy_deny" | "hard_deny" | "user_abort" | "no_ui", instruction?: string): string {
	const { facts, matched } = decision;
	if (kind === "user_abort") {
		return instruction
			? `Blocked by user with note: ${instruction}`
			: `Blocked by user: ${codeSpan(displaySnippet(facts.preview))}`;
	}
	// A hardDeny is not a policy default and not something the model can talk its way through: it names
	// the pattern and the human's reason, because the only useful answer to "why was this blocked" is the
	// sentence the person who blocked it wrote.
	if (kind === "hard_deny") {
		// The cause line comes fully composed from `hardDenyCause`, with the author's own sentence first:
		// this layer does not know which fact tripped, and a reason written by a human should not be
		// buried under a generic opener the model cannot act on.
		return instruction ?? `Blocked by a hardDeny rule: ${codeSpan(displaySnippet(facts.preview))} matches a deny that allow-everything cannot override.`;
	}
	if (kind === "no_ui") {
		const offers = neededOffers(decision);
		const fix = [...new Set(offers.flatMap((offer) => offer.patterns))].map((pattern) => codeSpan(pattern)).join(" and ") || codeSpan("*");
		const sections = [...new Set(offers.flatMap((offer) => [offer.surface, ...(offer.alsoSurfaces ?? [])]))].map((surface) => codeSpan(surface));
		const where = sections.length > 1 ? `${sections.slice(0, -1).join(", ")} and ${sections.at(-1)} sections` : `${sections[0] ?? codeSpan(facts.toolName)} section`;
		return (
			`Blocked: ${facts.toolName} ${codeSpan(displaySnippet(facts.preview))} needs approval and this session has no UI.\n` +
			`Allow it by adding ${fix} = allow to the ${where} of ${getGlobalConfigFile()}, or run pi interactively.`
		);
	}
	const rule = matched ? ` (${matched.surface} ${codeSpan(matched.pattern)} = deny, ${matched.scope})` : "";
	const advice = kind === "policy_deny" ? denyAdvice(decision) : undefined;
	return advice ? `${advice}${rule}` : `Blocked by policy${rule}`;
}

/**
 * The advice a `deny` rule carries, in the order a model can use it: the sentence written on the rule that
 * actually decided the call, then the first deny of this decision that has one at all.
 *
 * "Blocked by policy" cannot tell a filesystem-wide scan from a secret file, and a model that cannot tell
 * them apart guesses at the reason and re-offers the call in another spelling.
 */
function denyAdvice(decision: Decision): string | undefined {
	const matched = decision.matched;
	if (matched?.action === "deny" && matched.message) return matched.message;
	return decision.checks.find((check) => check.action === "deny" && check.rule?.message)?.rule?.message;
}

/**
 * The rules a headless run would need in its config file — one per question the call raises. The merged
 * decision's own `grant` is not enough here: allowing the command is only half the fix for a call that
 * also reaches outside the workspace.
 */
function neededOffers(decision: Decision): GrantOffer[] {
	const fromStages = (decision.stages ?? [])
		.filter((entry) => entry.action === "ask" && entry.grant)
		.map((entry) => entry.grant!);
	if (fromStages.length > 0) return fromStages;
	return decision.grant ? [decision.grant] : [];
}

/** Input prompts, one per note-taking choice. */
function notePrompt(choice: Choice): string {
	return choice === "abort_reason" ? "What should the agent do instead?" : "Anything the agent should know while it runs?";
}

/** Injectable so tests never need a TTY. */
export interface AskIO {
	select: ExtensionUIContext["select"];
	input: ExtensionUIContext["input"];
}

export async function ask(
	ctx: Pick<ExtensionContext, "ui">,
	decision: Decision,
	options: { cwd: string; signal?: AbortSignal; timeoutMs?: number; sub?: { role: string; task: string }; io?: AskIO; note?: string },
): Promise<AskResult> {
	const ui = options.io ?? { select: ctx.ui.select.bind(ctx.ui), input: ctx.ui.input.bind(ctx.ui) };
	const labels = optionLabels(decision, options.cwd);
	const picked = await ui.select(dialogTitle(decision, options.sub, options.note), [...labels], {
		signal: options.signal,
		timeout: options.timeoutMs && options.timeoutMs > 0 ? options.timeoutMs : undefined,
	});
	const index = picked === undefined ? -1 : labels.indexOf(picked);
	if (index < 0) return { choice: "abort" };
	const choice = CHOICES[index]!;
	if (choice !== "abort_reason" && choice !== "allow_reason") return { choice };

	const typed = await ui.input(notePrompt(choice), undefined, { signal: options.signal });
	const reason = typed?.trim();
	// Esc on the note means "I changed my mind", so it never grants (FM-11). Enter on empty text means
	// the choice itself stands, without a note.
	if (reason === undefined) return { choice: "abort" };
	if (!reason) return { choice: choice === "abort_reason" ? "abort" : "once" };
	return { choice, reason };
}
