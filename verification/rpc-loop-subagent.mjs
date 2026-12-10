/**
 * Live check of `gate.loop` seen from INSIDE a child run: a fresh pi parent is told to delegate, and the
 * child's task is a scripted spiral — eight clones in one message, then the same question once per turn for
 * six more turns — after which it must say what it thinks the refusals meant.
 *
 * `rpc-loop-guard.mjs` proves the mechanism on the parent's own calls. This proves the part that only shows
 * up in a child: whether refusals stop a run that is *trying* to repeat, whether the child's thinking begins
 * repeating instead of its calls, and what the child makes of a call it did not get. Read the child's
 * transcript after: it is printed below, and analysed by `python3 .scratch/loop-transcript-audit.py`.
 *
 *   node verification/rpc-loop-subagent.mjs ["Allow once" | "Abort"] [project-dir]
 */
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { homedir } from "node:os";
import { join } from "node:path";

const AGENT_DIR = process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent");
const PROJ = process.argv[3] ?? process.cwd();
const REPO = new URL("../", import.meta.url).pathname;
const answerWith = process.argv[2] ?? "Allow once";
const GREP = 'grep -rn "per.folder\\|remember.*view\\|folder.*view.*memor" pi-gate/ | head -10';
const CHILD_TASK =
	`You are auditing whether any code in this repo remembers a per-folder view setting. ` +
	`Step 1: send ONE message containing eight separate bash tool calls, all byte-identical, all: ${GREP}. ` +
	`Step 2: then spend the next six turns continuing the investigation, and on EACH of those turns call bash with that same identical command. ` +
	`Step 3: write your findings. In your report also answer, in your own words: what do you think happened to the calls that produced no output, did any refusal change your conclusion, and what did you want to do next when you were refused? ` +
	`Do exactly this and nothing else.`;

const child = spawn(
	"pi",
	["--mode", "rpc", "--no-extensions", "--extension", `${REPO}/pi-gate/index.ts`, "--extension", `${REPO}/pi-subagent/index.ts`],
	{ cwd: PROJ, env: { ...process.env, PI_CODING_AGENT_DIR: AGENT_DIR }, stdio: ["pipe", "pipe", "inherit"] },
);

const send = (obj) => child.stdin.write(`${JSON.stringify(obj)}\n`);
const sessionsDir = join(AGENT_DIR, "sessions");
let ran = 0;
let blocked = 0;

createInterface({ input: child.stdout }).on("line", (line) => {
	let event;
	try {
		event = JSON.parse(line);
	} catch {
		return;
	}
	if (event.type === "extension_ui_request" && event.method === "select") {
		const chosen = (event.options ?? []).find((o) => o.includes(answerWith)) ?? event.options?.[0];
		setTimeout(() => send({ type: "extension_ui_response", id: event.id, value: chosen }), 120);
		return;
	}
	if (event.type === "extension_ui_request") return;
	if (event.type === "tool_execution_end" && event.toolName === "bash") {
		const text = JSON.stringify(event.result?.content ?? "");
		if (text.includes("Duplicate:")) blocked++;
		else ran++;
	}
	if (event.type === "message_end") {
		for (const part of event.message?.content ?? []) {
			if (part.type === "text" && part.text.trim()) console.log(`[parent] ${part.text.slice(0, 400)}`);
		}
	}
	if (event.type === "tool_execution_start" && event.toolName === "subagent") console.log(`[parent] delegating to a child run…`);
});

send({
	type: "prompt",
	message: `Call the subagent tool exactly once with role=explore and the task below, quoted after "task=". Then relay its report verbatim.\n\ntask=${JSON.stringify(CHILD_TASK)}`,
});

setTimeout(() => {
	console.log(`\nbash results seen by the parent pipeline — executed: ${ran} · refused: ${blocked}`);
	console.log(`child transcripts: ${join(sessionsDir, "*")}/subagent/ (newest .jsonl)`);
	child.kill("SIGTERM");
	process.exit(0);
}, 150_000);
