/**
 * streaming.ts — what the child's model is doing at this exact instant, read off its own stream.
 *
 * `child-messages.ts` says what a response *cost*, and it can only say it afterwards: `usage.output` and
 * `durationMs` are both stamped when the response ends. That is the honest number for a settled card and a useless
 * one for a live one — a child's single answer often runs longer than the progress cadence, so a frontend watching
 * a run sees no speed at all until the first response lands, and none again for as long as the next one takes.
 *
 * The stream itself already carries the live answer and reading it costs no extra provider call: every
 * `message_update` event brings the delta that just arrived, the cumulative partial message, and that message's own
 * start timestamp. From those this module keeps the counters a tokens-per-second readout needs mid-response, and the
 * characters themselves, so a card can print *what* the child is writing instead of only that it is writing.
 *
 * Two rules, both of which the parent's throttle depends on (`card/progress.ts` says the same about the trail):
 *
 * 1. Everything is **cumulative for the response in flight**, never a one-shot delta. A dropped progress event
 *    costs a reader one sample; it never loses tokens that cannot be reconstructed.
 * 2. Everything is **bounded**. The tail is clipped to `STREAM_PREVIEW_CHARS`: unbounded prose riding a per-second
 *    event is how a card stops updating at all.
 *
 * Pure by construction — no timers, no session, no fs — because it runs inside the child's event subscriber,
 * between the run and its `dispose()`. A malformed or unrecognised event costs a missing number and never the run.
 */

/** Which channel of a response an output event belongs to — it decides where a card prints {@link StreamProgress.tail}. */
export type StreamChannel = "thinking" | "text" | "toolCall";

/**
 * The response that is streaming right now: the live sibling of `GenerationStats`, and deliberately a separate
 * field rather than more digits on it. `generated` is measured by the provider and never moves backwards; this is
 * part-counted, part-estimated, and says so.
 *
 * It describes ONE response, and resets when the next begins, so a rate is drawn from within it — `outputTokens`
 * over `decodeMs` (or `ms` before the first token, which is prefill and no model's throughput) — never by
 * differentiating two samples that straddle a boundary. A cumulative series is `generated`'s job alone: adding the
 * in-flight estimate to it and reading the result as a series would step down by the estimation error every time a
 * response lands, which is a rate that vanishes on every turn for a reader that refuses a negative delta.
 */
export interface StreamProgress {
	/** The child's turn this response belongs to, 1-based — the same number `reasoning.ts` prints on a thought. */
	turn: number;
	/** ms from the request start to now, measured on the same clock as `generated.ms`. */
	ms: number;
	/**
	 * The part of {@link ms} after the first token arrived, so a decode speed can leave the prefill out. Absent
	 * while nothing has arrived, which is the difference between "still prefilling" and "writing at 0 t/s".
	 */
	decodeMs?: number;
	/** Output characters the stream has produced in this response, thinking and call arguments included. */
	chars: number;
	/**
	 * Output tokens so far: what the provider reported for this response when it has reported anything, else
	 * `chars / CHARS_PER_TOKEN`. {@link estimated} says which of the two a reader is dividing.
	 */
	outputTokens: number;
	/** True when the provider had named no token count yet, so {@link outputTokens} is the character estimate. */
	estimated: boolean;
	/** The channel that most recently produced output; absent before the first delta of the response. */
	channel?: StreamChannel;
	/** The tool whose call is being streamed; present while {@link channel} is `toolCall`, and only then. */
	tool?: string;
	/** The newest characters on {@link channel}, clipped to {@link STREAM_PREVIEW_CHARS}. */
	tail?: string;
}

/** The part of a pi `AssistantMessageEvent` this module can use; anything else is a no-op, not an error. */
export interface StreamEvent {
	type?: string;
	delta?: string;
	contentIndex?: number;
}

/** The part of the streaming partial message this module can use. */
export interface StreamMessage {
	content?: unknown;
	usage?: { output?: number };
	timestamp?: number;
}

export interface StreamTracker {
	/**
	 * Take note of the response a stream event belongs to: a caller sees `message_start`, and the turn number is the
	 * run's, not this module's. Idempotent per response, matched on the message's own start stamp — pi hands out a
	 * *copy* of the partial message with every event, so identity cannot be the key and the stamp is.
	 */
	begin(turn: number, message?: StreamMessage, atMs?: number): void;
	/**
	 * Count one stream event against the response in flight. A response that began without a `message_start` this
	 * run saw (a subscriber attached mid-flight) is created here instead, from the same stamp, so the cost of a
	 * missed start event is the event and not the numbers.
	 */
	offer(event: StreamEvent | undefined, message?: StreamMessage, atMs?: number, turn?: number): void;
	/** The response ended (or the run did): {@link sample} says nothing until the next `begin`. */
	end(): void;
	/** The counters for the response in flight, as of `atMs`; undefined while no response is streaming. */
	sample(atMs?: number): StreamProgress | undefined;
}

/** Characters per output token, the same starting ratio a frontend calibrates from. Never the answer, always a scale. */
export const CHARS_PER_TOKEN = 4;

/**
 * How much of the streaming text a progress event may carry.
 *
 * The number has to be worth *reading*, not just worth sampling: a frontend renders this tail as a window of
 * the lines the model is writing now, and a window has to survive the gap between two samples. At
 * {@link LIVE_PROGRESS_TICK_MS} a fast model advances 200-300 characters per event, so a budget of a few
 * hundred leaves the reader a ticker with nothing above the newest line. The transcript holds the whole run;
 * this holds a page of it. (`LIVE_PROGRESS_TICK_MS` in `child.ts` is that gap.)
 */
export const STREAM_PREVIEW_CHARS = 1_200;

/** How much is kept before clipping, so a clip is a `slice` and not a rebuild of every delta. */
const TAIL_BUFFER_CHARS = STREAM_PREVIEW_CHARS * 3;

/** Which channel an event type belongs to; `start`/`delta`/`end` of one channel all name the same one. */
function channelFor(type: string | undefined): StreamChannel | undefined {
	switch (type) {
		case "thinking_start":
		case "thinking_delta":
		case "thinking_end":
			return "thinking";
		case "text_start":
		case "text_delta":
		case "text_end":
			return "text";
		case "toolcall_start":
		case "toolcall_delta":
		case "toolcall_end":
			return "toolCall";
		default:
			return undefined;
	}
}

function finiteNumber(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/**
 * The moment a response began: the stamp its message carries, which pi writes when the request goes out and
 * copies along with every event, or the event's own moment when the message names nothing. Nothing is clamped
 * here, because the same value is the *key* a later event is matched on: clamping one place and not the other is
 * how a response gets mistaken for a new one. `sample` refuses a negative span instead.
 */
function startStamp(message: StreamMessage | undefined, atMs: number): number {
	return finiteNumber(message?.timestamp) ?? atMs;
}

/** The name of the tool being streamed, off the partial message: pi fills `name` at `toolcall_start`. */
function toolNameAt(message: StreamMessage | undefined, index: number | undefined): string | undefined {
	if (!message || !Array.isArray(message.content)) return undefined;
	const at = index === undefined ? message.content.length - 1 : index;
	const part = message.content[at] as { type?: string; name?: unknown } | undefined;
	return part?.type === "toolCall" && typeof part.name === "string" && part.name ? part.name : undefined;
}

/**
 * Keep the END of a tail: the newest characters are the interesting ones, and an ellipsis belongs at the front.
 * A budget too small to hold both cannot hold an ellipsis, so it holds the last characters it can fit.
 *
 * The cut is by characters and never moves to a line boundary. A frontend windows this text into rows, and the
 * first row of a stream tail genuinely *is* a fragment of a line still being written — dropping it to make the
 * window tidy would throw away characters the reader has otherwise no way to see, and the ellipsis already says
 * where the sentence started.
 */
export function clipTail(text: string, maxChars: number): string {
	if (text.length <= maxChars) return text;
	if (maxChars < 2) return maxChars > 0 ? text.slice(-maxChars) : "";
	return `…${text.slice(-(maxChars - 1))}`;
}

interface LiveResponse {
	/** pi's own request-start stamp; the clock `ms` and `decodeMs` are measured from, and the key of the response. */
	startedAt: number;
	firstTokenAt?: number;
	turn: number;
	chars: number;
	/** `usage.output` as the provider last reported it for this response; 0 until it says anything. */
	reported: number;
	channel?: StreamChannel;
	tool?: string;
	/** The content slot the tail belongs to; a new block starts a new tail. */
	index?: number;
	tail: string;
}

/**
 * The live counters for one child run: one response is tracked at a time, which is all a child does — it is a
 * single sequential session, so a second `begin` while one is in flight means the first one ended without an event
 * and the newer numbers are the truth.
 */
export function createStreamTracker(): StreamTracker {
	let live: LiveResponse | undefined;

	const start = (turn: number, message: StreamMessage | undefined, atMs: number): LiveResponse => ({
		startedAt: startStamp(message, atMs),
		turn,
		chars: 0,
		reported: 0,
		tail: "",
	});

	return {
		begin(turn, message, atMs = Date.now()) {
			// The same response announced twice: keep the count, take the newer turn number, which a run that started
			// tracking late can now state correctly.
			if (live && live.startedAt === startStamp(message, atMs)) {
				live.turn = turn;
				return;
			}
			live = start(turn, message, atMs);
		},

		offer(event, message, atMs = Date.now(), turn) {
			// No response in flight, or an event whose response began after the one being tracked: this event is the
			// first evidence of one, so the clock starts from the stamp the message carries, exactly as a
			// `message_start` would have started it. An un-stamped message keeps the response already in flight, which
			// is what makes a runtime that copies its events without a stamp count characters instead of resetting.
			const stamp = finiteNumber(message?.timestamp);
			if (!live || (stamp !== undefined && stamp > live.startedAt)) live = start(turn ?? live?.turn ?? 1, message, atMs);
			// Usage is the provider's own word against my character count, and it only ever grows within a response.
			const reported = finiteNumber(message?.usage?.output);
			if (reported !== undefined && reported > live.reported) live.reported = reported;
			const channel = channelFor(event?.type);
			if (!channel) return;
			live.channel = channel;
			const index = finiteNumber(event?.contentIndex) ?? live.index;
			if (index !== live.index) {
				live.index = index;
				live.tail = "";
			}
			if (channel === "toolCall") {
				// The name arrives with the block, so an event before it names nothing: keep the previous answer rather
				// than invent one, and clear it when the response moves to another channel — a child that wrote a call
				// and then wrote its report is not calling anything, and a card told `bash` would keep saying so.
				const name = toolNameAt(message, index);
				if (name) live.tool = name;
			} else {
				live.tool = undefined;
			}
			const delta = typeof event?.delta === "string" ? event.delta : "";
			if (!delta) return;
			live.firstTokenAt ??= atMs;
			live.chars += delta.length;
			live.tail = `${live.tail}${delta}`.slice(-TAIL_BUFFER_CHARS);
		},

		end() {
			live = undefined;
		},

		sample(atMs = Date.now()) {
			if (!live) return undefined;
			// The estimate is what is known *now*; the reported count is what the provider has actually counted, and
			// some providers report as they go rather than only at the end. The larger of the two is the honest figure,
			// and taking it is what stops a consumer's running total stepping backwards inside one response.
			const estimate = Math.ceil(live.chars / CHARS_PER_TOKEN);
			const outputTokens = Math.max(estimate, live.reported);
			// `estimated` means "this count is not the provider's alone": true whenever the estimate won.
			const estimated = outputTokens > live.reported;
			return {
				turn: live.turn,
				ms: Math.max(0, atMs - live.startedAt),
				...(live.firstTokenAt === undefined ? {} : { decodeMs: Math.max(0, atMs - live.firstTokenAt) }),
				chars: live.chars,
				outputTokens,
				estimated,
				...(live.channel ? { channel: live.channel } : {}),
				...(live.tool ? { tool: live.tool } : {}),
				...(live.tail ? { tail: clipTail(live.tail, STREAM_PREVIEW_CHARS) } : {}),
			};
		},
	};
}
