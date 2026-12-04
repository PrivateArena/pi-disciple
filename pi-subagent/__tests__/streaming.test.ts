import { describe, expect, it } from "vitest";
import {
	CHARS_PER_TOKEN,
	STREAM_PREVIEW_CHARS,
	clipTail,
	createStreamTracker,
	type StreamMessage,
} from "../streaming.ts";
import { formatRate } from "../card/details.ts";

/** An assistant message mid-response: pi stamps `timestamp` at the request start and mutates the object after. */
function partial(startedAt: number, content: unknown[] = [], output = 0): StreamMessage {
	return { timestamp: startedAt, content, usage: { output } };
}

const NOW = 10_000;

describe("the stream tracker", () => {
	it("knows nothing until a response begins, and after it ends", () => {
		const live = createStreamTracker();
		expect(live.sample(NOW)).toBeUndefined();
		live.begin(1, partial(NOW - 100));
		expect(live.sample(NOW)?.ms).toBe(100);
		live.end();
		expect(live.sample(NOW)).toBeUndefined();
	});

	it("reads a closed block as a receipt, because pi does not close them in the order it wrote them", () => {
		// Measured on pi 1.7 (`vsix-amulet2/tmp/ended-wire.jsonl`): `thinking_end` for block 0 arrived *after* the
		// `text_delta`s of block 1. Taking that as a live signal switched the card back to a finished channel and
		// wiped the answer the response had just written, which left the survived page empty on the wire.
		const live = createStreamTracker();
		const message = partial(NOW - 100);
		live.begin(1, message);
		live.offer({ type: "thinking_delta", contentIndex: 0, delta: "a thought" }, message, NOW);
		live.offer({ type: "text_delta", contentIndex: 1, delta: "the answer" }, message, NOW);
		live.offer({ type: "thinking_end", contentIndex: 0 }, message, NOW);
		live.offer({ type: "text_end", contentIndex: 1 }, message, NOW);
		expect(live.sample(NOW)?.channel).toBe("text");
		expect(live.sample(NOW)?.tail).toBe("the answer");
		live.end(NOW);
		expect(live.sample(NOW + 1_000)?.tail).toBe("the answer");
	});

	it("keeps what a sentence ended on, and says the response is over", () => {
		const live = createStreamTracker();
		const message = partial(NOW - 1_000);
		live.begin(1, message);
		live.offer({ type: "text_delta", contentIndex: 0, delta: "the report's last line" }, message, NOW);
		live.end();
		// A child's answer often finishes between two progress events, so the page it ended on is the newest thing a
		// reader can be shown — but labelled as finished, because no further characters are coming for it.
		expect(live.sample(NOW + 500)).toMatchObject({ tail: "the report's last line", chars: 22, ended: true });
		// The next response has its own clock and its own text.
		const next = partial(NOW + 1_000);
		live.begin(2, next);
		live.offer({ type: "text_delta", contentIndex: 0, delta: "abc" }, next, NOW + 1_200);
		expect(live.sample(NOW + 1_200)).toMatchObject({ turn: 2, tail: "abc", chars: 3 });
		expect(live.sample(NOW + 1_200)?.ended).toBeUndefined();
	});

	it("starts the next response's numbers even when no start event announced it", () => {
		const live = createStreamTracker();
		const message = partial(NOW - 1_000);
		live.begin(1, message);
		live.offer({ type: "text_delta", contentIndex: 0, delta: "the report's last line" }, message, NOW);
		live.end();
		// An un-stamped message is the case `offer` exists for: no `message_start` was seen, so the response in the
		// sample is the one being watched. Characters after an ended response are a NEW response's, and a page from the
		// finished one is not their text — so the counters restart instead of summing across the boundary.
		live.offer({ type: "text_delta", contentIndex: 0, delta: "abc" }, {}, NOW + 2_000);
		expect(live.sample(NOW + 2_000)).toMatchObject({ tail: "abc", chars: 3 });
		expect(live.sample(NOW + 2_000)?.ended).toBeUndefined();
	});

	it("stops the clock with the response, because a frozen numerator cannot divide a running interval", () => {
		const live = createStreamTracker();
		const message = partial(NOW - 1_000);
		live.begin(1, message);
		live.offer({ type: "text_delta", contentIndex: 0, delta: "x".repeat(40) }, message, NOW - 500);
		live.end(NOW);
		const stopped = live.sample(NOW);
		expect(stopped?.decodeMs).toBe(500);
		// A survived tail is read during whatever the child calls next, which can be a minute of build. The sample is
		// the response's own final numbers then and now, or a card would print a token a second for a ten-token answer.
		expect(live.sample(NOW + 120_000)).toEqual(stopped);
	});

	it("drops the text another part of the card already shows", () => {
		// A thought belongs to `details.reasoning` (read from the settled message) and the call a response ended by
		// writing belongs to the nested-call list (announced by `tool_execution_start`) — so keeping either tail would
		// print one paragraph twice: once settled, once labelled live.
		for (const part of [
			{ type: "thinking_delta", contentIndex: 0, delta: "a thought" },
			{ type: "toolcall_delta", contentIndex: 1, delta: '{"command":' },
		]) {
			const live = createStreamTracker();
			const message = partial(NOW - 100);
			live.begin(1, message);
			live.offer(part, message, NOW);
			expect(live.sample(NOW)?.tail).toBe(part.delta);
			live.end();
			expect(live.sample(NOW)).toBeUndefined();
		}
	});

	it("counts a streamed response by characters until the provider names tokens", () => {
		const live = createStreamTracker();
		const message = partial(NOW - 2_000);
		live.begin(1, message);
		live.offer({ type: "thinking_start", contentIndex: 0 }, message, NOW);
		live.offer({ type: "thinking_delta", contentIndex: 0, delta: "a".repeat(80) }, message, NOW);
		const first = live.sample(NOW)!;
		// Nothing arrived before the response's own start, but nothing arrived *late* either: the prefill span is
		// `ms` with no `decodeMs`, which is the difference between "still prefilling" and a child writing at 0 t/s.
		expect(first).toMatchObject({ turn: 1, channel: "thinking", chars: 80, outputTokens: 80 / CHARS_PER_TOKEN, estimated: true });
		expect(first.decodeMs).toBe(0);
		// The provider then reports the response's usage, and its word replaces the estimate.
		const withUsage = partial(NOW - 2_000, [], 30);
		live.offer({ type: "thinking_end", contentIndex: 0 }, withUsage, NOW);
		expect(live.sample(NOW)).toMatchObject({ outputTokens: 30, estimated: false });
	});

	it("measures the decode window from the first token, not from the request", () => {
		const live = createStreamTracker();
		const message = partial(NOW - 5_000);
		live.begin(1, message);
		// Four seconds of prefill, and nothing arrives.
		live.offer({ type: "start" }, message, NOW - 1_000);
		expect(live.sample(NOW - 1_000)?.decodeMs).toBeUndefined();
		live.offer({ type: "text_delta", contentIndex: 0, delta: "hello" }, message, NOW - 1_000);
		expect(live.sample(NOW)).toMatchObject({ ms: 5_000, decodeMs: 1_000 });
	});

	it("re-identifies a response by its own start stamp, which is all pi's copied events leave to go on", () => {
		const live = createStreamTracker();
		const message = partial(NOW - 500);
		live.begin(1, message);
		live.offer({ type: "text_delta", contentIndex: 0, delta: "x".repeat(40) }, message, NOW);
		// The same response, announced again by a copy of its message — which is exactly what pi delivers, one fresh
		// shallow copy per event: the stamp is the key, and the count must survive it.
		live.begin(1, partial(NOW - 500), NOW + 10);
		expect(live.sample(NOW + 10)).toMatchObject({ chars: 40, ms: 510 });
		// A response whose `message_start` this run never saw begins at the message's stamp, not at the event.
		live.end();
		live.offer({ type: "text_delta", contentIndex: 0, delta: "abc" }, partial(NOW - 200), NOW, 4);
		expect(live.sample(NOW)).toMatchObject({ turn: 4, chars: 3, ms: 200 });
		// A different response is a different response, even one event after the last.
		live.offer({ type: "text_delta", contentIndex: 0, delta: "x" }, partial(NOW + 20), NOW + 20, 5);
		expect(live.sample(NOW + 20)).toMatchObject({ turn: 5, chars: 1, ms: 0 });
	});

	it("keeps counting an un-stamped message instead of mistaking every event for a new response", () => {
		const live = createStreamTracker();
		// A message with no `timestamp` names no response, so the tracker cannot key on one: it keeps the response
		// in flight rather than restarting, which is what a stubbed or older runtime streams.
		live.begin(1, undefined, NOW);
		live.offer({ type: "text_delta", contentIndex: 0, delta: "one" }, undefined, NOW);
		live.offer({ type: "text_delta", contentIndex: 0, delta: "two" }, undefined, NOW);
		expect(live.sample(NOW)).toMatchObject({ chars: 6, ms: 0 });
	});

	it("starts a new tail per content block, and names the tool a call is for", () => {
		const live = createStreamTracker();
		const message = partial(NOW - 300, [{ type: "thinking", thinking: "" }]);
		live.begin(1, message);
		live.offer({ type: "thinking_delta", contentIndex: 0, delta: "check the deps" }, message, NOW);
		expect(live.sample(NOW)).toMatchObject({ channel: "thinking", tail: "check the deps" });
		// No tool is named for a thought: a card that printed one would say the child was calling something it was not.
		expect(live.sample(NOW)!.tool).toBeUndefined();
		const withCall = partial(NOW - 300, [
			{ type: "thinking", thinking: "check the deps" },
			{ type: "toolCall", id: "c1", name: "bash", arguments: {} },
		]);
		live.offer({ type: "toolcall_start", contentIndex: 1 }, withCall, NOW);
		live.offer({ type: "toolcall_delta", contentIndex: 1, delta: '{"command"' }, withCall, NOW);
		expect(live.sample(NOW)).toMatchObject({ channel: "toolCall", tool: "bash", tail: '{"command"' });
	});

	it("keeps the newest characters and says so, because an unbounded block rides a per-second event", () => {
		const live = createStreamTracker();
		const message = partial(NOW);
		live.begin(1, message);
		live.offer({ type: "thinking_delta", contentIndex: 0, delta: "0123456789".repeat(200) }, message, NOW);
		const tail = live.sample(NOW)!.tail!;
		expect(tail.length).toBeLessThanOrEqual(STREAM_PREVIEW_CHARS);
		expect(tail.startsWith("…")).toBe(true);
		expect(tail.endsWith("0123456789")).toBe(true);
	});

	it("never reports fewer tokens than it already did inside one response", () => {
		const live = createStreamTracker();
		const message = partial(NOW - 100);
		live.begin(1, message);
		live.offer({ type: "text_delta", contentIndex: 0, delta: "a".repeat(4_000) }, message, NOW);
		expect(live.sample(NOW)).toMatchObject({ outputTokens: 1_000, estimated: true });
		// A provider that reports as it goes names a count the estimate had not reached; its word wins.
		live.offer({ type: "text_delta", contentIndex: 0, delta: "" }, partial(NOW - 100, [], 1_200), NOW);
		expect(live.sample(NOW)).toMatchObject({ outputTokens: 1_200, estimated: false });
		// And the figure never walks back inside the response, which is what a reader differentiating it needs.
		live.offer({ type: "text_delta", contentIndex: 0, delta: "b" }, partial(NOW - 100, [], 1_210), NOW);
		expect(live.sample(NOW)!.outputTokens).toBeGreaterThanOrEqual(1_210);
	});

	it("clears the tool the moment the response moves off its call", () => {
		const live = createStreamTracker();
		const call = partial(NOW - 100, [{ type: "toolCall", id: "c", name: "bash", arguments: {} }]);
		live.begin(1, call);
		live.offer({ type: "toolcall_delta", contentIndex: 0, delta: '{"command"' }, call, NOW);
		expect(live.sample(NOW)).toMatchObject({ channel: "toolCall", tool: "bash" });
		const report = partial(NOW - 100, [{ type: "toolCall", id: "c", name: "bash", arguments: {} }, { type: "text", text: "done" }]);
		live.offer({ type: "text_delta", contentIndex: 1, delta: "the report is below" }, report, NOW);
		expect(live.sample(NOW)).toMatchObject({ channel: "text", tail: "the report is below" });
		expect(live.sample(NOW)!.tool).toBeUndefined();
	});

	it("ignores what it does not recognise, and a message with nothing to read", () => {
		const live = createStreamTracker();
		live.begin(1, undefined);
		live.offer(undefined, undefined, NOW);
		live.offer({ type: "done" }, { content: { not: "an array" } } as unknown as StreamMessage, NOW);
		const sample = live.sample(NOW)!;
		// Nothing counted, so nothing estimated either: a zero is the exact count of what arrived.
		expect(sample).toMatchObject({ chars: 0, outputTokens: 0, estimated: false, ms: 0 });
		expect(sample.channel).toBeUndefined();
		expect(sample.tail).toBeUndefined();
	});

	it("refuses a start stamp in the future, which is a clock difference and not a negative span", () => {
		const live = createStreamTracker();
		live.begin(1, partial(NOW + 60_000), NOW);
		expect(live.sample(NOW)?.ms).toBe(0);
		// And it stays the same response: the key is the stamp, so a later event must not restart the count.
		live.offer({ type: "text_delta", contentIndex: 0, delta: "abc" }, partial(NOW + 60_000), NOW + 1_000);
		expect(live.sample(NOW + 1_000)).toMatchObject({ chars: 3, ms: 0 });
	});
});

describe("clipTail", () => {
	it("cuts the front, which is where the stale characters are", () => {
		expect(clipTail("hello world", 20)).toBe("hello world");
		expect(clipTail("hello world", 6)).toBe("…world");
		// A budget that cannot hold an ellipsis and a character holds the character instead.
		expect(clipTail("hello world", 1)).toBe("d");
		expect(clipTail("hello world", 0)).toBe("");
	});

	it("keeps the head fragment rather than dropping it, because those characters are seen nowhere else", () => {
		// The budget opens mid-sentence. Cutting to the next line would make a tidier window and lose the
		// part of the sentence a frontend can still show a reader.
		expect(clipTail("first thought\nsecond thought", 20)).toBe("…ught\nsecond thought");
	});
});

describe("a tail a card can read", () => {
	it("is a page of the response, not a ticker of one sample", () => {
		// A frontend renders this tail as a window of rows that follows the newest one, so the budget has to
		// hold more than one tick of a fast model (`LIVE_PROGRESS_TICK_MS` in child.ts) plus the lines a reader
		// wants above it — otherwise the page shows nothing but characters they just watched arrive.
		expect(STREAM_PREVIEW_CHARS).toBeGreaterThanOrEqual(4 * 300);
		const live = createStreamTracker();
		const message = partial(NOW);
		live.begin(1, message);
		const prose = "The build is green.\nThe two failing suites were flaky.\nNothing in the reducer changed.\n";
		live.offer({ type: "text_delta", contentIndex: 0, delta: prose.repeat(12) + "x".repeat(300) }, message, NOW);
		const tail = live.sample(NOW)!.tail!;
		expect(tail.length).toBe(STREAM_PREVIEW_CHARS);
		expect(tail.startsWith("…")).toBe(true);
		expect(tail.endsWith("x".repeat(300))).toBe(true);
		// Several whole lines above the newest one.
		expect(tail.split("\n").length).toBeGreaterThan(3);
	});
});

describe("the speed a card prints", () => {
	it("refuses the numbers that do not make a speed yet", () => {
		// Too little time, and too few tokens: either one is a ratio a reader would believe too easily.
		expect(formatRate({ outputTokens: 500, ms: 200 }, undefined)).toBe("");
		expect(formatRate({ outputTokens: 4, ms: 60_000 }, undefined)).toBe("");
		expect(formatRate(undefined, undefined)).toBe("");
		// A first response still in its prefill has no decode window and no measured total behind it, so the card
		// says nothing rather than the 0 t/s a queue would deserve.
		expect(formatRate(undefined, { turn: 1, ms: 20_000, chars: 0, outputTokens: 0, estimated: false })).toBe("");
	});

	it("divides by the decode window, never by the prefill", () => {
		// 20 s of request, 2 s of it decoding: the run's own total is 100 t/s, and the child is writing at 60.
		const streaming = { turn: 1, ms: 20_000, decodeMs: 2_000, chars: 480, outputTokens: 120, estimated: false };
		expect(formatRate({ outputTokens: 9_000, ms: 90_000 }, streaming)).toBe("60 t/s");
	});

	it("falls back to the measured total while the response in flight has not decoded long enough", () => {
		const streaming = { turn: 2, ms: 300, decodeMs: 100, chars: 400, outputTokens: 100, estimated: true };
		expect(formatRate({ outputTokens: 240, ms: 4_000 }, streaming)).toBe("60 t/s");
	});

	it("marks a figure the provider never counted", () => {
		const streaming = { turn: 1, ms: 2_000, decodeMs: 2_000, chars: 4_000, outputTokens: 1_000, estimated: true };
		expect(formatRate(undefined, streaming)).toBe("~500 t/s");
		expect(formatRate(undefined, { ...streaming, estimated: false })).toBe("500 t/s");
	});
});
