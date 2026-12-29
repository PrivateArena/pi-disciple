/**
 * Live reproduction of a human cancelling a child *while it writes its report*, and of a cancel that lands
 * between tool calls. The question this file exists for: what survives, and where does it land?
 *
 * `final-report.ts` refuses to run its tool-less rescue turn on an aborted run (`skip: "aborted"`), so an abort
 * during the report stream leaves whatever the provider had already finalized. Whether a partial in-flight
 * message survives `session.abort()` at all — in `session.messages`, in the transcript JSONL, and in the spilled
 * `.report.md` — is pi's behavior, not ours, and no unit test here can see it.
 *
 *   node verification/subagent-abort-report.mjs
 *
 * Three scenarios, all real `pi` chains against a fake streaming server:
 *
 *   1. cancel while the child is mid-sentence in its report stream
 *   2. cancel while a tool call is executing and the child has written no text yet
 *   3. cancel while the tool-less final turn (`final-report.ts`) is writing the report
 */

import { createServer } from "node:http";
import { existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { makeTemp } from "./temp-sandbox.mjs";

const REPO = join(import.meta.dirname, "..");

/** Words the child keeps writing until its socket closes. */
const REPORT_WORDS = "FINDINGS pool.rs line 134 holds the sticky vec and the counters vec are the only mutable state the reload path touches and the import must".split(" ");
const PARTIAL_HEAD = "FINDINGS pool.rs line 134";

const isChild = (body) => JSON.stringify(body.messages?.[0] ?? "").includes("subagent working in");

let script = { parent: [], parentIndex: 0, child: null };
/** The probe's hook, called per child request so it can schedule the cancel where it knows the stream is open. */
let onRequest = null;

const server = createServer((req, res) => {
	let body = "";
	req.on("data", (chunk) => (body += chunk));
	req.on("end", () => {
		const parsed = JSON.parse(body || "{}");
		const child = isChild(parsed);
		const handler = child ? script.child : script.parent[script.parentIndex++];
		if (!handler) return send(res, parsed, { text: "UNSCRIPTED REQUEST" });
		handler(parsed, (choice) => {
			if (choice.stream) return streamReport(res, parsed, choice);
			send(res, parsed, choice);
		});
	});
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const port = server.address().port;

const chunk = (parsed, delta, finishReason = null) =>
	`data: ${JSON.stringify({ id: "resp-fake", object: "chat.completion.chunk", created: 1, model: parsed.model, choices: [{ index: 0, delta, finish_reason: finishReason }] })}\n\n`;

function send(res, parsed, choice) {
	onRequest?.(parsed, choice);
	res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "close" });
	if (choice.toolCall) {
		res.write(chunk(parsed, { role: "assistant", tool_calls: [{ index: 0, id: choice.toolCall.id ?? "call_fake", type: "function", function: { name: choice.toolCall.name, arguments: JSON.stringify(choice.toolCall.args ?? {}) } }] }));
		res.write(chunk(parsed, {}, "tool_calls"));
	} else {
		res.write(chunk(parsed, { role: "assistant", content: choice.text }));
		res.write(chunk(parsed, {}, "stop"));
	}
	res.end("data: [DONE]\n\n");
}

/** Open-ended stream: a word every 120 ms, no finish reason, until the client hangs up. */
function streamReport(res, parsed, choice) {
	res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "close" });
	let i = 0;
	const timer = setInterval(() => {
		if (i < REPORT_WORDS.length) res.write(chunk(parsed, { role: "assistant", content: `${REPORT_WORDS[i++]} ` }));
	}, 120);
	res.on("close", () => clearInterval(timer));
	onRequest?.(parsed, choice);
}

function linkExtension(src, dest) {
	mkdirSync(dest, { recursive: true });
	for (const entry of readdirSync(src, { withFileTypes: true })) {
		if (entry.name === "__tests__") continue;
		if (entry.isDirectory()) linkExtension(join(src, entry.name), join(dest, entry.name));
		else if (entry.name.endsWith(".ts") || entry.name.endsWith(".json")) symlinkSync(join(src, entry.name), join(dest, entry.name));
	}
}

function makeAgentDir() {
	const dir = makeTemp("pi-subagent-abort-agent-");
	for (const name of ["pi-gate", "pi-subagent"]) linkExtension(join(REPO, name), join(dir, "extensions", name));
	writeFileSync(
		join(dir, "models.json"),
		JSON.stringify({
			providers: {
				echo: {
					baseUrl: `http://127.0.0.1:${port}/v1`,
					api: "openai-completions",
					apiKey: "test-key",
					models: [{ id: "fake", name: "Fake", input: ["text"], reasoning: false, contextWindow: 100_000, maxTokens: 2048 }],
				},
			},
		}),
	);
	mkdirSync(join(dir, "extensions", "pi-disciple"), { recursive: true });
	writeFileSync(
		join(dir, "extensions", "pi-disciple", "config.json"),
		JSON.stringify({
			gate: { enabled: true, permission: { "*": "allow" } },
			subagent: {
				enabled: true,
				defaultRole: "general-purpose",
				askToExtend: false,
				debugLog: true,
				debugLogDir: join(dir, "child-logs"),
				roles: { "general-purpose": { tools: ["bash"], maxTurns: 8, timeoutMinutes: 5 } },
			},
		}, null, 2),
	);
	return dir;
}

const { createAgentSession, ModelRuntime } = await import("@earendil-works/pi-coding-agent");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function probe({ childReply, cancel, settleMs = 25_000 }) {
	const agentDir = makeAgentDir();
	process.env.PI_CODING_AGENT_DIR = agentDir;
	const runtime = await ModelRuntime.create({ authPath: join(agentDir, "auth.json"), modelsPath: join(dir_models(agentDir)) });
	const model = runtime.getModel("echo", "fake");
	const cwd = makeTemp("pi-subagent-abort-cwd-");
	const { session, extensionsResult } = await createAgentSession({ cwd, agentDir, modelRuntime: runtime, model });
	if (extensionsResult.errors?.length) throw new Error(`extension load errors: ${extensionsResult.errors.map((e) => `${e.path}: ${e.error}`).join(" | ")}`);

	script = {
		parentIndex: 0,
		child: childReply,
		parent: [
			(_b, reply) => reply({ toolCall: { id: "call_sub", name: "subagent", args: { role: "general-purpose", task: "read src/ with bash and report" } } }),
			(_b, reply) => reply({ text: "PARENT RELAYED IT" }),
		],
	};

	let toolResult = "";
	let toolDetails;
	let toolEnded = false;
	let childRequests = 0;
	const sub = session.subscribe((event) => {
		if (event.type !== "tool_execution_end" || event.toolName !== "subagent") return;
		toolEnded = true;
		toolResult = (event.result?.content ?? []).map((p) => p.text ?? "").join("\n");
		toolDetails = event.result?.details;
	});

	onRequest = (body, choice) => {
		childRequests++;
		cancel({ session, choice });
	};
	const prompt = session.prompt("Call the subagent tool exactly once, then relay its answer.", { expandPromptTemplates: false }).catch(() => undefined);
	const settled = await Promise.race([prompt.then(() => true), sleep(settleMs).then(() => false)]);
	await sleep(150);
	sub();
	session.dispose();

	const sessionFile = toolDetails?.childSessionFile;
	const reportFile = toolDetails?.reportFile;
	return {
		toolResult,
		toolDetails,
		toolEnded,
		settled,
		childRequests,
		sessionFile,
		transcript: sessionFile && existsSync(sessionFile) ? readFileSync(sessionFile, "utf8") : undefined,
		reportFile,
		report: reportFile && existsSync(reportFile) ? readFileSync(reportFile, "utf8") : undefined,
		lines: readLog(agentDir),
	};
}

const dir_models = (agentDir) => join(agentDir, "models.json");

function readLog(agentDir) {
	const dir = join(agentDir, "child-logs");
	if (!existsSync(dir)) return [];
	const logs = readdirSync(dir).filter((n) => n.endsWith(".jsonl"));
	if (!logs.length) return [];
	return readFileSync(join(dir, logs[0]), "utf8").trim().split("\n").map((l) => JSON.parse(l));
}

function childScript(replies) {
	let turn = 0;
	return (body, reply) => reply((replies[turn++] ?? (() => ({ text: "SCRIPT OVER" })))(body));
}

let ok = true;
const check = (label, pass, detail = "") => {
	console.log(`${pass ? "ok  " : "FAIL"}  ${label}${detail ? ` — ${detail}` : ""}`);
	if (!pass) ok = false;
};

/** The header of a spilled report, or "" when there is no file. */
const headerOf = (text) => (text ?? "").split("---")[1] ?? "";

console.log("scenario 1: cancel while the child is mid-sentence in its report");
const s1 = await probe({
	childReply: childScript([
		() => ({ toolCall: { id: "call_bash", name: "bash", args: { command: "ls" } } }),
		() => ({ stream: true }),
	]),
	cancel: ({ session, choice }) => {
		if (!choice.stream) return;
		setTimeout(() => void session.abort().catch(() => undefined), 700);
	},
});
console.log(`  parent read: ${JSON.stringify(s1.toolResult.slice(0, 150))}`);
console.log(`  exit=${s1.toolDetails?.exit} source=${s1.toolDetails?.reportSource} report=${s1.reportFile ? "written" : "none"}`);
check("the parent's turn settled", s1.settled);
check("the run reported as aborted", s1.toolDetails?.exit === "aborted", `exit: ${s1.toolDetails?.exit}`);
check("the partial report survived into the parent's copy", s1.toolResult.includes(PARTIAL_HEAD));
check("a report file was written", !!s1.reportFile, String(s1.reportFile));
check("the partial report survived into the report file", (s1.report ?? "").includes(PARTIAL_HEAD));
check("its header says the run was aborted", /exit: aborted/.test(headerOf(s1.report)));
check("and calls the text salvaged", /report: salvaged/.test(headerOf(s1.report)), (headerOf(s1.report).match(/report: \w+/) ?? [])[0]);
check("no rescue turn was asked for", s1.lines.find((l) => l.kind === "report_check")?.detail?.skip === "aborted", JSON.stringify(s1.lines.find((l) => l.kind === "report_check")?.detail ?? {}));
check("the transcript JSONL exists", !!s1.transcript, `${(s1.transcript ?? "").length} bytes`);
// An aborted message stops mid-sentence, and the run's own exit says the text is cut: the file names where it ended.
check("the aborted partial names its seam", /cut: "/.test(s1.report ?? ""));

console.log("\nscenario 2: cancel while a tool call is executing, before the child wrote a word");
const s2 = await probe({
	childReply: childScript([
		() => ({ toolCall: { id: "call_bash", name: "bash", args: { command: "sleep 5" } } }),
		() => ({ text: "REPORT THAT NEVER MATTERS: everything finished." }),
	]),
	cancel: ({ session, choice }) => {
		if (!choice.toolCall) return;
		setTimeout(() => void session.abort().catch(() => undefined), 700);
	},
});
check("the run left no text at all", s2.lines.find((l) => l.kind === "run_end")?.detail?.reportChars === 0, JSON.stringify(s2.lines.find((l) => l.kind === "run_end")?.detail ?? {}));
console.log(`  parent read: ${JSON.stringify(s2.toolResult.slice(0, 150))}`);
console.log(`  exit=${s2.toolDetails?.exit} source=${s2.toolDetails?.reportSource} report=${s2.reportFile ? "written" : "none"}`);
check("the parent's turn settled", s2.settled);
check("the run reported as aborted", s2.toolDetails?.exit === "aborted", `exit: ${s2.toolDetails?.exit}`);
check("a stub report file now names the transcript as the only copy", !!s2.reportFile && (s2.report ?? "").includes(s2.sessionFile ?? "\u0000"), String(s2.reportFile));
check("its header counts the work", /exit: aborted/.test(headerOf(s2.report)) && /toolCalls: [1-9]/.test(headerOf(s2.report)), headerOf(s2.report));
check("the transcript — the only copy of its findings — exists", !!s2.transcript, `${(s2.transcript ?? "").length} bytes`);

console.log("\nscenario 3: cancel while the tool-less final turn writes the report");
const s3 = await probe({
	childReply: childScript([
		() => ({ text: "Now I'll write the code. Starting with deps and lib.rs:\n[Tool call: bash]" }),
		() => ({ text: "Now I'll write the code. Starting with deps and lib.rs:\n[Tool call: bash]" }),
		() => ({ text: "Now I'll write the code. Starting with deps and lib.rs:\n[Tool call: bash]" }),
		({ tools }) => (tools?.length ? { text: "Now I'll write the code.\n[Tool call: bash]" } : { stream: true }),
	]),
	cancel: ({ session, choice }) => {
		if (!choice.stream) return;
		setTimeout(() => void session.abort().catch(() => undefined), 500);
	},
});
console.log(`  parent read: ${JSON.stringify(s3.toolResult.slice(0, 150))}`);
console.log(`  exit=${s3.toolDetails?.exit} source=${s3.toolDetails?.reportSource} report=${s3.reportFile ? "written" : "none"}`);
check("the parent's turn settled", s3.settled);
check("the half-written rescue report reached the parent", s3.toolResult.includes(PARTIAL_HEAD), s3.toolResult.slice(0, 80));
check("a report file was written", !!s3.reportFile, String(s3.reportFile));
check("its header says the run was aborted", /exit: aborted/.test(headerOf(s3.report)));

server.close();
process.exit(ok ? 0 : 1);
