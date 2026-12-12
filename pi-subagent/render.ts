/**
 * render.ts — how a subagent call and its report are drawn, by pi's TUI and by any frontend that
 * reuses pi's tool renderers (Pendant, the HTML export).
 *
 * Without these hooks the tool card only ever shows pi's generic fallback, which key-frames the
 * *result text*: while the child runs there is no result text at all, so a frontend shows its
 * "no activity" placeholder and, at the end, a blob that repeats the status header. So the tool
 * renders itself: a title line naming the call, and a result block that leads with one readable
 * sentence about the run and then shows the child's report.
 *
 * Every function here is pure (strings in, strings out) except the two `render*` wrappers, which
 * only wrap a string in a `Text` component — so the formatting is unit-testable without a terminal.
 */

import { keyHint, type AgentToolResult, type Theme, type ToolRenderResultOptions } from "@earendil-works/pi-coding-agent";
import type { Usage } from "@earendil-works/pi-ai";
import { Text } from "@earendil-works/pi-tui";
import type { Exit } from "./run-exit.ts";
import { formatCeiling, formatDuration, roleDisplayName, taskBody } from "./labels.ts";
import { clipTail } from "./streaming.ts";
import { formatRate } from "./card/details.ts";
import { formatContextUsage } from "./context-usage.ts";
import { configuredDefaultRole, type RoleId } from "./roles.ts";
import type { SubagentDetails } from "./card/details.ts";

/**
 * Report lines shown while the card is collapsed. Beyond the cap: a "more lines" hint. Expanded, the card
 * prints the report whole — expanding is the human asking for the rest, and truncating it there would send
 * them to a file for text this process already holds.
 */
export const COLLAPSED_REPORT_LINES = 10;

// Re-exported: the duration formatter lives with the other card strings (`labels.ts`), and the ceiling
// dialog uses it too.
export { formatDuration } from "./labels.ts";

/** `4.2k token`, or "" when the run reported no usage — the count is never guessed at. */
export function formatTokenCount(usage: Usage | undefined): string {
	const total = usage?.totalTokens ?? 0;
	if (total <= 0) return "";
	return total < 1000 ? `${total} token` : `${(total / 1000).toFixed(1)}k token`;
}

/** How much of a streaming line a collapsed card may spend on what the child is writing right now. */
export const STREAM_LINE_CHARS = 120;

/**
 * `(4 turns, 7 tool uses, 4.2k token, 62 t/s, ctx 43%)` — the parenthetical of the status sentence, "" when empty.
 *
 * The token total comes from `result.usage` when the caller passes one, else from `details.tokens`:
 * pi's `ToolExecutionComponent` hands a renderer only `{ content, details }`, so `usage` is there for
 * the model and absent for the card. The speed comes from the same rule the webview card divides
 * (`card/details.ts::formatRate`), so the two surfaces divide the same pair — though a card that windows the
 * figure over a trailing span of generation time will, correctly, print a number that moves differently.
 *
 * `ctx` is the share of the *window* in use, which is not the bill above it: the total re-counts a prompt sent
 * every turn, the window counts it once. A child cannot compact, so this is the figure that says how much of the
 * run is left, and it is why it comes last — the sentence already said what happened, this says what is next.
 */
export function formatRunStats(
	details: { turns: number; toolCalls: number; tokens?: string; generated?: SubagentDetails["generated"]; stream?: SubagentDetails["stream"]; contextUsage?: SubagentDetails["contextUsage"] },
	usage: Usage | undefined,
): string {
	const parts: string[] = [];
	if (details.turns > 0) parts.push(`${details.turns} turn${details.turns === 1 ? "" : "s"}`);
	if (details.toolCalls > 0) parts.push(`${details.toolCalls} tool use${details.toolCalls === 1 ? "" : "s"}`);
	const tokens = formatTokenCount(usage) || details.tokens || "";
	if (tokens) parts.push(tokens);
	const rate = formatRate(details.generated, details.stream);
	if (rate) parts.push(rate);
	const ctx = formatContextUsage(details.contextUsage);
	if (ctx) parts.push(ctx);
	return parts.length ? ` (${parts.join(", ")})` : "";
}

/**
 * The one sentence that says what happened, in the run's own colour:
 * `Agent completed in 21.0s (4 turns, 7 tool uses, 4.2k token).`
 */
export function formatStatusLine(details: SubagentDetails, usage: Usage | undefined, theme: Theme): string {
	const stats = formatRunStats(details, usage);
	const color = (exit: Exit) => (exit === "done" ? "success" : exit === "error" ? "error" : "warning");
	if (!details.exit) {
		const elapsed = details.elapsedMs > 0 ? ` for ${formatDuration(details.elapsedMs)}` : "";
		// An extension the human granted is part of "what the run is doing", and a card that stays open for
		// another ten minutes should not look like it forgot it ever had a budget.
		const note = details.ceiling?.outcome === "granted" ? formatCeiling(details.ceiling) : "";
		return theme.fg("accent", `Agent running${elapsed}${stats}${note ? ` — ${note}` : ""}`);
	}
	if (details.exit === "done") return theme.fg(color("done"), sentence(`Agent completed in ${formatDuration(details.elapsedMs)}${stats}.`, details));
	if (details.exit === "error") {
		return theme.fg(color("error"), sentence(`Agent failed after ${formatDuration(details.elapsedMs)}${stats}: ${details.error ?? "the child returned an error"}`, details, false));
	}
	return theme.fg(color(details.exit), sentence(`Agent stopped after ${formatDuration(details.elapsedMs)} (${details.exit})${stats}.`, details));
}

/**
 * The status sentence, with what the human answered about a spent budget appended.
 * The period moves to the end of the note, so the line stays one sentence instead of gaining a stray dot.
 */
function sentence(line: string, details: SubagentDetails, period = true): string {
	const note = formatCeiling(details.ceiling);
	if (!note) return line;
	const stem = period ? line.replace(/\.$/, "") : line;
	return `${stem} — ${note}.`;
}

/** The identity line: what ran, on which model, and where to read the whole exchange. */
export function formatIdentityLine(details: SubagentDetails, theme: Theme): string {
	const parts = [`role: ${details.role}${details.roleDefaulted ? " (default)" : ""}`];
	if (details.model) parts.push(`model: ${details.model}`);
	if (details.thinking) parts.push(`thinking: ${details.thinking}`);
	if (details.sampling) parts.push(`sampling: ${details.sampling}`);
	if (details.childSessionId) parts.push(`Agent ID: ${details.childSessionId}`);
	if (details.nestedCalls) parts.push(`${details.nestedCalls} nested calls`);
	// Where the report came from, and the harness's own record of how it was obtained: a run whose text had to be
	// rescued, and a human who wants to open a file about it, are why these two lines exist.
	if (details.reportSource && details.reportSource !== "final") parts.push(`report: ${details.reportSource}`);
	if (details.reminders) parts.push(`${details.reminders} malformed-call reminder${details.reminders === 1 ? "" : "s"}`);
	const head = theme.fg("muted", parts.join(" · "));
	const log = details.turnLogFile ? `\n${theme.fg("dim", `run log: ${details.turnLogFile}`)}` : "";
	if (!details.childSessionFile) return `${head}${log}`;
	return `${head}\n${theme.fg("muted", `transcript: ${details.childSessionFile}`)}${log}`;
}

/**
 * What the child is writing at this instant, on one line: the channel names it, and the tail says what it looks like.
 *
 * The tail is the newest characters of the response in flight, so it is clipped from the *front* (`clipTail`):
 * the beginning of a thinking block is the least interesting part of one, and a head clip would show a child
 * thinking about nothing in particular. This is the reason `streaming.ts` ships the text at all — pi's TUI has the
 * same problem a webview card has, and a child that has been silent for two minutes looks exactly like one that is
 * thinking hard about a hard problem. One sample is not live: the prose a response ended on survives to the next one
 * (`ended`), and the verb says so.
 */
export function formatStreamLine(details: SubagentDetails, theme: Theme): string {
	const stream = details.stream;
	if (!stream?.tail) return "";
	// A call whose name has not arrived yet is still the child writing: naming it "tool" would be a guess, and a
	// card that guesses once will be believed for the whole run.
	const label =
		stream.channel === "toolCall" ? (stream.tool ? `calling ${stream.tool}` : "writing a call") : stream.ended ? "wrote" : stream.channel === "text" ? "writing" : "thinking";
	// One line, so every whitespace run — including the newline a model puts between two thoughts — becomes a space,
	// and the whole line is clipped, so the constant is the width a card gets rather than the width of its tail.
	const text = stream.tail.replace(/\s+/g, " ").trim();
	return theme.fg("dim", `${label}: ${clipTail(text, Math.max(1, STREAM_LINE_CHARS - label.length - 2))}`);
}

/**
 * The hint that says how to read the rest. pi's own expand keybinding when a theme is loaded; in a
 * test, or a frontend that renders the block itself, a plain phrase — the key is user-configurable,
 * so it is never hardcoded.
 */
function expandHint(): string {
	try {
		return keyHint("app.tools.expand", "to expand");
	} catch {
		return "expand to read the rest";
	}
}

/**
 * The report, head-truncated to the line budget of the card's state. The head — not the tail —
 * because the child is told to lead with its conclusion (see `composeResult`).
 */
export function formatReportBody(details: SubagentDetails, report: string, expanded: boolean, theme: Theme): string {
	const text = report.trim();
	if (!text) return theme.fg("muted", "(the subagent returned no text)");
	const lines = text.split("\n").map((line) => theme.fg("toolOutput", line));
	if (expanded || lines.length <= COLLAPSED_REPORT_LINES) return lines.join("\n");
	const remaining = lines.length - COLLAPSED_REPORT_LINES;
	return `${lines.slice(0, COLLAPSED_REPORT_LINES).join("\n")}\n${theme.fg("muted", `... (${remaining} more lines, ${expandHint()})`)}`;
}

/** The whole result block: status sentence, identity, then the report. */
export function formatResultBlock(
	details: SubagentDetails,
	result: AgentToolResult<unknown>,
	expanded: boolean,
	theme: Theme,
): string {
	const report = details.report ?? textOf(result);
	const status = formatStatusLine(details, result.usage, theme);
	if (details.exit) return `${status}\n${formatIdentityLine(details, theme)}\n\n${formatReportBody(details, report, expanded, theme)}`;
	// Running: the activity line is the payload — a frontend with no update at all has nothing to say.
	// The task is not repeated here: the call block above the card already prints it whole.
	const lines = [status];
	// What the child is writing now, above what it last called: the live line is the reason to look at the card,
	// the old one is only what the child did while nobody was watching.
	const live = formatStreamLine(details, theme);
	if (live) lines.push(live);
	// The call being written and the call that last started executing are two facts, and both are worth a line —
	// unless they name the same tool, which is the common case of a child calling what it just finished calling.
	const streamingCall = details.stream?.channel === "toolCall" ? details.stream.tool : undefined;
	const lastCall = details.activity && streamingCall === details.activity ? "" : `last call: ${details.activity}`;
	if (lastCall) lines.push(theme.fg("dim", lastCall));
	// The retune is said while the run is live, not only after it: a 40-minute child on parameters the human
	// cannot see is a run whose request nobody can check before it is spent.
	const retune = [details.thinking ? `thinking: ${details.thinking}` : "", details.sampling ? `sampling: ${details.sampling}` : ""]
		.filter(Boolean)
		.join(" · ");
	if (retune) lines.push(theme.fg("dim", retune));
	return lines.join("\n");
}

/** What the call title needs beyond the args, because a title is drawn before the call is settled. */
export interface CallTitleContext {
	/** False while the model still streams the arguments: a role that is not there yet may still arrive. */
	argsComplete?: boolean;
	/** Role an unnamed call gets. Left out, the configured `subagent.defaultRole` is used. */
	defaultRole?: RoleId;
}

/**
 * The tool card's call block: the role on the title line, then the complete task under it.
 *
 * The role *leads* the title, because that is the part a card must never lose: a title is drawn in the
 * width left after the transcript's indent, and a tail is what gets truncated. The prompt is not a
 * summary and not a tooltip — it is the human's instruction to a child they cannot watch, so it is
 * printed whole, from the first render, and stays the same text for the life of the call. Wrapping and
 * scrolling a tall block is pi's job (`ctrl+o`), not ours.
 *
 * pi renders this repeatedly while the call streams in, so an absent role means two different things and
 * says two different things here: *not yet* (arguments still arriving, so name no role the model may still
 * choose — "Launch subagent" with the prompt under it) or *not at all* (arguments complete, so name the
 * default that will actually run, marked as the human's choice rather than the model's).
 */
export function formatCallBlock(args: { role?: string; task?: string }, theme: Theme, context: CallTitleContext = {}): string {
	const role = args.role ?? (context.argsComplete === false ? undefined : (context.defaultRole ?? configuredDefaultRole()));
	const name = role ? `${roleDisplayName(role)}${args.role ? "" : " (default)"}` : "Launch subagent";
	const title = theme.fg("toolTitle", theme.bold(name));
	const task = taskBody(args.task);
	return task ? `${title}\n${theme.fg("muted", task)}` : title;
}

function textOf(result: AgentToolResult<unknown>): string {
	const block = result.content.find((entry) => entry.type === "text");
	return block && block.type === "text" ? block.text : "";
}

export function renderSubagentCall(args: { role?: string; task?: string }, theme: Theme, context: CallTitleContext = {}): Text {
	return new Text(formatCallBlock(args, theme, context), 0, 0);
}

export function renderSubagentResult(
	result: AgentToolResult<unknown>,
	options: ToolRenderResultOptions,
	theme: Theme,
): Text {
	const details = result.details as SubagentDetails | undefined;
	if (!details) return new Text(textOf(result), 0, 0);
	return new Text(formatResultBlock(details, result, options.expanded, theme), 0, 0);
}
