/**
 * Probe: do pi-subagent's renderCall/renderResult actually produce lines for a frontend?
 *
 * The unit tests in pi-subagent/__tests__/render.test.ts assert strings against a fake theme. That
 * cannot fail the way a frontend fails: a frontend calls renderResult, then component.render(width),
 * and swallows any throw (pi's own ToolExecutionComponent and export-html tool-renderer both do
 * `catch { fallback }`). This probe drives the REAL pi-tui Text component with the REAL pi Theme and
 * prints what a frontend would get, or the throw it would swallow.
 *
 *   node verification/probe-subagent-render.mjs [width]
 */
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { makeTemp } from "./temp-sandbox.mjs";

const REPO = dirname(dirname(fileURLToPath(import.meta.url)));
const sdkIndex = await import.meta.resolve("@earendil-works/pi-coding-agent");
const themeModUrl = new URL("./modes/interactive/theme/theme.js", sdkIndex).href;
void pathToFileURL;

const { initTheme, theme } = await import(themeModUrl);
initTheme(process.env.PI_PROBE_THEME ?? "dark");

const { renderSubagentCall, renderSubagentResult, formatResultBlock } = await import(
	pathToFileURL(join(REPO, "pi-subagent", "render.ts")).href
);
const { composeResult, progressDetails } = await import(pathToFileURL(join(REPO, "pi-subagent", "run.ts")).href);

const report = [
	"## package.json summary",
	"",
	"- `name`: `pi-sub-gate`",
	"- `version`: `0.3.0`",
	"Scripts: `test`, `typecheck`.",
].join("\n");

// Built the way the tool builds them, so the probe shows exactly what a frontend receives.
const settledResult = composeResult(
	{
		text: report,
		exit: "done",
		turns: 5,
		toolCalls: 6,
		childSessionFile: join(makeTemp("pi-render-"), "child.jsonl"),
		childSessionId: "01a175a1-9510",
		usage: { totalTokens: 4200 },
	},
	"explore",
	64_000,
	49_127,
	{ task: "Read package.json and summarize it", model: "local/qwen3.8-flash-next (inherited)", nestedCalls: 6, shimTools: ["read", "bash"], activity: "bash" },
);
const settledDetails = settledResult.details;

const runningDetails = progressDetails(
	{
		turns: 2,
		toolCalls: 3,
		lastTool: "bash",
		elapsedMs: 12_000,
		phase: "calling",
		reasoning: { turns: [{ turn: 1, text: "Start with the tree, then the manifest." }], truncated: false },
		usage: { totalTokens: 18_400 },
	},
	{ role: "explore", task: "Read package.json and summarize it", model: "local/qwen3.8-flash-next (inherited)", shimTools: ["read", "bash"], nestedCalls: 3 },
);

// The case the live sample exists for: a response in flight, so a card has a speed to print and the child's own
// words to print, while `generated` alone would have shown neither.
const streamingDetails = progressDetails(
	{
		turns: 1,
		toolCalls: 2,
		lastTool: "read",
		elapsedMs: 31_000,
		phase: "thinking",
		generated: { outputTokens: 620, ms: 9_000 },
		stream: { turn: 2, ms: 2_400, decodeMs: 1_900, chars: 1_120, outputTokens: 280, estimated: true, channel: "thinking", tail: "the manifest lists no runtime deps, so check the lockfile next" },
		reasoning: { turns: [{ turn: 1, text: "Start with the tree, then the manifest." }], truncated: false },
		usage: { totalTokens: 18_400 },
	},
	{ role: "explore", task: "Read package.json and summarize it", model: "local/qwen3.8-flash-next (inherited)", shimTools: ["read", "bash"], nestedCalls: 2 },
);

const width = Number(process.argv[2] ?? 100);
const strip = (s) => s.replace(/\x1b\[[0-9;]*m/g, "");

function attempt(label, fn) {
	try {
		const out = fn();
		console.log(`\n=== ${label}: OK (${out.length} rendered lines) ===`);
		for (const line of out) console.log(`| ${strip(line)}`);
	} catch (error) {
		console.log(`\n=== ${label}: THREW -> a frontend falls back and shows nothing ===`);
		console.log(`    ${error instanceof Error ? `${error.constructor.name}: ${error.message}` : String(error)}`);
		if (error instanceof Error && error.stack) console.log(error.stack.split("\n").slice(1, 5).join("\n"));
	}
}

const runningResult = { content: [{ type: "text", text: "subagent running" }], details: runningDetails };
/** How pi's own ToolExecutionComponent calls a result renderer: content and details, nothing else. */
const asSeenByFrontend = (r) => ({ content: r.content, details: r.details, isError: r.isError });

console.log("=== settled details (what a frontend parses) ===");
console.log(JSON.stringify(settledDetails, null, 1));
console.log("\n=== running (partial) details ===");
console.log(JSON.stringify(runningDetails, null, 1));
console.log("\n=== streaming details (a response in flight) ===");
console.log(JSON.stringify(streamingDetails, null, 1));
// The header Pendant draws instead of our renderers. If this is missing, the card falls back to naming
// the tool, and the role never appears: a recognized subagent tool's renderers are not used there.
console.log("\n=== details.pendant (Pendant's card header; pi's terminal ignores this object) ===");
console.log(JSON.stringify({ settled: settledDetails.pendant, running: runningDetails.pendant }));

attempt("renderCall(explore, task)", () => {
	const c = renderSubagentCall({ role: "explore", task: settledDetails.task }, theme);
	// A TUI renders components with a width; pi-tui Text also needs measure for some containers.
	if (typeof c.invalidate === "function") c.invalidate();
	return c.render(width);
});

// pi renders the call while its arguments stream in, so a title must distinguish "role not yet sent"
// from "role not sent at all", and name the default the run actually got in the second case.
const titleCases = {
	"args still streaming": { argsComplete: false },
	"role omitted (default applies)": { argsComplete: true },
};
for (const [label, context] of Object.entries(titleCases)) {
	attempt(`renderCall(${label})`, () => renderSubagentCall({ task: settledDetails.task }, theme, context).render(width));
}

// Collapsed, the title carries a one-line summary of the task; expanded, the whole task appears under it.
attempt("renderCall(expanded card: role, then the whole task)", () =>
	renderSubagentCall({ role: "explore", task: settledDetails.task }, theme, { argsComplete: true, expanded: true }).render(width),
);

const defaultedResult = composeResult(
	{ text: "Changed 2 files.", exit: "done", turns: 6, toolCalls: 9, usage: { totalTokens: 3100 } },
	"general-purpose",
	64_000,
	31_400,
	{ task: "Rename the gate flag", model: "local/qwen3.8-flash-next (inherited)", roleDefaulted: true },
);
attempt("renderResult(role defaulted)", () =>
	renderSubagentResult(asSeenByFrontend(defaultedResult), { expanded: false, isPartial: false }, theme).render(width),
);

for (const expanded of [false, true]) {
	attempt(`renderResult(settled, expanded=${expanded})`, () =>
		renderSubagentResult(asSeenByFrontend(settledResult), { expanded, isPartial: false }, theme).render(width),
	);
}
attempt("renderResult(running partial update)", () =>
	renderSubagentResult(runningResult, { expanded: false, isPartial: true }, theme).render(width),
);
attempt("renderResult(response in flight: live speed and streaming thinking)", () =>
	renderSubagentResult({ content: [{ type: "text", text: "subagent running" }], details: streamingDetails }, { expanded: false, isPartial: true }, theme).render(width),
);

// Same call shape pi's ToolExecutionComponent uses: only { content, details } reach the renderer.
attempt("formatResultBlock(settled, no usage field at all)", () => [formatResultBlock(settledDetails, settledResult, false, theme)]);
