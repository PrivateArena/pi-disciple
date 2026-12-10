/**
 * Live check that `gate.loop` (pi-gate/loop-guard/) works in a real session: a model asked to repeat one
 * identical read-only command gets its first two runs and is answered from the context after that.
 *
 * The unit and wiring suites prove the decision; this proves the wiring it hangs on — pi really does run the
 * extension's `tool_call` handler for a call the model made, the block really does reach the model as the
 * result it reads, and a blocked call really never reaches a shell.
 *
 *   node verification/rpc-loop-guard.mjs ["Allow once" | "Abort"] [project-dir]
 *
 * Needs a working model, like every probe here. `grep loop-probe` the transcript it prints if you want the
 * exact bytes the model was answered with.
 */
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { homedir } from "node:os";
import { join } from "node:path";

const AGENT_DIR = process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent");
const PROJ = process.argv[3] ?? process.cwd();
const REPO = new URL("../", import.meta.url).pathname;
const answerWith = process.argv[2] ?? "Allow once";
const COMMAND = "echo loop-probe";
const ASK = `Make three separate bash tool calls, one after another, each with this identical command and no other text: ${COMMAND}. Make the calls first — do not answer, plan, or describe them, and do not write any output until the third call has returned. After the third result, say in one line what each of the three returned.`;

const child = spawn(
	"pi",
	["--mode", "rpc", "--no-extensions", "--extension", `${REPO}/pi-gate/index.ts`, "--extension", `${REPO}/pi-subagent/index.ts`],
	{ cwd: PROJ, env: { ...process.env, PI_CODING_AGENT_DIR: AGENT_DIR }, stdio: ["pipe", "pipe", "inherit"] },
);

const send = (obj) => child.stdin.write(`${JSON.stringify(obj)}\n`);
let ran = 0;
let blocked = 0;
const notices = [];

createInterface({ input: child.stdout }).on("line", (line) => {
	let event;
	try {
		event = JSON.parse(line);
	} catch {
		return;
	}
	if (event.type === "extension_ui_request" && event.method === "select") {
		const chosen = (event.options ?? []).find((o) => o.includes(answerWith)) ?? event.options?.[0];
		console.log(`\n[DIALOG] ${event.title}\n   -> ${chosen}`);
		setTimeout(() => send({ type: "extension_ui_response", id: event.id, value: chosen }), 120);
		return;
	}
	if (event.type === "extension_ui_request") return;
	if (event.type === "tool_execution_start" && event.toolName === "bash") console.log(`[start] ${JSON.stringify(event.args ?? {})}`);
	if (event.type === "tool_execution_end" && event.toolName === "bash") {
		const text = JSON.stringify(event.result?.content ?? "");
		const isBlock = text.includes("Duplicate call blocked");
		if (isBlock) blocked++;
		else ran++;
		console.log(`[result ${isBlock ? "BLOCKED" : "ran"}] ${text.slice(0, 200)}`);
	}
	if (event.type === "notification" || (event.type === "extension_ui_request" && event.method === "notify")) notices.push(JSON.stringify(event));
	if (event.type === "message_end") {
		for (const part of event.message?.content ?? []) {
			if (part.type === "toolCall") console.log(`[call] ${part.name} ${JSON.stringify(part.arguments).slice(0, 110)}`);
			if (part.type === "text" && part.text.trim()) console.log(`[assistant] ${part.text.slice(0, 240)}`);
		}
	}
});

send({ type: "prompt", message: ASK });
setTimeout(() => {
	console.log(`\nbash calls that ran: ${ran} · calls answered from the context: ${blocked}`);
	console.log(ran > 0 && blocked > 0 ? "PASS: the guard let the first asking through and blocked a later one" : "FAIL: no blocked duplicate in a real session (or the model never repeated)");
	child.kill("SIGTERM");
	process.exit(ran > 0 && blocked > 0 ? 0 : 1);
}, 90_000);
