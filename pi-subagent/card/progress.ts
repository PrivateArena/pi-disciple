/**
 * What a *running* child shows on the card: the progress line and the complete `details` that goes with an
 * update.
 *
 * Split out of `run.ts`, which keeps re-exporting its public symbols as a facade. This is the top of the
 * `card/` package — it composes `card/details.ts` (and through it `card/ui-status.ts`) for a state the child
 * has not reached yet. Its callers are `index.ts`, which emits every progress update, and the `run.ts` facade.
 */

import type { RunProgress } from "../child.ts";
import type { CeilingReport } from "../budget/ceiling-vocabulary.ts";
import type { RoleId } from "../roles.ts";
import { cardFields, formatRate, type SubagentDetails } from "./details.ts";
import { formatContextUsage } from "../context-usage.ts";

export function formatProgress(progress: RunProgress, toolCount: number): string {
	const rate = formatRate(progress.generated, progress.stream);
	const ctx = formatContextUsage(progress.contextUsage);
	return (
		`subagent running · turn ${progress.turns} · ${progress.toolCalls} calls · ` +
		`${progress.lastTool ?? "thinking"} · ${Math.round(progress.elapsedMs / 1000)}s · ${toolCount} tools` +
		// The speed is the one number a running child cannot be asked for by reading a file, and the reason the
		// live sample exists: without it a card is silent about a child that is writing at forty tokens a second.
		(rate ? ` · ${rate}` : "") +
		// The room left is the other one: a child cannot compact, so how full its window is how long it has.
		(ctx ? ` · ${ctx}` : "")
	);
}

/** The parts of a run that do not change between progress updates. */
export interface ProgressContext {
	role: RoleId;
	roleDefaulted?: boolean;
	task: string;
	model?: string;
	/** The role's thinking level, pre-formatted for the card (see `SubagentDetails.thinking`). */
	thinking?: string;
	/** The role's sampling, pre-formatted for the card (see `SubagentDetails.sampling`). */
	sampling?: string;
	shimTools: string[];
	nestedCalls: number;
	/** A granted extension, so a card that stays open for minutes says the run has more rope than it started with. */
	ceiling?: CeilingReport;
	/** The scheduling mode this call was admitted under, for the card's badge (see `SubagentDetails.executionMode`). */
	executionMode?: "parallel" | "sequential";
	/** When parallel: the fan-out ceiling, the badge's denominator. */
	maxConcurrent?: number;
	/** Runs active at admission, this one included — the badge's numerator. */
	activeRuns?: number;
}

/**
 * A complete `details` for a progress update. An update that carries an empty object is not a
 * status the UI can draw — that is what left the tool card on its "no activity" placeholder.
 */
export function progressDetails(progress: RunProgress, host: ProgressContext): SubagentDetails {
	return {
		status: "running",
		role: host.role,
		roleDefaulted: host.roleDefaulted,
		turns: progress.turns,
		toolCalls: progress.toolCalls,
		truncated: false,
		elapsedMs: progress.elapsedMs,
		activity: progress.lastTool ?? "thinking",
		// What the child is doing as a word the card can branch on, its thinking, and the two files it writes —
		// all reported live, so a running card is not the poorer cousin of a settled one.
		phase: progress.phase,
		reasoning: progress.reasoning,
		generated: progress.generated,
		// The response in flight, so a card can show a speed and the child's words while they are still arriving
		// rather than one response late (`streaming.ts`); and the running bill, which used to appear only at the end.
		stream: progress.stream,
		usage: progress.usage,
		contextUsage: progress.contextUsage,
		childSessionFile: progress.childSessionFile,
		turnLogFile: progress.turnLogFile,
		ceiling: host.ceiling,
		executionMode: host.executionMode,
		maxConcurrent: host.maxConcurrent,
		activeRuns: host.activeRuns,
		task: host.task,
		model: host.model,
		thinking: host.thinking,
		sampling: host.sampling,
		shimTools: host.shimTools,
		nestedCalls: host.nestedCalls,
		...cardFields(host, { toolCalls: progress.toolCalls, elapsedMs: progress.elapsedMs, usage: progress.usage }),
	};
}
