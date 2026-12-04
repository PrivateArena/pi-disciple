/**
 * session-budget.ts — the rung a human answered a ceiling question with, kept so later runs do not have to ask:
 * "extend by 200 turns / 50 min — and keep doing that this session".
 *
 * It exists because a delegation's size is not knowable from the role that guessed it, and a human sending twenty
 * children at one job would otherwise answer the same question twenty times. This is the same trade the gate makes
 * with session grants (`pi-gate/grants.ts::createSessionGrants`): one explicit human choice, remembered in process
 * memory only, applied to later calls of the same kind, gone when the session is.
 *
 * What a remembered rung may and may not do, because it is the one grant that speaks for a run nobody is looking
 * at. It is bounded by three rules, all of them in `../ceiling.ts` and pinned by `__tests__/ceiling.test.ts`:
 * - **Once per run.** A broker hands the rung out at the first spent budget of a run and never again in that run.
 * - **On that run's own base.** The store holds a *rung* (`+200t/+90m`), never a total, and `budget/ceiling-clock.ts`
 *   starts every run from its role's figures, so a 40-turn child becomes 240 and the next 40-turn child becomes 240
 *   too. Nothing one run was granted is inherited, added to, or remembered as a ceiling by the next: a run cannot
 *   start out smaller than its role said, which is the accumulation this store must never re-create.
 * - **Never past a question.** The rung is only handed out while this session's dialog could still have offered it
 *   (`offeredSteps`), never with no UI to have chosen it in front of, and it does not spend the run's own question:
 *   a run that outlives a standing grant is asked for more like any other, with that same rung offered first.
 *
 * What it deliberately is not:
 * - **Not persisted.** Nothing here reaches a file, because a budget that survives a restart is a budget nobody
 *   agreed to in this session. `subagent.extendOptions` is the durable knob; this is the in-session one.
 * - **Not a ceiling removal.** A run with nothing remembered, or with the rung refused, still ends at its ceiling.
 * - **Not a config layer.** It holds one rung, the last one a human chose, and spends exactly that.
 *
 * A leaf module: the types come from `ceiling-vocabulary.ts`; `../ceiling.ts` is the only writer (its session
 * menu, and the `forget` choice beside it) and the only reader, while `../index.ts` shows and clears it
 * (`/subagentc budget`) and keeps it across the runs of one session.
 */

import type { CeilingGrant } from "./ceiling-vocabulary.ts";

/** The one rung this session was told to hand out at every spent budget, or `undefined` for "ask each run". */
export interface SessionBudget {
	/** What a later run is granted without asking, or `undefined` when the question is still a question. A copy, so
	 * no caller can write through into what the next run will be given. */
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
