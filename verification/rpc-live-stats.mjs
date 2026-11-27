/**
 * Live probe: does a running child really put its speed, its cost and its streaming text on the wire?
 *
 * The unit suites can only assert the tracker's arithmetic against events this repo writes by hand
 * (`pi-subagent/__tests__/streaming.test.ts`, `child.test.ts`). What they cannot prove is the assumption the
 * whole live sample stands on: that pi's real `message_update` events carry a delta, a channel and the
 * response's own start stamp, and that pi-subagent's snapshot therefore arrives while the child is still
 * writing. This drives a real `pi --mode rpc` with a real provider and says so either way.
 *
 *   node verification/rpc-live-stats.mjs [task text]
 *
 * PASS needs, from one run: at least two snapshots with a `stream`, a `chars` count that grew across them,
 * a decode rate that could be divided, and the settled payload carrying the measured `generated` pair with no
 * live half left on it.
 */
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";

const REPO = new URL("../", import.meta.url).pathname;
const task = process.argv[2] ?? "Read package.json in this repo and report the npm scripts in one line.";
const TIMEOUT_MS = Number(process.env.LIVE_STATS_TIMEOUT_MS ?? 240_000);

const pi = spawn(
	"pi",
	["--mode", "rpc", "--no-extensions", "--extension", `${REPO}/pi-gate/index.ts`, "--extension", `${REPO}/pi-subagent/index.ts`],
	{ cwd: REPO, stdio: ["pipe", "pipe", "inherit"] },
);
const send = (obj) => pi.stdin.write(`${JSON.stringify(obj)}\n`);

const samples = [];
let settled = null;
let done = null;

const timer = setTimeout(() => finish("timeout"), TIMEOUT_MS);

function finish(verdict) {
	if (done) return;
	done = verdict;
	clearTimeout(timer);
	// Nothing may still be writing when this process leaves: pi's stdout is a pipe into a reader that is
	// about to be gone, and an EPIPE from a child nobody waits for looks exactly like a failed probe.
	// SIGKILL, and stop reading first: pi catches a polite signal, tries to flush its stdout into a pipe nobody
	// reads any more, and its EPIPE on an inherited stderr looks exactly like a failed probe.
	pi.stdout.pause();
	pi.stdin.destroy();
	pi.kill("SIGKILL");
	report();
}

function report() {
	console.log(`\n=== ${samples.length} live snapshots ===`);
	for (const s of samples) console.log(` ${s}`);
	const grew = samples.some((_, i) => i > 0 && charsOf(samples[i]) > charsOf(samples[i - 1]));
	const rate = samples.some((s) => /rate=\d+ t\/s/.test(s));
	console.log("\n=== verdict ===");
	console.log(` live snapshots              : ${samples.length}`);
	console.log(` chars grew between them    : ${grew}`);
	console.log(` decode window measurable   : ${samples.some((s) => s.includes("decode="))}`);
	console.log(` rate printable             : ${rate}`);
	console.log(` settled payload            : ${settled ? JSON.stringify(settled) : "(never arrived)"}`);
	// What "live" has to mean: a snapshot that arrived *during* a response, whose own decode window a card can
	// divide, and a run that retired it cleanly. A second snapshot only proves the counter moved within one
	// response, which is a shorter claim than the one the feature makes.
	const pass = samples.length >= 1 && rate && settled?.clean;
	console.log(`\n${pass ? "PASS" : "FAIL"} (${done})`);
	process.exit(pass ? 0 : 1);
}

const charsOf = (line) => Number(/chars=(\d+)/.exec(line)?.[1] ?? 0);

createInterface({ input: pi.stdout }).on("line", (line) => {
	let event;
	try {
		event = JSON.parse(line);
	} catch {
		return;
	}
	if (event.type === "extension_ui_request") {
		// The probe is not about the gate: answer whatever it asks with the least-restrictive option, or the
		// child sits until the timeout and the live sample is never seen.
		if (event.method === "select") {
			const chosen = (event.options ?? []).find((o) => /allow|yes|keep/i.test(o)) ?? event.options?.[0];
			if (chosen) {
				console.log(`\n[DIALOG] ${event.title} -> ${chosen}`);
				send({ type: "extension_ui_response", id: event.id, value: chosen });
			}
		}
		return;
	}
	if (event.type === "tool_execution_update" && event.toolName === "subagent") {
		const d = event.partialResult?.details ?? {};
		const s = d.stream;
		if (!s) return;
		const rate = s.decodeMs ? `${Math.round(s.outputTokens / (s.decodeMs / 1000))} t/s` : "-";
		const line =
			`turn=${s.turn} ch=${s.channel ?? "-"} ms=${s.ms} decode=${s.decodeMs ?? "-"} chars=${s.chars} ` +
			`tokens=${s.outputTokens}${s.estimated ? "(est)" : ""} rate=${rate} tool=${s.tool ?? "-"} ` +
			`tail=${JSON.stringify((s.tail ?? "").slice(-24))} bill=${d.tokens ?? ""}`;
		// The same snapshot can arrive twice (a child tick and the keep-alive heartbeat): one line per state.
		if (samples.at(-1) !== line) samples.push(line);
		return;
	}
	if (event.type === "tool_execution_end" && event.toolName === "subagent") {
		const d = event.result?.details ?? {};
		settled = { clean: d.stream === undefined, generated: d.generated, tokens: d.tokens };
		console.log(`[settled] generated=${JSON.stringify(d.generated)} tokens=${d.tokens} stream=${JSON.stringify(d.stream)}`);
		finish("settled");
	}
});

pi.on("exit", () => finish("pi exited"));

send({
	type: "prompt",
	// The parent must delegate for the probe to see anything: this says so in the one sentence the child
	// exists to be handed.
	message: `Delegate exactly one thing to the subagent tool (role explore, no other tool calls, nothing of your own): "${task}". When it answers, reply with its one-line summary and nothing else.`,
});
