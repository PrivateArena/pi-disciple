/**
 * ceiling.ts — the one-time "more rope?" dialog a spent budget can ask (the `maxTurns` / timeout ceiling).
 *
 * A child that runs out of turns used to have exactly one outcome: it got steered to conclude and the run came
 * back `INCOMPLETE (maxTurns)`. The budgets are per-role guesses, and a delegation that turns out bigger than
 * the role guessed is the normal case rather than the exception, so reaching a ceiling is now also a question for
 * the human who is watching: hand the run more turns and more minutes, or let it end as it always did.
 *
 * The rules are the gate's rules, because the risk is the same one:
 * - Only an explicit "Extend" choice extends. Esc, a dismissed or timed-out dialog, or no UI at all enforces the
 *   ceiling unchanged — a dialog nobody answered grants nothing (FM-11).
 * - One question per run, whatever it answered (`budget/ceiling-clock.ts` owns that rule). The extension is a favour,
 *   not a contract; a second dialog would be the same question the human has already answered, and a run that needs
 *   more than one is a run that was delegated the wrong size. A grant the human did not answer for — the standing
 *   session rung — is deliberately not that question, and leaves it unspent.
 * - The title stays short enough that the options are on screen (`ceilingTitle`). A delegation prompt is a
 *   paragraph; a dialog that scrolls its own buttons off the screen asks nothing — it just blocks the run.
 *
 * While the dialog is open the child keeps running: the SDK has no pause, and a human who takes a minute to
 * answer should not be billed for a stalled run — and a run the human means to extend is a run whose work is
 * worth continuing. The dialog's own timeout bounds that wait, and it must stay inside
 * `child.ts::CEILING_OFFER_HOLD_MS`, the window the hard ceiling is held for; a test asserts the relation.
 *
 * Two menus, one question, and one question per run. The run menu grants a rung for this run only. The session menu
 * (`CEILING_SESSION_MENU_LABEL`) additionally writes the rung into `budget/session-budget.ts`, which is the answer a
 * later run is given *without being asked* — that is the whole point of the second menu, because a human delegating
 * twenty children at one job should answer one question, not twenty.
 *
 * So the remembered rung is an answer given in advance, and it is bounded like one (see `budget/session-budget.ts`
 * for the store's own statement of the same three rules):
 * - **Once per run.** A broker hands it out at the first spent budget and never a second time in the same run.
 * - **On that run's own base.** The store keeps a rung, never a total; `budget/ceiling-clock.ts` starts each run at
 *   its role's figures, so every 40-turn child becomes 240 and none becomes 440. What one run was extended to is
 *   inherited by nobody — the arithmetic that made a 900-turn rung look like a permanent 940-turn ceiling.
 * - **Never past a question.** It is handed out only while this dialog could still have offered it, never where no
 *   human could have chosen it (`no_ui`), and it does not spend the run's own question: a run that outlives a
 *   standing grant is asked like any other, with that rung at the front of the ladder and marked as this run's only.
 *
 * Which is the shape the first version of this feature wanted and the first fix threw away with it: asking every
 * run did keep the control, and cost the convenience that made the session menu worth having.
 *
 * The rungs are the human's to write: `subagent.extendOptions` **replaces** the shipped ladder outright, and
 * `subagent.disableExtendTurns` drops rungs from whatever list results (`resolveExtensionSteps`). What is not
 * configurable is what a rung means — turns and minutes, handed out together — and the fact that only an explicit
 * choice grants anything.
 */

import type { ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import type { ExtendOption } from "../pi-gate/schema.ts";
import { MAX_EXTEND_OPTIONS } from "./config-contract/extend-options.ts";
import { formatDuration, roleDisplayName } from "./labels.ts";
import type { CeilingAnswer, CeilingAsk, CeilingAskHandler, CeilingGrant, CeilingReason } from "./budget/ceiling-vocabulary.ts";
import type { SessionBudget } from "./budget/session-budget.ts";

/** One rung of the ladder the human is offered: turns and minutes, always handed out together. */
export interface ExtensionStep {
	turns: number;
	minutes: number;
}

/**
 * The shipped extension ladder, used only when the config writes no `subagent.extendOptions` at all — a written
 * ladder replaces it ({@link resolveExtensionSteps}). The rungs are absolute additions, not multipliers of the
 * role's budget, so the same dialog means the same thing for a 10-turn `review` and a 200-turn custom role. Every
 * rung — a shipped one, or one the human wrote — stays inside the bounds `config-contract/extend-options.ts` names
 * (`EXTEND_TURNS_CEILING` turns, `ROLE_TIMEOUT_CEILING_MINUTES` minutes); what a run ends up with grows only by the
 * extensions a human actually accepted.
 */
export const EXTENSION_STEPS: readonly ExtensionStep[] = [
	{ turns: 20, minutes: 5 },
	{ turns: 40, minutes: 10 },
	{ turns: 60, minutes: 15 },
	{ turns: 100, minutes: 25 },
];

/**
 * The rungs a dialog may actually show. The question is pi's `select`, and a rung scrolled off the screen cannot
 * be chosen, so a ladder longer than {@link MAX_EXTEND_OPTIONS} keeps its largest rungs and the rest are never
 * offered — which is also why {@link ceilingPickFor} resolves against this list and not the config's: a rung
 * that was not shown must never be grantable by name. The config reader reports the surplus
 * (`config-file.ts::settleLadder`); this is the enforcement, so no caller can ask a question the cap exists to
 * prevent, whatever limits it was handed.
 */
export function offeredSteps(steps: readonly ExtensionStep[]): ExtensionStep[] {
	return steps.length <= MAX_EXTEND_OPTIONS ? [...steps] : [...steps].slice(-MAX_EXTEND_OPTIONS);
}

/** Copy of the shipped ladder, so no caller can write through into the exported constant. */
function shippedSteps(): ExtensionStep[] {
	return EXTENSION_STEPS.map((step) => ({ ...step }));
}

/**
 * The ladder this config offers: `subagent.extendOptions` **when it is written** — replacing the shipped rungs
 * outright, so what a human wrote is what the dialog shows, one rung per entry, nothing silently merged in — the
 * shipped ladder when it is not, then the turn counts named by `subagent.disableExtendTurns` dropped, and the
 * result sorted smallest-first so the dialog reads as a ladder. It is what the config says, before
 * {@link offeredSteps} trims it to what a dialog may show, and it may come back empty — a config that drops every
 * rung does — which is a mistake the config reader reports (`pi-subagent/config-file.ts::settleLadder`), not
 * something this function hides.
 */
export function resolveExtensionSteps(options?: readonly ExtendOption[], disabledTurns?: readonly number[]): ExtensionStep[] {
	const written = new Map<number, number>();
	for (const step of options?.length ? options : shippedSteps()) written.set(step.turns, step.minutes);
	// Two rungs of one `turns` count would be the same choice printed twice, and only the first could ever be
	// picked: last written wins, the way the rest of this file resolves a repeated key.
	const ladder = [...written].map(([turns, minutes]) => ({ turns, minutes }));
	const dropped = new Set(disabledTurns ?? []);
	return (dropped.size ? ladder.filter((step) => !dropped.has(step.turns)) : ladder).sort((a, b) => a.turns - b.turns);
}

/** First choice, so a stray Enter on an open dialog ends the run rather than paying for more of it. */
export const CEILING_REJECT_LABEL = "Reject — end the run and have it report now";

/** Which of the two menus the question is showing. */
export type CeilingMenu = "run" | "session";

/** Run menu: switch to the ladder whose choices are remembered for later runs' questions. */
export const CEILING_SESSION_MENU_LABEL = "Session budget — remember this rung for later runs ▸";

/** Session menu: switch back to rungs answered for this run only. */
export const CEILING_RUN_MENU_LABEL = "◂ Back to per-run choices";

/** Session menu, only while something is remembered: stop handing that rung out to later runs without asking. */
export const CEILING_SESSION_FORGET_LABEL = "Forget the remembered session budget — ask each run instead";

/** How long the question waits before it counts as unanswered. Never an extension (FM-11). */
export const CEILING_DIALOG_TIMEOUT_MS = 5 * 60_000;

export function extensionLabel(step: ExtensionStep): string {
	return `Extend by ${step.turns} turns / ${step.minutes} min`;
}

/** The same rung with what makes it a session choice: later runs are granted it without being asked. */
export function sessionExtensionLabel(step: ExtensionStep): string {
	return `${extensionLabel(step)} — remember it, and give later runs this rope without asking`;
}

/**
 * The rung a session remembers, when a run has to be asked anyway — because it outlived the standing grant, or
 * because the human refused one. The figures the human answered with last time, in the same words, with the one
 * thing that changed said out loud: it buys rope for *this* run and nothing else, and the store has already given
 * this run its free one. Marking the existing label instead of adding a duplicate keeps one rung at one index, so
 * {@link ceilingPickFor} has exactly one answer to read back.
 */
export function rememberedRungLabel(step: ExtensionStep): string {
	return `${extensionLabel(step)} — remembered, this run only`;
}

function isSameRung(a: ExtensionStep | CeilingGrant, b: ExtensionStep | CeilingGrant): boolean {
	return a.turns === b.turns && a.minutes === b.minutes;
}

/**
 * The rungs of the run menu, in the order it shows them: smallest-first, except that the session's remembered rung —
 * when this ladder still offers it — is moved to the front, so a human who is being asked after spending their old
 * answer can repeat it with one keystroke instead of hunting for it. `Reject` stays ahead of it in the menu itself: a
 * stray Enter must still end the run rather than pay for more of it.
 */
function runMenuRungs(steps: readonly ExtensionStep[], remembered?: CeilingGrant): ExtensionStep[] {
	const rungs = offeredSteps(steps);
	const at = remembered ? rungs.findIndex((step) => isSameRung(step, remembered)) : -1;
	return at <= 0 ? rungs : [rungs[at]!, ...rungs.slice(0, at), ...rungs.slice(at + 1)];
}

/**
 * The options of one menu, index-aligned with what {@link ceilingPickFor} reads back for the same ladder.
 * `remembered` is the session's rung (`budget/session-budget.ts`): it moves to the front of the run menu and says so,
 * and it is what earns the session menu its "forget this" row. It never adds an option that grants anything by
 * itself — the standing rung is spent by {@link createCeilingBroker} before a menu is ever drawn, not by a label.
 */
export function ceilingLabels(steps: readonly ExtensionStep[] = EXTENSION_STEPS, menu: CeilingMenu = "run", remembered?: CeilingGrant): string[] {
	if (menu === "session") {
		return [
			CEILING_RUN_MENU_LABEL,
			...(remembered ? [CEILING_SESSION_FORGET_LABEL] : []),
			...offeredSteps(steps).map(sessionExtensionLabel),
		];
	}
	const rungs = runMenuRungs(steps, remembered);
	const marked = remembered !== undefined && rungs.length > 0 && isSameRung(rungs[0]!, remembered);
	return [
		CEILING_REJECT_LABEL,
		...rungs.map((step, at) => (marked && at === 0 ? rememberedRungLabel(step) : extensionLabel(step))),
		CEILING_SESSION_MENU_LABEL,
	];
}

/** Which budget ran out, in the words the run itself uses. */
function ceilingFact(ask: CeilingAsk): string {
	return ask.reason === "maxTurns" ? `reached its limit of ${ask.maxTurns} turns` : `passed its ${ask.timeoutMinutes} minute budget`;
}

/**
 * The question, and nothing else: which role, which budget ran out, what the child has spent so far, and what
 * refusing costs. Deliberately **not** the task — a delegation prompt is the paragraph the human wrote, it is
 * on the tool card above and in the transcript, and only one child can run at a time (`run.ts`'s guard), so
 * the dialog can never be about an unnamed run. Printed here it would push `Reject` and the rungs off the
 * screen, which is the failure this dialog must not have: an unanswered question grants nothing (FM-11), so a
 * dialog whose options are invisible refuses its own run. Frontends that want the task can render it from
 * `ask.task`, which still carries it whole.
 *
 * Three lines whatever the menu, because the third line is the only thing that differs: the session menu says what
 * its choices do, since what happens to a later run is the whole reason that menu exists.
 */
export function ceilingTitle(ask: CeilingAsk, menu: CeilingMenu = "run"): string {
	const counters = [
		`turns: ${ask.turns}/${ask.maxTurns}`,
		`tool calls: ${ask.toolCalls}`,
		`elapsed: ${formatDuration(ask.elapsedMs)}`,
		ask.lastTool ? `last: ${ask.lastTool}` : "",
	]
		.filter(Boolean)
		.join("  ·  ");
	const note =
		menu === "session"
			? `session budget: a remembered rung is given to later runs without asking — /subagentc budget forgets it`
			: `one question per run: "Reject" ends it now and the child reports what it has`;
	return `pi-subagent: ${roleDisplayName(ask.role)} — ${ceilingFact(ask)}\n` + counters + `\n${note}`;
}

/** What the human's pick on a menu means: a decision, a menu switch, or both (a switch that also forgets). */
export interface CeilingPick {
	/** The decision this label carries, when the label was a decision. */
	answer?: CeilingAnswer;
	/** Show this menu instead — the label was a switch, not an answer. */
	menu?: CeilingMenu;
	/** Write the grant to the session budget (`budget/session-budget.ts`) as well as applying it now. */
	remember?: boolean;
	/** Take the remembered session budget away. */
	forget?: boolean;
}

/**
 * Read a label back as a decision, against the ladder, the menu and the remembered rung this run actually showed.
 * Anything unrecognised — including the reject label, a rung of some other ladder, and the session's rung *marked*
 * as such while nothing is remembered — rejects: the answer must name a rung that was offered, never a number a
 * frontend invented. Only a session-menu label writes the store.
 */
export function ceilingPickFor(
	picked: string | undefined,
	steps: readonly ExtensionStep[] = EXTENSION_STEPS,
	menu: CeilingMenu = "run",
	remembered?: CeilingGrant,
): CeilingPick {
	if (!picked) return { answer: { outcome: "dismissed" } };
	if (menu === "session") {
		if (picked === CEILING_RUN_MENU_LABEL) return { menu: "run" };
		// Reachable only when a remembered rung is no longer on the ladder (a config edited mid-session), which is
		// exactly when the human needs a way to stop being shown it.
		if (picked === CEILING_SESSION_FORGET_LABEL) return { forget: true, menu: "run" };
		const step = offeredSteps(steps).find((candidate) => sessionExtensionLabel(candidate) === picked);
		if (!step) return { answer: { outcome: "rejected" } };
		return { answer: { outcome: "granted", grant: { turns: step.turns, minutes: step.minutes }, remembered: true }, remember: true };
	}
	if (picked === CEILING_SESSION_MENU_LABEL) return { menu: "session" };
	const rungs = runMenuRungs(steps, remembered);
	const marked = remembered !== undefined && rungs.length > 0 && isSameRung(rungs[0]!, remembered);
	const step = rungs.find((candidate, at) => (marked && at === 0 ? rememberedRungLabel(candidate) === picked : extensionLabel(candidate) === picked));
	if (!step) return { answer: { outcome: "rejected" } };
	return { answer: { outcome: "granted", grant: { turns: step.turns, minutes: step.minutes } } };
}

/**
 * Read a run-menu label back as an answer (the shape before the session menu existed, kept for callers that only
 * ever show that menu). A menu switch is not an answer, and grants nothing.
 */
export function ceilingAnswerFor(picked: string | undefined, steps: readonly ExtensionStep[] = EXTENSION_STEPS): CeilingAnswer {
	return ceilingPickFor(picked, steps, "run").answer ?? { outcome: "rejected" };
}

/** Injectable, so tests never need a TTY (mirrors `pi-gate/prompt.ts::AskIO`). */
export interface CeilingIO {
	select: ExtensionUIContext["select"];
	notify: ExtensionUIContext["notify"];
}

export interface CeilingBrokerHost {
	/** False with no front-end (`pi -p`): the question cannot be asked, so the ceiling is enforced as before. */
	hasUI: boolean;
	ui: CeilingIO;
	signal?: AbortSignal;
	/** `0` means wait for a human, like the gate's `promptTimeoutMs: 0`; anything else is that many ms. */
	timeoutMs?: number;
	/**
	 * The rungs to offer, as this config settled them (`resolveExtensionSteps`). Absent means the shipped ladder,
	 * which is what a config that never mentions `subagent.extendOptions` gets. A longer ladder is trimmed here,
	 * exactly as {@link ceilingLabels} trims it, so the answer can only name a rung that was on screen.
	 */
	steps?: readonly ExtensionStep[];
	/**
	 * The session's remembered rung (`budget/session-budget.ts`). While it holds a rung this dialog could still
	 * show, that rung is what a later run is granted without being asked — once, on that run's own base. The run menu
	 * a asked run shows puts the same rung first, marked as this run's only. The session menu is what writes it and
	 * `forget` is what clears it. Absent means the rungs are offered in their own order, which is what a run without
	 * a UI gets too.
	 */
	session?: SessionBudget;
	/** So the caller can put the answer on the live card before the run itself reports it. */
	onOutcome?: (reason: CeilingReason, answer: CeilingAnswer) => void;
}

/**
 * What the run is now authorised to keep spending, said out loud in the words the tests and the human read.
 * The ceiling is written as `from → to`, not as a bare total, because the total is the figure a reader misreads as
 * an accumulated one: "now 940 turns" on a 40-turn role looks like nine grants, and is one rung on that run's own
 * base (`budget/ceiling-clock.ts` adds a grant to the run's role figures and nothing else, ever).
 */
function grantNotice(ask: CeilingAsk, grant: CeilingGrant, kind: "run" | "remembered" | "standing"): string {
	const figures = `extended by ${grant.turns} turns / ${grant.minutes} min`;
	const now = `this run's ceiling: ${ask.maxTurns} → ${ask.maxTurns + grant.turns} turns, ${ask.timeoutMinutes} → ${ask.timeoutMinutes + grant.minutes} min`;
	if (kind === "run") return `[subagent] ${figures} — ${now}`;
	if (kind === "standing") {
		return (
			`[subagent] ${figures} by the remembered session budget, without asking — ${now}` +
			` (one rung per run, on that run's own base; /subagentc budget forgets it)`
		);
	}
	return `[subagent] ${figures} — ${now} — remembered: later runs get this rope without asking (/subagentc budget forgets it)`;
}

/**
 * The rung this session is entitled to hand out to a run it was never asked about: what
 * {@link SessionBudget} holds, and only while this dialog could still have offered it. A stale figure (a config
 * edit that retired the rung) is neither granted nor shown on the run menu — it survives only on the session menu,
 * where it can be forgotten.
 */
function standingRung(steps: readonly ExtensionStep[], session?: SessionBudget): CeilingGrant | undefined {
	const remembered = session?.get();
	if (!remembered) return undefined;
	return offeredSteps(steps).some((step) => isSameRung(step, remembered)) ? remembered : undefined;
}

/**
 * The handler `runChild` asks through. Never throws and never blocks past {@link CEILING_DIALOG_TIMEOUT_MS}:
 * a broker that cannot answer is a refusal, never a way to make a run unbounded.
 */
export function createCeilingBroker(host: CeilingBrokerHost): CeilingAskHandler {
	// Whether this broker has already spent the session's rung. One broker is built per run (`index.ts`, and the
	// clock that asks through it belongs to that run), so this field *is* the run's bound on the standing answer:
	// the remembered figures are handed out once per run, on that run's own base, and never stack into a second
	// grant in the run or into the next run's ceiling.
	let standingSpent = false;
	return async (ask) => {
		if (!host.hasUI) {
			const answer = { outcome: "no_ui" } as const;
			host.onOutcome?.(ask.reason, answer);
			return answer;
		}
		// A ladder with no rungs is a config mistake the reader already reported (`settleLadder`); a dialog that
		// can only refuse is the ceiling enforced, so the shipped rungs are what a broker asks about.
		const steps = host.steps?.length ? host.steps : EXTENSION_STEPS;
		// The human answered for this run already, from the session menu of an earlier one: spend that answer, say what
		// it bought, and let the run keep going. This is the interaction the second menu exists to remove, and it is
		// bounded by `standingSpent` above and by `budget/session-budget.ts`, which stores a rung and never a total.
		const standing = standingRung(steps, host.session);
		if (standing && !standingSpent) {
			standingSpent = true;
			const answer: CeilingAnswer = { outcome: "granted", grant: standing, autoApplied: true };
			host.ui.notify(grantNotice(ask, standing, "standing"), "info");
			host.onOutcome?.(ask.reason, answer);
			return answer;
		}
		const timeout = host.timeoutMs === undefined ? CEILING_DIALOG_TIMEOUT_MS : host.timeoutMs > 0 ? host.timeoutMs : undefined;
		// What this session remembers, which is why this question is being asked at all: the standing rung was
		// already spent on this run (or the store holds a figure the ladder no longer offers). Either way the human's
		// old answer still goes to the front of the run menu, marked as this run's only.
		let remembered = host.session?.get();
		// Two menus, one question: the answer is whatever is not a switch, and switching menus costs a repaint, not a
		// grant. It must not buy time either — the clock holds the hard ceiling for one dialog's wait
		// (`CEILING_OFFER_HOLD_MS`), so the whole exchange gets that one timeout, spent from the first question.
		const askedAt = Date.now();
		let menu: CeilingMenu = "run";
		let answer: CeilingAnswer = { outcome: "dismissed" };
		for (;;) {
			const left = timeout === undefined ? undefined : timeout - (Date.now() - askedAt);
			if (left !== undefined && left <= 0) {
				// The one question's wait is spent. An unanswered question grants nothing (FM-11).
				answer = { outcome: "dismissed" };
				break;
			}
			const picked = await host.ui.select(ceilingTitle(ask, menu), ceilingLabels(steps, menu, remembered), {
				signal: host.signal,
				timeout: left,
			});
			const pick = ceilingPickFor(picked, steps, menu, remembered);
			if (host.signal?.aborted) {
				// The run is over — aborted, or settled with the clock no longer holding. An answer arriving now could
				// extend nothing, so it must not reach the session store either: that would let a question whose own run
				// discarded it authorise every later one.
				answer = { outcome: "dismissed" };
				break;
			}
			if (pick.forget) {
				host.session?.clear();
				// Out of the store and off the menu: a rung the human just took back must not be handed to the next run
				// without a question, which is exactly what it was remembered for until now.
				remembered = undefined;
			}
			if (pick.remember && pick.answer?.grant) {
				host.session?.set(pick.answer.grant);
				remembered = pick.answer.grant;
			}
			if (pick.menu) {
				menu = pick.menu;
				continue;
			}
			answer = pick.answer ?? { outcome: "rejected" };
			break;
		}
		// The run is still going while this dialog is open, so say out loud what the child is now authorised to
		// keep spending. The child itself gets the same words as a steer (`child.ts::applyCeilingGrant`).
		if (answer.outcome === "granted" && answer.grant) {
			host.ui.notify(grantNotice(ask, answer.grant, answer.remembered === true ? "remembered" : "run"), "info");
		}
		host.onOutcome?.(ask.reason, answer);
		return answer;
	};
}
