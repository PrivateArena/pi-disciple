import { describe, expect, it } from "vitest";
import type { AgentSession, ContextUsage } from "@earendil-works/pi-coding-agent";
import { formatContextUsage, readContextUsage } from "../context-usage.ts";

/** A session with only what the reader asks of it. `usage` of undefined means the runtime has no method at all. */
function session(usage: ContextUsage | undefined, messages: unknown[] = [], hasMethod = true): AgentSession {
	const stub = hasMethod ? { getContextUsage: () => usage } : {};
	return { ...stub, messages } as unknown as AgentSession;
}

const assistant = (input: number, output: number) => ({
	role: "assistant",
	content: [{ type: "text", text: "the answer" }],
	usage: { input, output, cacheRead: 0, cacheWrite: 0, totalTokens: input + output },
});

describe("readContextUsage", () => {
	it("takes pi's projection when the runtime reports one", () => {
		// A projected figure is not the last response's billed total: a tool result that no response has billed
		// yet is in the window, and it is exactly the case a reader of a long run needs counted.
		expect(readContextUsage(session({ tokens: 128_000, contextWindow: 200_000, percent: 64 }, [assistant(10, 5)]), 200_000)).toEqual({
			tokens: 128_000,
			contextWindow: 200_000,
			percent: 64,
		});
	});

	it("rounds the percent it publishes, so two cards print one figure", () => {
		const read = readContextUsage(session({ tokens: 120_000, contextWindow: 200_000, percent: 60.0001 }), 200_000);
		expect(read?.percent).toBe(60);
		expect(readContextUsage(session({ tokens: 191_000, contextWindow: 200_000, percent: 95.5 }), 200_000)?.percent).toBe(96);
	});

	it("keeps a window it cannot fill in", () => {
		// pi reports `tokens: null` between a compaction and the next response; a child that has written nothing
		// yet is the same honest gap, and the card prints nothing rather than a zero.
		expect(readContextUsage(session({ tokens: null, contextWindow: 200_000, percent: null }, [assistant(10, 5)]), 200_000)).toEqual({
			tokens: null,
			contextWindow: 200_000,
			percent: null,
		});
	});

	it("says nothing when the model names no window", () => {
		expect(readContextUsage(session(undefined, [assistant(10, 5)]), 0)).toBeUndefined();
		expect(readContextUsage(session({ tokens: 10, contextWindow: 0, percent: null }, [assistant(10, 5)]), undefined)).toBeUndefined();
	});

	it("falls back to the billed size of the last response on a runtime with no method", () => {
		// 30 + 20: the same figure the overflow steer divides (`child-messages.ts::contextTokens`), which is the
		// honest stand-in for a projection this runtime cannot give.
		expect(readContextUsage(session(undefined, [assistant(30, 20)]), 100_000)).toEqual({
			tokens: 50,
			contextWindow: 100_000,
			percent: 0,
		});
	});

	it("says nothing when there is nothing billed and nothing projected", () => {
		expect(readContextUsage(session(undefined, []), 100_000)).toBeUndefined();
		expect(readContextUsage(session(undefined, [{ role: "user", content: [] }]), 100_000)).toBeUndefined();
	});

	it("prefers pi's answer and survives one that throws", () => {
		const exploding = {
			getContextUsage: () => {
				throw new Error("projection walked into a half-written entry");
			},
			messages: [assistant(30, 20)],
		} as unknown as AgentSession;
		// A throw costs the figure and never the run: the fallback is what a snapshot gets.
		expect(readContextUsage(exploding, 100_000)).toEqual({ tokens: 50, contextWindow: 100_000, percent: 0 });
	});

	it("refuses a projected zero as a figure", () => {
		// pi's first projection of a child is an empty branch, because the run has not written an entry yet — not an
		// empty context, which is what `ctx 0/470.6k (0%)` would read as on a card. Nothing has been billed either,
		// so the reading is withheld until there is a number that means something (`tmp/rpc-events.jsonl` capture).
		expect(readContextUsage(session({ tokens: 0, contextWindow: 470_592, percent: 0 }, []), 470_592)).toBeUndefined();
		// And the same zero with a billed response behind it reads as that response, not as nothing.
		expect(readContextUsage(session({ tokens: 0, contextWindow: 470_592, percent: 0 }, [assistant(1_000, 200)]), 470_592)).toEqual({
			tokens: 1_200,
			contextWindow: 470_592,
			percent: 0,
		});
	});

	it("ignores a non-finite number rather than printing NaN", () => {
		expect(readContextUsage(session({ tokens: Number.NaN, contextWindow: 200_000, percent: 50 }), 200_000)).toEqual({
			tokens: null,
			contextWindow: 200_000,
			percent: null,
		});
	});
});

describe("formatContextUsage", () => {
	it("prints the share of the window in use", () => {
		expect(formatContextUsage({ tokens: 86_000, contextWindow: 200_000, percent: 43 })).toBe("ctx 43%");
	});

	it("prints nothing when there is no reading, including a window with no figure in it", () => {
		expect(formatContextUsage(undefined)).toBe("");
		expect(formatContextUsage({ tokens: null, contextWindow: 200_000, percent: null })).toBe("");
	});
});
