/**
 * Live check: does `gate.supervisor` really keep a run alive when the model stops on a thinking-only answer?
 *
 * The unit tests (`pi-gate/__tests__/supervisor.test.ts`) prove what the detectors fire on and what the
 * pipeline returns. One claim is left unproven by them, and it is the whole point of the feature: that Pi
 * accepts a `turn_end` boundary result of `{ entries: [custom_message], continue: true }` after a message
 * that carries no text and no tool call, runs another turn, and delivers that continuation to the model.
 * That claim lives in Pi's own loop, so only the real chain can settle it.
 *
 * The stall reproduced here is the reported one: a local model streamed its reasoning, opened a tool call
 * the inference server dropped ("a tool call was still open when the generation ended"), and the client
 * saw a thinking-only `stop` message — after which the session sat idle until a human typed "Continue".
 *
 * So this runs: `pi-gate/index.ts` loaded as an extension by `createAgentSession` → Pi's agent loop → Pi's
 * `turn_end` boundary dispatch → Pi's `openai-completions` adapter → HTTP, against a fake server playing
 * the broken model. No provider, no quota, no network: the "server" is this file, and `PI_CODING_AGENT_DIR`
 * points at a scratch dir, so nothing touches `~/.pi/agent`.
 *
 * Two scenarios, because a continuation is only meaningful next to its absence:
 *
 *   supervisor on (default) → the run continues and the second request carries the continuation
 *   supervisor off          → the run stops on the thinking-only message, which is the bug being fixed
 *
 *   node verification/supervisor-turn-end.mjs
 */

import { createServer } from "node:http";
import { mkdirSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { makeTemp } from "./temp-sandbox.mjs";

const REPO = join(import.meta.dirname, "..");

/** What the broken model writes on its first turn: reasoning, then a stop with nothing visible. */
const STALL_THINKING = "Docs okay. Now the major concern is the lastModel scope. I'll inspect the current config writer.";

/** What it writes once it has been asked to continue. */
const FINAL_ANSWER = "The writer is in the right place; 41 tests pass.";

let requests = [];
let turns = 0;

const server = createServer((req, res) => {
	let body = "";
	req.on("data", (chunk) => (body += chunk));
	req.on("end", () => {
		const parsed = JSON.parse(body || "{}");
		requests.push(parsed);
		res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "close" });
		const send = (payload) => res.write(`data: ${JSON.stringify({ id: "resp-fake", object: "chat.completion.chunk", created: 1, model: parsed.model, choices: [payload] })}\n\n`);
		if (++turns === 1) {
			send({ index: 0, delta: { role: "assistant", reasoning_content: STALL_THINKING }, finish_reason: null });
			send({ index: 0, delta: {}, finish_reason: "stop" });
		} else {
			send({ index: 0, delta: { role: "assistant", content: FINAL_ANSWER }, finish_reason: null });
			send({ index: 0, delta: {}, finish_reason: "stop" });
		}
		if (parsed.stream_options?.include_usage) {
			res.write(`data: ${JSON.stringify({ id: "resp-fake", object: "chat.completion.chunk", created: 1, model: parsed.model, choices: [], usage: { prompt_tokens: 10, completion_tokens: 8, total_tokens: 18 } })}\n\n`);
		}
		res.end("data: [DONE]\n\n");
	});
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const port = server.address().port;

/** A scratch agent dir with the real `pi-gate` loaded as an extension — its `.ts` files symlinked in. */
function makeAgentDir() {
	const dir = makeTemp("pi-supervisor-agent-");
	const ext = join(dir, "extensions", "pi-gate");
	mkdirSync(ext, { recursive: true });
	for (const entry of readdirSync(join(REPO, "pi-gate"), { withFileTypes: true })) {
		if (entry.name.startsWith("__")) continue;
		if (entry.isFile() && entry.name.endsWith(".ts")) symlinkSync(join(REPO, "pi-gate", entry.name), join(ext, entry.name));
		// Sub-packages are imported by relative path, so they must travel with the entry file.
		if (entry.isDirectory()) symlinkSync(join(REPO, "pi-gate", entry.name), join(ext, entry.name));
	}
	writeFileSync(
		join(dir, "models.json"),
		JSON.stringify({
			providers: {
				echo: {
					baseUrl: `http://127.0.0.1:${port}/v1`,
					api: "openai-completions",
					apiKey: "test-key",
					models: [{ id: "fake", name: "Fake", input: ["text"], reasoning: true, contextWindow: 100_000, maxTokens: 2048 }],
				},
			},
		}),
	);
	return dir;
}

const { createAgentSession, ModelRuntime } = await import("@earendil-works/pi-coding-agent");

/** One run of the real chain: load pi-gate as an extension, ask, and report what the server was sent. */
async function probe(supervisor) {
	requests = [];
	turns = 0;
	const dir = makeAgentDir();
	const config = { gate: { enabled: true, permission: { "*": "allow" }, ...(supervisor === undefined ? {} : { supervisor }) }, subagent: { enabled: false } };
	// The shared config file lives under the package slug, not under either extension's folder.
	mkdirSync(join(dir, "extensions", "pi-disciple"), { recursive: true });
	writeFileSync(join(dir, "extensions", "pi-disciple", "config.json"), JSON.stringify(config, null, 2));
	process.env.PI_CODING_AGENT_DIR = dir;

	const runtime = await ModelRuntime.create({ authPath: join(dir, "auth.json"), modelsPath: join(dir, "models.json") });
	const model = runtime.getModel("echo", "fake");
	if (!model) throw new Error("the fake model was not registered");
	const cwd = makeTemp("pi-supervisor-cwd-");
	const { session, extensionsResult } = await createAgentSession({ cwd, agentDir: dir, modelRuntime: runtime, model, noTools: "all" });
	if (extensionsResult.errors?.length) throw new Error(`extension load errors: ${extensionsResult.errors.map((e) => `${e.path}: ${e.error}`).join(" | ")}`);
	if (!extensionsResult.extensions.some((e) => String(e.path ?? "").includes("pi-gate"))) {
		throw new Error(`pi-gate was not loaded as an extension (loaded: ${extensionsResult.extensions.map((e) => e.path).join(", ") || "none"})`);
	}
	const assistantTexts = [];
	const sub = session.subscribe((event) => {
		if (event.type === "message_end" && event.message.role === "assistant") {
			assistantTexts.push(event.message.content.map((block) => block.text ?? block.type).join(""));
		}
	});
	await session.prompt("finish the review");
	sub();
	session.dispose();
	return { requests: [...requests], assistantTexts };
}

let ok = true;
const check = (label, pass, detail = "") => {
	console.log(`${pass ? "ok  " : "FAIL"}  ${label}${detail ? ` — ${detail}` : ""}`);
	if (!pass) ok = false;
};

console.log("scenario 1: gate.supervisor on (default remind)");
const on = await probe(undefined);
for (const [i, r] of on.requests.entries()) console.log(`  request ${i + 1}: ${r.messages.map((m) => m.role).join(" → ")}`);
const continuation = on.requests[1]?.messages?.find((m) => JSON.stringify(m).includes("Continue from where it left off"));
check("the run continued past the thinking-only stop", on.requests.length === 2, `requests: ${on.requests.length}`);
check("the continuation reached the model", !!continuation);
check("it arrives as a user message", continuation?.role === "user", `role: ${continuation?.role}`);
check("it quotes where the message stopped", JSON.stringify(continuation).includes("stopped here"));
check("the thinking is still in context", JSON.stringify(on.requests[1]?.messages).includes("I'll inspect the current config writer"));
check("the run finished on the answer, not the stall", on.assistantTexts.at(-1) === FINAL_ANSWER, `last text: ${JSON.stringify(on.assistantTexts.at(-1))}`);
check("the model spoke twice: the stall, then the answer", on.assistantTexts.length === 2, `turns: ${on.assistantTexts.length}`);

console.log("\nsenario 2: gate.supervisor off");
const off = await probe({ enabled: false });
for (const [i, r] of off.requests.entries()) console.log(`  request ${i + 1}: ${r.messages.map((m) => m.role).join(" → ")}`);
check("without the supervisor the run stops on the thinking-only message", off.requests.length === 1, `requests: ${off.requests.length}`);
check("and nothing was ever continued", !JSON.stringify(off.requests).includes("Continue from where it left off"));
check("and the human got the bare stall as the answer", off.assistantTexts.at(-1) === "thinking", `last: ${JSON.stringify(off.assistantTexts.at(-1))}`);

server.close();
process.exit(ok ? 0 : 1);
