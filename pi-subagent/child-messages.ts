/**
 * child-messages.ts — reading the messages a child left behind: what a (possibly partial) assistant message
 * carries, how much of the context window the last response occupied, whether the run died on a provider
 * error, what its report is, and what it cost.
 *
 * Every function here is pure — messages in, an answer out — so the transcript can be re-read by a test or a
 * renderer without a session. Split out of `child.ts`, which keeps re-exporting `totalUsage` as its facade
 * (that was the only public name) and imports the rest.
 *
 * `lastAssistantText` and `lastAssistantError` are deliberately two functions rather than one: they scan
 * differently, because they answer different questions. A report is whichever past assistant turn actually said
 * something, so the text keeps going; a provider failure only condemns a run that ended on it, so the error
 * verdict is read off the last assistant message alone.
 */

import type { Usage } from "@earendil-works/pi-ai";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { looksLikeToolCallText } from "./call-text.ts";

/** Which content kinds an (possibly partial) assistant message carries. */
export function contentShape(message: AgentMessage): { text: boolean; toolCall: boolean; callText: boolean } {
	const shape = { text: false, toolCall: false, callText: false };
	if (message.role !== "assistant") return shape;
	for (const part of message.content) {
		if (part.type === "toolCall") shape.toolCall = true;
		else if (part.type === "text" && part.text.trim()) {
			shape.text = true;
			// A call written out on the text channel is text that is not an answer, and nothing about the
			// message says so otherwise (`child.ts` asks this of a message that is still streaming).
			if (!shape.callText && looksLikeToolCallText(part.text)) shape.callText = true;
		}
	}
	return shape;
}

/** The text of one assistant message, its thinking and tool calls left out; "" when it said nothing. */
export function assistantText(message: AgentMessage): string {
	if (message.role !== "assistant") return "";
	// A string `content` is a shape pi uses on other roles; on an assistant message it would throw here, and a
	// throw between the run and its `dispose` costs the run its report.
	const parts = Array.isArray(message.content) ? message.content : [];
	return parts
		.filter((part): part is { type: "text"; text: string } => part.type === "text" && typeof part.text === "string")
		.map((part) => part.text)
		.join("")
		.trim();
}

/**
 * The thinking of one assistant message, its text and tool calls left out; "" when it thought nothing. The
 * sibling of `assistantText`, which deliberately *drops* thinking — that one feeds a report, this one feeds the
 * card, which shows it (`reasoning.ts`). Same defensive shape for the same reason: a message shaped differently
 * from the ones expected is a card with no thinking line, never a run lost between the run and its `dispose`.
 */
export function assistantThinking(message: AgentMessage): string {
	if (message.role !== "assistant") return "";
	const parts = Array.isArray(message.content) ? message.content : [];
	return parts
		// A redacted or malformed block carries no `thinking` string; it contributed nothing to show, and "" keeps
		// the join from turning one into the word "undefined".
		.filter((part): part is { type: "thinking"; thinking: string } => part.type === "thinking")
		.map((part) => (typeof part.thinking === "string" ? part.thinking : ""))
		.join("\n\n")
		.trim();
}

/** Tokens the last assistant response occupied, from its reported usage. */
export function contextTokens(message: AgentMessage): number {
	if (message.role !== "assistant") return 0;
	const usage = message.usage;
	if (!usage) return 0;
	return usage.input + usage.cacheRead + usage.cacheWrite + usage.output;
}

/** The last assistant message, however it ended: the shape of the run's final words lives there. */
export function lastAssistantMessage(messages: readonly AgentMessage[]): AgentMessage | undefined {
	for (let i = messages.length - 1; i >= 0; i--) {
		if (messages[i]!.role === "assistant") return messages[i];
	}
	return undefined;
}

/** The last assistant message carries the provider failure (`stopReason: "error"`) when a run dies quietly. */
export function lastAssistantError(messages: readonly AgentMessage[]): string | undefined {
	for (let i = messages.length - 1; i >= 0; i--) {
		const message = messages[i]!;
		if (message.role !== "assistant") continue;
		const stop = (message as { stopReason?: string; errorMessage?: string }).stopReason;
		if (stop === "error") return (message as { errorMessage?: string }).errorMessage ?? "the model returned an error response";
		return undefined;
	}
	return undefined;
}

export function lastAssistantText(messages: readonly AgentMessage[]): string {
	for (let i = messages.length - 1; i >= 0; i--) {
		const message = messages[i]!;
		if (message.role !== "assistant") continue;
		const text = assistantText(message);
		if (text) return text;
	}
	return "";
}

/**
 * What the model produced, and the time it spent producing it — the two numbers a tokens-per-second
 * readout needs.
 *
 * A run's `elapsedMs` is wall clock, and most of a child's wall clock is its tools: divide output tokens by
 * it and you get "how often this child paused", not how fast the model writes. Providers report tokens per
 * second of *generation*, so the comparable figure needs the same denominator, which pi already stamps on
 * every assistant response as `durationMs` (monotonic, request start to response end).
 */
export interface GenerationStats {
	/** Output tokens of the responses counted in {@link ms} — thinking included, `output` covers it. */
	outputTokens: number;
	/** Summed generation time of exactly those responses, so the two halves always describe the same set. */
	ms: number;
}

/**
 * The run's generation counters, read off the messages it has produced.
 *
 * A response is counted only when it reports **both** halves: tokens with no duration would raise the
 * numerator of a rate whose denominator is missing, which is a fast-looking child that is really a stalled one.
 * So an in-flight message (usage arrives at the first block end, `durationMs` only when the response ends)
 * joins the totals at the end of its response and never before.
 */
export function generationStats(messages: readonly AgentMessage[]): GenerationStats {
	let outputTokens = 0;
	let ms = 0;
	for (const message of messages) {
		if (message.role !== "assistant") continue;
		const durationMs = (message as { durationMs?: number }).durationMs;
		if (typeof durationMs !== "number" || !Number.isFinite(durationMs)) continue;
		outputTokens += message.usage?.output ?? 0;
		ms += Math.max(0, durationMs);
	}
	return { outputTokens, ms };
}

export function totalUsage(messages: readonly AgentMessage[]): Usage | undefined {
	const blank: Usage = {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
	let seen = false;
	// Every field is read the same way, because this runs inside the child's event subscriber (`child.ts`'s
	// `emit`): a provider that reported `usage` without a `cost`, or a number that is not a number, must cost a
	// missing figure and never the run that carried it. A `NaN` would do worse than a throw — it would be printed.
	const sum = (value: number, part: unknown): number => {
		const n = typeof part === "number" && Number.isFinite(part) ? part : 0;
		return value + n;
	};
	for (const message of messages) {
		if (message.role !== "assistant") continue;
		const usage = message.usage as { input?: unknown; output?: unknown; cacheRead?: unknown; cacheWrite?: unknown; totalTokens?: unknown; cost?: Record<string, unknown> } | undefined;
		if (!usage) continue;
		seen = true;
		const cost = usage.cost ?? {};
		blank.input = sum(blank.input, usage.input);
		blank.output = sum(blank.output, usage.output);
		blank.cacheRead = sum(blank.cacheRead, usage.cacheRead);
		blank.cacheWrite = sum(blank.cacheWrite, usage.cacheWrite);
		blank.totalTokens = sum(blank.totalTokens, usage.totalTokens);
		blank.cost.input = sum(blank.cost.input, cost.input);
		blank.cost.output = sum(blank.cost.output, cost.output);
		blank.cost.cacheRead = sum(blank.cost.cacheRead, cost.cacheRead);
		blank.cost.cacheWrite = sum(blank.cost.cacheWrite, cost.cacheWrite);
		blank.cost.total = sum(blank.cost.total, cost.total);
	}
	return seen ? blank : undefined;
}
