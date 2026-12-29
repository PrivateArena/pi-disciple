/**
 * The `details` object a subagent card is drawn from — the frontend contract.
 *
 * Split out of `run.ts`, which keeps re-exporting its public symbols as a facade. Everything here is about
 * what a card *shows*: the `@gotgenes/pi-subagents` field names (`displayName`, `subagentType`, `agent`,
 * `pendant`, …) that a frontend already knows how to read, the fields that feed them, and the `details`
 * shape a finished run settles to. It sits on top of `card/ui-status.ts` (the status vocabulary) and is
 * imported by `card/progress.ts`, by `render.ts` for the `details` type, and by the `run.ts` facade.
 */

import type { Usage } from "@earendil-works/pi-ai";
import type { ChildResult, RunPhase } from "../child.ts";
import type { GenerationStats } from "../child-messages.ts";
import type { ReasoningTrail } from "../reasoning.ts";
import type { StreamProgress } from "../streaming.ts";
import type { SubagentContextUsage } from "../context-usage.ts";
import type { CeilingReport } from "../budget/ceiling-vocabulary.ts";
import type { ReportReason, ReportSource } from "../final-report.ts";
import { clip, roleDisplayName, taskLabel } from "../labels.ts";
import type { RoleId } from "../roles.ts";
import type { SubagentUiStatus } from "./ui-status.ts";

/** `4.2k token`, or "" when the run reported no usage — never a guessed count. */
export function formatTokens(usage: Usage | undefined): string {
	const total = usage?.totalTokens ?? 0;
	if (total <= 0) return "";
	if (total >= 1_000_000) return `${(total / 1_000_000).toFixed(1)}M token`;
	if (total >= 1000) return `${(total / 1000).toFixed(1)}k token`;
	return `${total} token`;
}

/** Below this much generation time a rate is a rounding error, not a measurement. */
export const MIN_RATE_MS = 1_000;
/** Below this many counted output tokens, ditto — the estimate is ±2× at this size. */
export const MIN_RATE_TOKENS = 10;

/**
 * `62 t/s` — output tokens per second of *decoding*, which is the only figure that means "how fast does this model
 * write": `elapsedMs` is wall clock and counts every tool the child waited on, and even `durationMs` carries the
 * prefill, which a large prompt re-sent makes most of a short response.
 *
 * So the response in flight comes first, and its decode window only: while a child is mid-answer the card shows what
 * it is doing *now* rather than the run's average, and once the response has not decoded long enough to have a rate
 * of its own the figure falls back to the measured total of the responses that finished (`generated`, provider counts
 * over provider timings), which is the honest stand-in and the number a settled card shows. "" when neither has
 * counted enough to divide, and a leading `~` when the count being divided is the character estimate rather than the
 * provider's: a number on a card must never look more certain than the data behind it.
 */
export function formatRate(generated: GenerationStats | undefined, stream: StreamProgress | undefined): string {
	const decoding = stream?.decodeMs !== undefined && stream.decodeMs >= MIN_RATE_MS && stream.outputTokens >= MIN_RATE_TOKENS;
	const counted = decoding
		? { tokens: stream!.outputTokens, ms: stream!.decodeMs!, estimated: stream!.estimated }
		: { tokens: generated?.outputTokens ?? 0, ms: generated?.ms ?? 0, estimated: false };
	if (counted.ms < MIN_RATE_MS || counted.tokens < MIN_RATE_TOKENS) return "";
	const perSecond = counted.tokens / (counted.ms / 1000);
	if (!Number.isFinite(perSecond) || perSecond <= 0) return "";
	return `${counted.estimated ? "~" : ""}${perSecond.toFixed(perSecond < 10 ? 1 : 0)} t/s`;
}

/** First non-empty line of a report, stripped of heading marks and clipped. */
export function previewOf(report: string, maxChars = 200): string {
	const line = report.split("\n").map((candidate) => candidate.trim()).find(Boolean) ?? "";
	return clip(line.replace(/^#+\s*/, ""), maxChars);
}

/**
 * The fields a subagent card is drawn from, named the way `@gotgenes/pi-subagents` names them
 * (`AgentDetails`, `GetResultDetails`) — that is the shape a frontend already knows how to read. They
 * sit beside our own fields; our renderer keeps reading `exit`, `elapsedMs`, `toolCalls`.
 */
export interface SubagentCardFields {
	/** Human-readable role, e.g. `Explore`. */
	displayName: string;
	/** The role id, e.g. `explore`. */
	subagentType: RoleId;
	/** The role id again, under the key the frontend vocabulary uses for a step's agent name. */
	agent: RoleId;
	/** What was asked of the child, whole, flattened onto one line (a header slot is one line, a hover is not). */
	description: string;
	toolUses: number;
	durationMs: number;
	/** Pre-formatted token total; "" when the run reported none. */
	tokens: string;
	agentId?: string;
	modelName?: string;
	/** First line of the report, clipped — never the report itself, which `content` already carries. */
	preview?: string;
	/**
	 * Header labels for the Pendant frontend, which draws its own subagent card and never calls our
	 * renderers. It reads this object when the call finishes; pi's terminal ignores it. An empty string
	 * counts as missing there, so a label that is not available is left out rather than sent blank. The
	 * subtitle carries the entire task: Pendant puts a label that does not fit the header behind a hover
	 * tooltip, and that tooltip is where a human reads what the child was actually told to do.
	 */
	pendant: { title: string; subtitle?: string };
}

/** The card fields for one state of a run. */
export function cardFields(
	host: { role: RoleId; task: string; model?: string },
	run: { toolCalls: number; elapsedMs: number; agentId?: string; usage?: Usage; report?: string },
): SubagentCardFields {
	return {
		displayName: roleDisplayName(host.role),
		subagentType: host.role,
		agent: host.role,
		description: taskLabel(host.task),
		toolUses: run.toolCalls,
		durationMs: run.elapsedMs,
		tokens: formatTokens(run.usage),
		agentId: run.agentId,
		modelName: host.model,
		...(run.report ? { preview: previewOf(run.report) } : {}),
		...pendantHeader(host),
	};
}

/** The Pendant header: the role names the card, the whole task subtitles it. */
function pendantHeader(host: { role: RoleId; task: string }): { pendant: SubagentCardFields["pendant"] } {
	const subtitle = taskLabel(host.task);
	return { pendant: { title: roleDisplayName(host.role), ...(subtitle ? { subtitle } : {}) } };
}

export interface SubagentDetails extends SubagentCardFields {
	/** Frontend status vocabulary (see `uiStatus`); our own exit is in `exit`. */
	status: SubagentUiStatus;
	role: RoleId;
	/**
	 * The model did not name a role, so `subagent.defaultRole` decided. Carried so the card can say the
	 * child ran on a role the human configured rather than one the model asked for.
	 */
	roleDefaulted?: boolean;
	/** The settled exit; absent while the child is still running. Drives our renderer's wording. */
	exit?: ChildResult["exit"];
	turns: number;
	toolCalls: number;
	/**
	 * What the child's model has produced and how long generating it took, live on every progress tick and kept
	 * on the settled card. A card divides the two for a tokens-per-second readout; `elapsedMs` and `tokens` are the
	 * run's wall clock and its whole bill, neither of which is a speed. Absent on a runtime that predates it.
	 */
	generated?: GenerationStats;
	/**
	 * The response that is streaming *right now*, absent on a settled card — a finished run has nothing in flight.
	 * Between responses only the prose a response ended on is still there, labelled `ended`, and it stops being
	 * reported the moment the next one writes characters. Its `outputTokens` may be an estimate the provider had not named yet,
	 * which `estimated` says, so a card can show a speed while the child writes instead of only after (`streaming.ts`).
	 */
	stream?: StreamProgress;
	/**
	 * The child's own token bill, summed over the responses it has finished: reported live from the first one, so a
	 * running card says what the run has cost and not only how long it has taken. `tokens` is the same number
	 * pre-formatted, for a frontend that prints the string rather than doing arithmetic.
	 */
	usage?: Usage;
	/**
	 * How full the child's own context window is — `tokens` of `contextWindow`, and the percent between them. A
	 * child cannot compact (`child.ts` starts it with compaction off), so this is the one figure that says how much
	 * room a long run has left, and it is a different question from {@link usage}, which is the whole bill of a run
	 * that re-sends its prompt every turn. Absent when the runtime gives no reading; `tokens` and `percent` are
	 * `null` when pi knows the window but not yet what is in it (`context-usage.ts`).
	 */
	contextUsage?: SubagentContextUsage;
	/**
	 * The child's transcript. Reported while the run is live too, and absent until pi has actually written the file
	 * — a path invented here is a path a human clicks on.
	 */
	childSessionFile?: string;
	childSessionId?: string;
	truncated: boolean;
	elapsedMs: number;
	removedTranscripts?: number;
	nestedCalls?: number;
	shimTools?: string[];
	/** Which model the child actually ran on, e.g. `local/qwen3.8-flash-next (inherited)`. */
	model?: string;
	/**
	 * The thinking level the child actually ran at, pre-formatted, e.g. `off` or `high → xhigh (this model has no
	 * "high")`. Absent when the child ran on the session's level at a level the model has — the two cases where
	 * reporting it would only repeat what the parent already knows (see `childThinkingLabel`).
	 */
	thinking?: string;
	/**
	 * What the role put on the request body, e.g. `temperature=0.3 · top_p=0.9`. Absent when the role names no
	 * sampling: a run whose parameters changed is not visible anywhere else, and the whole point of the knob is
	 * that the answer stops depending on which role happened to run.
	 */
	sampling?: string;
	/**
	 * How this call was scheduled: the mode pi's tool registry held for `subagent` when the call was
	 * admitted. `"parallel"` means the model may issue several subagent calls in one message and they run
	 * together (up to `maxConcurrent` of them); `"sequential"` means one child at a time. A frontend badges
	 * the card from this without reading the config. Absent on a runtime that predates it.
	 */
	executionMode?: "parallel" | "sequential";
	/** When `executionMode` is `"parallel"`: how many children may run at once (`subagent.maxConcurrent`) — the badge's denominator. */
	maxConcurrent?: number;
	/**
	 * How many subagent runs were active when this call was admitted, this one included — the badge's numerator.
	 * Absent when sequential: one child at a time has no roster to count.
	 */
	activeRuns?: number;
	error?: string;
	/** The task, so a running card can say what the child is doing. */
	task?: string;
	/** What the child was last seen doing (`bash`, `read`, …) — only while running. */
	activity?: string;
	/**
	 * What the child is doing right now, in the run's own words: still working, writing its answer, waiting on a
	 * tool, or writing the report the final turn guarantees. Only while running — a settled run says so in `status`.
	 */
	phase?: RunPhase;
	/**
	 * The child's thinking, as a **bounded** window: the newest turns under a character budget, oldest dropped, with
	 * `truncated` saying that something fell off. The transcript (`childSessionFile`) is the complete record; this is
	 * what a card can carry on every progress tick. Absent while the child has thought nothing (`reasoning.ts`).
	 */
	reasoning?: ReasoningTrail;
	/**
	 * The one budget-extension offer this run got, if a budget was ever spent: what the human was asked, and
	 * what they answered. Absent means no ceiling was reached, which is the ordinary run.
	 */
	ceiling?: CeilingReport;
	/**
	 * The child's report on its own, without the model-facing header, and always the *whole* thing: the
	 * `maxResultBytes` cap bounds what the *model* is sent, never what the human is shown, and never what
	 * `reportFile` holds (`composeResult`).
	 */
	report?: string;
	/**
	 * Where the whole report was written, beside the child's transcript. Present on every run that produced text,
	 * cut or not: the path is there to be handed to the *next* child, which is a different reason than the byte
	 * budget. Absent only on a run that did nothing, when there is no transcript dir, or when the write failed —
	 * and a failure is said to the parent rather than left as a missing line. A run that worked but wrote nothing
	 * gets a note-only file: a harness paragraph naming the transcript as the only copy of what the run did.
	 */
	reportFile?: string;
	/**
	 * The human's own words, when a client stopped this run through the stop API rather than letting it
	 * finish. Placed verbatim in the model-facing result, so the caller owns the wording (see stop-api.ts);
	 * absent on every run that ended on its own.
	 */
	stoppedBy?: string;
	/**
	 * Whether `report` is the child's own final message (`final`), the report of a tool-less turn it was made to
	 * write after its run could not produce one (`rescued`), or the fragment it was cut off on (`salvaged`).
	 * Absent on a run that is still going. See `pi-subagent/final-report.ts`.
	 */
	reportSource?: ReportSource;
	/** Why a tool-less final turn was asked for, when one was: `ceiling`, `malformed` (a call written as text), `cut`. */
	reportReason?: ReportReason;
	/**
	 * Where a `cut` report actually stopped (`report-tail.ts`), so a card can show the seam a reader has to continue
	 * from. Absent on every report whose last line is consistent with finishing.
	 */
	reportTail?: string;
	/** Times the child was told that a tool call written as text runs nothing (see `call-text.ts`). */
	reminders?: number;
	/**
	 * The harness's own JSONL record of this run, when `subagent.debugLog` is on. Reported while the run is live too
	 * (the log is opened before the child is prompted), and absent while running exactly as on a settled run when
	 * logging is off.
	 */
	turnLogFile?: string;
	/** Debug logs this run pruned, beside `removedTranscripts`. */
	removedLogs?: number;
}
