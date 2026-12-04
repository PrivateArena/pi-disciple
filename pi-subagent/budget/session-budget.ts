/**
 * session-budget.ts — the rung a human answered a ceiling question with, kept so the next run's question can put it
 * first: "extend by 200 turns / 50 min — and ask me the same way next time".
 *
 * It exists because a delegation's size is not knowable from the role that guessed it, and a human sending twenty
 * children at one job answers the same question twenty times. What it removes is the *retyping* of an answer, never
 * the answering. The permission gate's session grants (`pi-gate/grants.ts::createSessionGrants`) do speak for later
 * calls, because a permission already given covers the same act again; a budget is not that — the next child is a
 * different run, of unknown size, whose own question is the only thing entitled to raise it. So this store changes
 * what a dialog looks like, not what it takes to answer one.
 *
 * What it deliberately is not:
 * - **Not an answer.** Nothing here extends a run: `../ceiling.ts` moves the remembered rung to the front of the
 *   menu, marked as such, and waits. A rung nobody picked grants nothing (FM-11).
 * - **Not persisted.** Nothing here reaches a file, because a budget that survives a restart is a budget nobody
 *   agreed to in this session. `subagent.extendOptions` is the durable knob; this is the in-session one.
 * - **Not a ceiling removal.** The clock's one-offer rule (`budget/ceiling-clock.ts::offerSettled`) still bounds a
 *   single run, and a refused ceiling stays refused.
 * - **Not a config layer.** It holds one rung, the last one a human chose, and offers exactly that.
 *
 * A leaf module: the types come from `ceiling-vocabulary.ts`; `../ceiling.ts` is the only writer (its session
 * menu, and the `forget` choice beside it), while `../index.ts` shows and clears it (`/subagentc budget`) and keeps
 * it across the runs of one session.
 */

import type { CeilingGrant } from "./ceiling-vocabulary.ts";

/** The one rung this session was told to offer again, or `undefined` for "ask each run with the plain ladder". */
export interface SessionBudget {
	/** What to put at the front of the next question, or `undefined` when the question has no old answer to show.
	 * A copy, so no caller can write through into what the next run will be shown. */
	get(): CeilingGrant | undefined;
	/** Remember this rung, replacing whatever was remembered. */
	set(grant: CeilingGrant): void;
	/** Go back to asking. Returns whether there was anything to forget. */
	clear(): boolean;
}

/** One remembered rung per store; the store is per session, see {@link currentSessionBudget}. */
export function createSessionBudget(): SessionBudget {
	let remembered: CeilingGrant | undefined;
	return {
		get: () => (remembered ? { ...remembered } : undefined),
		set: (grant) => {
			// Copied, so a caller's rung (a rung of the shipped ladder, or one from a config array) cannot be
			// written through into the remembered figure later.
			remembered = { turns: grant.turns, minutes: grant.minutes };
		},
		clear: () => {
			const had = remembered !== undefined;
			remembered = undefined;
			return had;
		},
	};
}

/**
 * The store for this process, cleared at session boundaries by `../index.ts` (`session_start` / `session_shutdown`)
 * exactly as the gate clears its session grants (`pi-gate/grants.ts`), because pi can start, fork, switch or reload
 * a session inside one process. Tests build their own with {@link createSessionBudget} and hand it to the broker.
 */
const processSessionBudget = createSessionBudget();

export function currentSessionBudget(): SessionBudget {
	return processSessionBudget;
}
