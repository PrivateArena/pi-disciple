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
const ASK = `Reply with a single message that contains five separate bash tool calls and no text at all. Every one of them must use this identical command, character for character: ${COMMAND}. Do not answer before all five calls exist.`;

const child = spawn(
	"pi",
	["--mode", "rpc", "--no-extensions", "--extension", `${REPO}/pi-gate/index.ts`, "--extension", `${REPO}/pi-subagent/index.ts`],
	{ cwd: PROJ, env: { ...process.env, PI_CODING_AGENT_DIR: AGENT_DIR }, stdio: ["pipe", "pipe", "inherit"] },
);

const send = (obj) => child.stdin.write(`${JSON.stringify(obj)}\n`);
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
		console.log(`\n[DIALOG] ${event.title}\n   -> ${chosen}`);
		setTimeout(() => send({ type: "extension_ui_response", id: event.id, value: chosen }), 120);
		return;
	}
	if (event.type === "extension_ui_request") return;
	if (event.type === "tool_execution_start" && event.toolName === "bash") console.log(`[start] ${JSON.stringify(event.args ?? {})}`);
	if (event.type === "tool_execution_end" && event.toolName === "bash") {
		const text = JSON.stringify(event.result?.content ?? "");
		const isBlock = text.includes("Duplicate:");
		if (isBlock) {
			blocked++;
			const note = /Duplicate:[^"]*"/.exec(text)?.[0] ?? "";
			console.log(`[BLOCKED ${note.length - 1} bytes of note instead of the result] ${note.slice(0, 150)}`);
		} else {
			ran++;
			console.log(`[ran] ${text.slice(0, 120)}`);
		}
	}
	if (event.type === "message_end") {
		for (const part of event.message?.content ?? []) {
			if (part.type === "toolCall") console.log(`[call] ${part.name} ${JSON.stringify(part.arguments).slice(0, 110)}`);
			if (part.type === "text" && part.text.trim()) console.log(`[assistant] ${part.text.slice(0, 240)}`);
		}
	}
});

send({ type: "prompt", message: ASK });
setTimeout(() => {
	console.log(`\nbash calls that ran: ${ran} · answered from the context: ${blocked}`);
	// One run is the streak rule (a clone asked with nothing in between gets one); two is `maxRepeats` for a
	// re-ask that had something else in between. Either way the point is that a later copy never executes.
	console.log(blocked > 0 && ran >= 1 && ran <= 2 ? `PASS: ${ran} executed, ${blocked} never reached a shell` : "FAIL: the guard did not answer a duplicate in a real session");
	child.kill("SIGTERM");
	process.exit(blocked > 0 && ran >= 1 && ran <= 2 ? 0 : 1);
}, 90_000);
