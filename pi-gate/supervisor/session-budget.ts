import { type SupervisorAction } from "../config-contract/supervisor-section.ts";

/** Session state for automatic continuations: budget, remembered messages, and session-only controls. */
export interface SupervisorBudget {
	continuations: number;
	seen: Set<string>;
	disabled: Set<string>;
	action?: SupervisorAction;
	last?: { rules: string[]; label: string };
}

export function createSupervisorBudget(): SupervisorBudget {
	return { continuations: 0, seen: new Set(), disabled: new Set() };
}

/** A real tool call means the model is making progress; restore rope for the next stalled answer. */
export function refillSupervisorBudget(budget: SupervisorBudget): void {
	budget.continuations = 0;
}

export function resetSupervisorCounters(budget: SupervisorBudget): void {
	budget.continuations = 0;
	budget.seen.clear();
	budget.last = undefined;
}

export function resetSupervisorSession(budget: SupervisorBudget): void {
	resetSupervisorCounters(budget);
	budget.disabled.clear();
	budget.action = undefined;
}
