/**
 * context-usage.ts — how full the child's own context window is.
 *
 * A child cannot compact: `child.ts` starts its session with `compaction: { enabled: false }`, so its window
 * only ever fills up. The one figure a reader of a long run needs is therefore how close to the wall the child
 * is — enough to stop it and ask for the report while there is still something to report. This is that figure,
 * and it is a different question from the bill (`usage`, what the run has cost) or the speed (`generated`).
 *
 * pi's `AgentSession.getContextUsage()` is the source. Its numerator is *projected* — the branch is rebuilt
 * from the session entries, so a tool result no assistant response has billed yet is counted — and its
 * denominator is the model's own `contextWindow`: the same pair the parent's context meter shows, so a human
 * comparing a child to its parent is reading one arithmetic. Nothing here re-implements that estimate: pi does
 * not export it, and a second copy would drift from the number the parent prints.
 *
 * Both halves are nullable and this file keeps them that way. A reading is withheld (`undefined`) when the
 * runtime cannot name the model's window, when it predates `getContextUsage` and has billed nothing, or when
 * anything about the call throws — a card that prints a guessed figure about a limit is worse than one that
 * says nothing.
 */

import type { AgentSession, ContextUsage } from "@earendil-works/pi-coding-agent";
import { contextTokens, lastAssistantMessage } from "./child-messages.ts";

/**
 * pi's `ContextUsage`, re-declared as the field-name contract the cards read: `details.contextUsage` is the
 * same three names the parent's `get_session_stats` answer carries, so a frontend needs one rule, not two.
 */
export interface SubagentContextUsage {
	/** Tokens the child's next request would need; `null` when the runtime cannot tell yet. */
	tokens: number | null;
	/** The context window of the model the child runs on. Always known — without it there is no reading. */
	contextWindow: number;
	/** `tokens` as a whole-percent share of {@link contextWindow}; `null` when `tokens` is. */
	percent: number | null;
}

function whole(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) ? Math.max(0, Math.round(value)) : undefined;
}

function usageOf(tokens: number | null, contextWindow: number): SubagentContextUsage {
	return { tokens, contextWindow, percent: tokens == null ? null : Math.round((tokens / contextWindow) * 100) };
}

/**
 * How full the child's window is.
 *
 * `contextWindowFallback` is the model's window as the run was handed it (`input.model`), used only when pi's
 * own answer is missing — a runtime without `getContextUsage`, or a session stub in a test. The fallback
 * numerator is the *billed* size of the last response (what the overflow steer divides, `contextTokens`),
 * which understates the projection by whatever has arrived since that response; it is the honest stand-in, and
 * it is why a fallback reading is still a reading.
 */
export function readContextUsage(session: AgentSession, contextWindowFallback?: number | undefined): SubagentContextUsage | undefined {
	let reported: ContextUsage | undefined;
	try {
		reported = session.getContextUsage?.();
	} catch {
		// A projection rebuilt from a half-written entry must never cost a run its progress hook.
		reported = undefined;
	}
	const window = whole(reported?.contextWindow) ?? whole(contextWindowFallback);
	if (!window || window <= 0) return undefined;
	if (reported) {
		const tokens = whole(reported.tokens);
		// `tokens: null` is pi saying "I know the window, not yet what is in it" — kept as such.
		if (tokens == null) return usageOf(null, window);
		// A count of 0 is the child's very first snapshot: an empty branch, not an empty context — the system prompt
		// and the task are already in that window. No figure rather than a figure that reads as an empty context.
		if (tokens > 0) return usageOf(tokens, window);
	}
	const last = lastAssistantMessage(session.messages);
	if (!last) return undefined;
	const billed = whole(contextTokens(last));
	// Nothing has been billed yet: the estimate would be zero, which is a lie about a context that exists.
	if (billed == null || billed <= 0) return undefined;
	return usageOf(billed, window);
}

/**
 * `ctx 43%` — the share of the window in use, which is the figure a terminal card has room for. "" when there
 * is no reading (see `readContextUsage`); never `ctx 0%` for a child the runtime simply told nothing about.
 */
export function formatContextUsage(usage: SubagentContextUsage | undefined): string {
	if (!usage || usage.percent == null) return "";
	return `ctx ${usage.percent}%`;
}
