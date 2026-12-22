import {
	type ExtensionContext,
	type SessionBoundaryDraft,
	type TurnEndEvent,
	type TurnEndEventResult,
} from "@earendil-works/pi-coding-agent";
import {
	defaultSupervisorLogPath,
	supervisorLog,
	type SupervisorLogEntry,
} from "../log.ts";
import {
	type SupervisorAction,
	type SupervisorConfig,
} from "../config-contract/supervisor-section.ts";

import { type Policy } from "../policy-resolution/call-decision.ts";
import { detectSuddenStop } from "./detection.ts";
import { supervisorMessageShape } from "./message.ts";
import { continuationText, supervisorNotice } from "./reminder-copy.ts";
import { type SupervisorBudget } from "./session-budget.ts";
import { SUPERVISOR_MEMORY_LIMIT, SUPERVISOR_MESSAGE_TYPE } from "./limits.ts";

export interface SupervisorTurnState {
	policy: Policy;
	budget: SupervisorBudget;
}

export interface SupervisorTurnDeps {
	supervisorLog?: typeof supervisorLog;
	logPath?: () => string;
	now?: () => Date;
}

/** A session override wins in both directions, including over `enabled: false`. */
export function effectiveSupervisorAction(config: SupervisorConfig, budget: SupervisorBudget): SupervisorAction {
	return budget.action ?? (config.enabled ? config.action : "off");
}

/**
 * The supervisor's `turn_end` hook. It runs only on a completed assistant turn with no tool result and a
 * stop reason the config allows. A custom message makes the context end on a user-role message, so Pi can
 * run the next turn instead of settling on the unfinished assistant message.
 */
export function superviseTurnEnd(
	event: TurnEndEvent,
	ctx: ExtensionContext,
	state: SupervisorTurnState,
	deps: SupervisorTurnDeps = {},
): TurnEndEventResult | undefined {
	const config = state.policy.config.supervisor;
	const action = effectiveSupervisorAction(config, state.budget);
	if (action === "off") return undefined;
	if (event.outcome !== "completed") return undefined;
	if (event.toolResults.length > 0) return undefined;
	if (event.continue || event.context?.pendingMessages?.length > 0 || event.context?.canContinue === true) return undefined;
	const message = event.message;
	if (message.role !== "assistant") return undefined;
	if (!config.stopReasons.includes(message.stopReason)) return undefined;
	if (state.budget.seen.has(event.messageEntryId)) return undefined;

	const hit = detectSuddenStop({ shape: supervisorMessageShape(message), config, sessionDisabled: state.budget.disabled });
	if (!hit) return undefined;

	const budget = state.budget;
	const spend = action === "remind" && budget.continuations < config.maxContinuations;
	budget.last = { rules: hit.rules, label: hit.label };
	if (spend) {
		budget.continuations++;
		budget.seen.add(event.messageEntryId);
		if (budget.seen.size > SUPERVISOR_MEMORY_LIMIT) {
			const oldest = budget.seen.values().next();
			if (!oldest.done) budget.seen.delete(oldest.value);
		}
	}

	const appendLog = deps.supervisorLog ?? supervisorLog;
	const logPath = deps.logPath?.() ?? defaultSupervisorLogPath();
	const entry: SupervisorLogEntry = {
		ts: (deps.now ?? (() => new Date()))().toISOString(),
		kind: "sudden-stop",
		rules: hit.rules,
		label: hit.label,
		evidence: hit.evidence,
		action: spend ? "remind" : action === "remind" ? "budget-spent" : action,
		turnIndex: event.turnIndex,
		stopReason: message.stopReason,
		model: message.model,
		continuations: budget.continuations,
	};
	void appendLog(logPath, entry);
	ctx.ui.notify(supervisorNotice(hit, action, spend), "warning");
	if (!spend) {
		if (action === "remind") {
			ctx.ui.notify(`[gate] continuation budget spent (${config.maxContinuations}) — leaving the run alone; raise gate.supervisor.maxContinuations or run /gatec supervisor reset`, "warning");
		}
		return undefined;
	}

	const entries: SessionBoundaryDraft[] = [
		...(event.entries ?? []),
		{
			type: "custom_message",
			customType: SUPERVISOR_MESSAGE_TYPE,
			content: [{ type: "text", text: continuationText(config, hit) }],
			display: true,
			details: { rules: hit.rules, label: hit.label, evidence: hit.evidence, turnIndex: event.turnIndex },
		},
	];
	return { entries, continue: true };
}
