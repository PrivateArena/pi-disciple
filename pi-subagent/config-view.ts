/**
 * The `/subagentc` view: the subagent config as the human actually left it (plan step 20's UI side).
 *
 * Pure string building over a snapshot, so the config reader, the model resolver and the run guard
 * stay the only impure parts and `index.ts` stays wiring. Nothing here reads a file or a registry: the
 * caller passes what it read, which is what makes the whole view testable without a session.
 *
 * It exists because the config is otherwise invisible: `subagent.model` decides which model answers,
 * and `subagent.maxTurns`/`timeoutMinutes` decide when a child is cut off, yet both live in a JSON file
 * shared with pi-gate. The view names the value, the file it came from, and the effect it has.
 */

import type { Api, Model } from "@earendil-works/pi-ai";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import { childThinkingLevel } from "./model-override.ts";
import type { ChildModelResolution } from "./model-override.ts";
import { FORBIDDEN_CHILD_TOOLS } from "./shims.ts";
import { PI_NESTED_CALL_RECORD_LIMIT } from "../pi-gate/schema.ts";
import { effectiveBudget, ROLES, type Role, type RoleTable } from "./roles.ts";
import { samplingLabel } from "./sampling.ts";
import { CEILING_OFFER_HOLD_MS, HARD_SETTLE_MS, REPORT_GRACE_MS } from "./budget/ceiling-clock.ts";
import { childSessionDir } from "./transcript/paths.ts";
import { debugLogDir } from "./transcript/turn-log.ts";
import { FINAL_REPORT_GRACE_MS } from "./final-report.ts";
import { CEILING_DIALOG_TIMEOUT_MS, offeredSteps, resolveExtensionSteps } from "./ceiling.ts";
import type { CeilingGrant } from "./budget/ceiling-vocabulary.ts";
import type { SubagentLimits, SubagentToolPrompt } from "./config-file.ts";
import type { RunGuard } from "./run-guard.ts";

// `effectiveBudget` moved to `roles.ts`, the module that owns the budgets it caps, and is re-exported here for its callers.
export { effectiveBudget } from "./roles.ts";

export type ConfigSection = "all" | "model" | "limits" | "roles" | "status";

/**
 * What `/subagentc <arg>` accepts: a view section, the model catalogue to browse for a pin, or `budget` — the one
 * remembered session budget, which is not config and so is not a section of the view (`budget/session-budget.ts`).
 */
export type SubagentCommandArg = ConfigSection | "models" | "budget";

export const COMMAND_ARGS: readonly SubagentCommandArg[] = ["all", "model", "limits", "roles", "status", "budget", "models"];

export interface ConfigViewInput {
	limits: SubagentLimits;
	/** Which file last set each value, straight from `loadSubagentLimits`; missing = built-in default. */
	origins?: Partial<Record<keyof SubagentLimits, string>>;
	/** The effective table: built-ins edited by `subagent.roles`, plus any new roles. */
	effectiveRoles?: RoleTable;
	/** Which config file defined or edited each role; missing = `roles.ts`. */
	roleOrigins?: Record<string, string>;
	/** Which config file reworded each field of `subagent.tool`; missing = the shipped declaration. */
	toolOrigins?: Partial<Record<keyof SubagentToolPrompt, string>>;
	files: string[];
	/** Where the section would live if no file had it yet: `<agentDir>/extensions/pi-disciple/config.json`. */
	defaultConfigFile: string;
	errors: string[];
	cwd: string;
	trusted: boolean;
	/** The model the session is on — what the child inherits when nothing is pinned. */
	sessionModel?: Model<Api>;
	thinkingLevel?: ThinkingLevel;
	/** Present only when `subagent.model` pins a reference; carries the resolution or its error. */
	pin?: { reference: string; resolution: ChildModelResolution };
	/** Tools the parent can call right now — what a role's `"*"` expands to. */
	parentTools: readonly string[];
	sessionDir: string;
	running?: readonly RunGuard[];
	/**
	 * The session's remembered ceiling budget (`budget/session-budget.ts`), when a human chose one. Not config: the
	 * view reports it because a run can be extended by a figure no file says.
	 */
	sessionBudget?: CeilingGrant;
	/** Injectable clock so tests are exact. */
	now?: number;
}

const DEFAULT_ORIGIN = "built-in default";

export function modelRef(model: Model<Api> | undefined): string {
	return model ? `${model.provider}/${model.id}` : "(none selected for this session)";
}

/** The model a child would run on with this config: the pin when it resolves, else the session's. */
export function childModelOf(input: ConfigViewInput): Model<Api> | undefined {
	if (input.pin?.resolution.status === "resolved") return input.pin.resolution.model;
	return input.sessionModel;
}

/** Sections of the view, so `/subagentc model` shows the model block and nothing else. */
export function buildConfigView(input: ConfigViewInput, section: ConfigSection = "all"): string {
	const blocks: Record<Exclude<ConfigSection, "all">, string[]> = {
		model: modelSection(input),
		limits: limitsSection(input),
		roles: rolesSection(input),
		status: statusSection(input),
	};
	if (section !== "all")
		return [`pi-subagent · ${section}`, ...blocks[section], "", ...filesSection(input), "", ...problemsSection(input)].join("\n");
	return [
		`pi-subagent · effective config (cwd ${input.cwd})`,
		...modelSection(input),
		"",
		...limitsSection(input),
		"",
		...rolesSection(input),
		"",
		...runtimeSection(input),
		"",
		...statusSection(input),
		"",
		...filesSection(input),
		"",
		...problemsSection(input),
		"",
		"edit: change any value in that file and the next subagent call picks it up (the reader is mtime-cached)",
	].join("\n");
}

function modelSection(input: ConfigViewInput): string[] {
	const child = childModelOf(input);
	const pinned = input.pin?.resolution.status === "resolved";
	const lines: string[] = [];
	lines.push(`child model: ${modelRef(child)}${child ? (pinned ? " (pinned by subagent.model)" : " (inherited from the session model)") : ""}`);
	lines.push(`  session model: ${modelRef(input.sessionModel)}${input.sessionModel ? ` · reasoning: ${input.sessionModel.reasoning ? "yes" : "no"}` : ""}`);
	if (!input.pin) {
		lines.push(`  subagent.model: not set — the child always follows the session model (pi cannot pick its own child model)`);
	} else {
		const origin = input.origins?.model ?? DEFAULT_ORIGIN;
		if (input.pin.resolution.status === "resolved") {
			lines.push(`  subagent.model: "${input.pin.reference}" (from ${origin}) -> ${input.pin.resolution.ref}`);
		} else {
			lines.push(`  subagent.model: "${input.pin.reference}" (from ${origin}) -> NOT RESOLVED, the child stays on the session model`);
			lines.push(`    ${input.pin.resolution.message}`);
		}
	}
	if (child) {
		const asked = input.thinkingLevel ?? "off";
		// pi's own clamp, not only the non-reasoning guard: the level the request carries is the one the adapter
		// lands on after clamping, and this is the line a human trusts when they check what a child will send.
		const given = childThinkingLevel(child, asked);
		lines.push(`  child thinking level: ${given}${given !== asked ? ` (session asks "${asked}", which this model does not have)` : ""}`);
		const overridden = Object.entries(input.effectiveRoles ?? {}).filter(([, role]) => role.thinkingLevel);
		if (overridden.length)
			lines.push(
				`    replaced per role: ${overridden.map(([name, role]) => `${name}=${levelArrow(child, role.thinkingLevel!)}`).join(", ")} (subagent.roles.<name>.thinkingLevel)`,
			);
		lines.push(`  context window: ${formatCount(child.contextWindow)} tokens · max output ${formatCount(child.maxTokens)}`);
	}
	return lines;
}

/**
 * The wall past the soft budget with no final turn on top of it: the ceiling either waits out the report grace
 * after the hard settle, or waits out an unanswered extension question — whichever is longer (`ceiling-clock.ts`
 * re-arms `fireHard` to `offerHoldUntil` before it consults the report wall at all).
 */
function worstCeilingMs(limits: SubagentLimits): number {
	return HARD_SETTLE_MS + REPORT_GRACE_MS + (limits.askToExtend ? CEILING_OFFER_HOLD_MS : 0);
}

/** The one line that says how long a child may honestly take, and which bound is the binding one. */
function worstRunLine(limits: SubagentLimits): string {
	const ceilingMs = worstCeilingMs(limits);
	const base = `  Longest possible run: budget + ${(ceilingMs / 60_000).toFixed(0)} min past the soft budget`;
	if (!limits.requireFinalReport) return `${base}; no final report turn, because subagent.requireFinalReport is off.`;
	const total = (ceilingMs + FINAL_REPORT_GRACE_MS) / 60_000;
	return [
		`${base} (the hold for an unanswered extension question outlasts the report grace),`,
		`  plus ${FINAL_REPORT_GRACE_MS / 60_000} min for the tool-less final report turn a run with no report gets → budget + ${total.toFixed(0)} min.`,
	].join("\n");
}

function limitsSection(input: ConfigViewInput): string[] {
	const limits = input.limits;
	const rows: [key: keyof SubagentLimits, value: string][] = [
		["enabled", limits.enabled ? "yes" : "no (the subagent tool is hidden and calls fail)"],
		["defaultRole", `${limits.defaultRole} — what a call gets when the model names no role`],
		["delegationPrompt", limits.delegationPrompt ? "yes (a <delegation> section tells the model when to delegate)" : "no (only the tool description guides delegation)"],
		[
			"askToExtend",
			limits.askToExtend
				? `yes — a spent budget asks the human once per run (Esc, a timed-out dialog or no UI enforces it; ${CEILING_DIALOG_TIMEOUT_MS / 60_000} min to answer): ${extensionLadder(limits)}`
				: "no — a spent budget ends the run as it always did",
		],
		["maxTurns", `${limits.maxTurns} (a ceiling: a role gets min(role.maxTurns, this))`],
		["timeoutMinutes", `${limits.timeoutMinutes} (a ceiling: a role gets min(role.timeoutMinutes, this))`],
		[
			"parallel",
			limits.parallel
				? `yes — several subagent calls in one message run together, up to ${limits.maxConcurrent} at once (subagent.maxConcurrent), at most one of them a writable role; a second writable or an over-cap call is refused`
				: "no — one child at a time; a second subagent call fails while one runs (subagent.parallel)",
		],
		[
			"maxConcurrent",
			`${limits.maxConcurrent} ${limits.parallel ? "children at once" : "(inert while subagent.parallel is off)"} — a call past the cap names the roster it must wait behind`,
		],
		[
			"poolTokens",
			limits.poolTokens > 0
				? `${limits.poolTokens} — the children's own context budget; concurrent children split what running children have not reserved, each also capped by its model's window, none below subagent.minChildContextTokens (${limits.minChildContextTokens}) under which the call is refused`
				: "0 — no context budget: every child keeps the model's own contextWindow",
		],
		[
			"bashTimeoutSeconds",
			limits.bashTimeoutSeconds > 0
				? `${limits.bashTimeoutSeconds} — a child's bash call with no explicit timeout is killed (whole process tree) after this; the call's own timeout wins when smaller, capped to this when bigger`
				: "0 — no default bash timeout: a child's call runs until it finishes or is aborted (subagent.bashTimeoutSeconds)",
		],
		["maxResultBytes", `${limits.maxResultBytes} (${formatBytes(limits.maxResultBytes)}) — the report comes back whole up to this; beyond it the head is sent and the full report is written next to the transcript as <id>.report.md`],
		[
			"maxCalls",
			`${limits.maxCalls} per child — a second budget, not the turn budget in other units: one response is one turn however many calls it issues. Whichever runs out first stops the run, so at ${limits.maxTurns} turns this one binds from ${Math.ceil(limits.maxCalls / Math.max(limits.maxTurns, 1))} calls a response upward. Past ${PI_NESTED_CALL_RECORD_LIMIT} calls pi truncates the parent's record of what the child did and marks it incomplete; the card, the report and the counters keep counting.`,
		],
		[
			"requireFinalReport",
			limits.requireFinalReport
				? `yes — a child that ends without a report (cut off mid-turn, or a tool call written as text) gets one tool-less turn to write it, up to ${FINAL_REPORT_GRACE_MS / 60_000} min`
				: "no — a run hands back whatever text it happened to stop on, which may be narration",
		],
		[
			"continueCutReport",
			limits.continueCutReport
				? "yes — a report whose last line proves its provider stopped mid-thought (`### 7`, an open code span, a comma) gets the tool-less turn — the same single turn and the same grace — to write the rest, appended to what it already wrote"
				: "no — a cut-off report is labelled `cut` and sent back with the seam quoted, and continuing it is the parent's job",
		],
		[
			"debugLog",
			limits.debugLog
				? `yes — one JSONL per child run in ${debugLogDir(limits.debugLogDir)} (thinking, nested calls, steers, ceiling decisions, the final turn), newest ${limits.keepTranscripts} kept`
				: "no — nothing is written outside the child's own transcript dir",
		],
		["keepTranscripts", `${limits.keepTranscripts} per role dir`],
		[
			"reportPromptTemplate",
			limits.reportPromptTemplate
				? `${limits.reportPromptTemplate.length} line(s), ${Buffer.byteLength(limits.reportPromptTemplate.join("\n"), "utf8")} bytes — handed to every child as its project context, and paid on every turn a child takes`
				: "(none — a child reports by the two rules in its own system prompt)",
		],
		["model", limits.model ? `"${limits.model}"` : "(unset — inherit the session model)"],
		["roles", limits.roles ? `${Object.keys(limits.roles).join(", ")} — see the roles section below` : "(none — the three built-ins in roles.ts)"],
	];
	const width = Math.max(...rows.map(([key]) => key.length));
	return [
		"limits (subagent section of the config file, project overrides global):",
		...rows.map(([key, value]) => `  ${key.padEnd(width)}  ${value}  ·  from ${input.origins?.[key] ?? DEFAULT_ORIGIN}`),
		`  deadline: at the role's minutes the child is told to conclude; ${HARD_SETTLE_MS / 1000}s later the ceiling fires.`,
		`  A run is never cut mid-report or mid-tool-call — the ceiling waits for that to land, up to`,
		`  ${REPORT_GRACE_MS / 60_000} min past it, and holds an unanswered extension question for ${CEILING_OFFER_HOLD_MS / 60_000} min.`,
		worstRunLine(limits),
		limits.askToExtend
			? `  One dialog per run is allowed at a spent budget, and the clock holds for it up to ${CEILING_OFFER_HOLD_MS / 60_000} min; a granted extension restarts\n  both budgets from the answer, so the longest run grows by the extension the human chose.`
			: `  subagent.askToExtend is off: a spent budget is a spent budget, and no dialog is asked.`,
			sessionBudgetLine(input.sessionBudget),
		// The declaration's source is invisible otherwise: pi snapshots a registered tool at load, so a config edit
		// lands in the next run's text, and this line says which fields come from the file and which from the code.
		limits.tool
			? `  tool text: from subagent.tool — ${Object.keys(limits.tool).map((key) => `${key} · ${input.toolOrigins?.[key as keyof SubagentToolPrompt] ?? "config"}`).join(" · ")} (fields it omits keep the shipped text)`
			: `  tool text: shipped (pi-subagent/tool-declaration.ts; subagent.tool rewords description / promptSnippet / promptGuidelines — see ==tool in the config)`,
	];
}

/**
 * The extension ladder this config offers, in one line — the rungs the dialog will actually show, so a view that
 * advertised a trimmed-off rung would be promising rope the question cannot offer. The shipped rungs are
 * `ceiling.ts`'s; a config that wrote `subagent.extendOptions` / `.disableExtendTurns` is credited for the result,
 * because a written ladder replaces the shipped one and is otherwise indistinguishable from it.
 */
function extensionLadder(limits: SubagentLimits): string {
	const rungs = offeredSteps(resolveExtensionSteps(limits.extendOptions, limits.disableExtendTurns))
		.map((step) => `+${step.turns}t/+${step.minutes}m`)
		.join(" · ");
	return limits.extendOptions || limits.disableExtendTurns ? `${rungs} (subagent.extendOptions)` : rungs;
}

/** Stable marker for the roles block, shared with the command tests. */
export const ROLES_SECTION_HEADER = "roles (built-ins in roles.ts, edited or extended by subagent.roles in the config):";

function isBuiltInRole(name: string): boolean {
	return Object.prototype.hasOwnProperty.call(ROLES, name);
}

function rolesSection(input: ConfigViewInput): string[] {
	const table: RoleTable = input.effectiveRoles ?? (ROLES as RoleTable);
	const lines: string[] = [ROLES_SECTION_HEADER];
	for (const name of Object.keys(table)) {
		const role = table[name]!;
		const budget = effectiveBudget(role, input.limits);
		const capped = role.maxTurns > budget.turns || role.timeoutMinutes > budget.minutes;
		const origin = input.roleOrigins?.[name] ?? (isBuiltInRole(name) ? "roles.ts" : "subagent.roles");
		lines.push(`  ${name} · ${role.description}${name === input.limits.defaultRole ? " · the default for an unnamed call" : ""}  ·  from ${origin}`);
		lines.push(`    tools: ${role.allowTools.includes("*") ? `* → ${describeParentTools(input.parentTools)}` : role.allowTools.join(", ")}`);
		lines.push(
			`    budget: ${role.maxTurns} turns · ${role.timeoutMinutes} min` +
				(capped ? ` → effective ${budget.turns} turns · ${budget.minutes} min (capped by subagent.maxTurns/timeoutMinutes)` : ""),
		);
		lines.push(`    prompt: ${role.prompt}`);
		const request = requestLine(role, childModelOf(input));
		if (request) lines.push(`    ${request}`);
	}
	lines.push(
		'  edit or add a role under "roles" in the config: { "tools": [...], "maxTurns": n, "timeoutMinutes": n,\n' +
		'    "description": "...", "prompt": "...", "thinkingLevel": "off", "sampling": { "temperature": 0.3, "top_k": 20 },\n' +
		'    "samplingByThinkingLevel": { "high": { "temperature": 0.6 } } }',
	);
	return lines;
}

/**
 * A written level together with the level this model actually runs it at, when they differ: `low`, or
 * `high → xhigh`. The same shape serves a level key of a sampling block.
 */
function levelArrow(model: Model<Api> | undefined, written: ThinkingLevel): string {
	if (!model) return written;
	const given = childThinkingLevel(model, written);
	return given === written ? written : `${written} → ${given}`;
}

/**
 * What the role says about the outgoing request: its thinking level and sampling params, printed only when it
 * says something. A sampling change is invisible in the answer, so `/subagentc` is where a human checks that
 * the config is doing what they meant (`formatIdentityLine` on the card says the same for a finished run).
 *
 * Levels are said twice: as written, and as this model runs them. A block keyed to a level the model has folded
 * away still applies — `sampling.ts::foldLevels` re-keys it through the clamp — and the arrow is what shows a
 * human where their numbers actually land.
 */
function requestLine(role: Role, model: Model<Api> | undefined): string | undefined {
	const sampling = samplingLabel(role.sampling ?? {});
	const levels = Object.entries(role.samplingByThinkingLevel ?? {})
		.filter(([, block]) => Object.keys(block ?? {}).length)
		.map(([level, block]) => `${levelArrow(model, level as ThinkingLevel)}=${samplingLabel(block ?? {})}`);
	if (!role.thinkingLevel && !sampling && !levels.length) return undefined;
	return (
		`request: thinking ${role.thinkingLevel ? levelArrow(model, role.thinkingLevel) : "inherited from session"}` +
		(sampling ? ` · sampling ${sampling}` : "") +
		(levels.length ? ` · per level ${levels.join(", ")}` : "")
	);
}

function runtimeSection(input: ConfigViewInput): string[] {
	return [
		`transcripts: ${childSessionDir(input.sessionDir)} · keeps ${input.limits.keepTranscripts} per role dir — a transcript with no report beside it is the last to go`,
		`nested calls: ${input.limits.maxCalls} per child, from subagent.maxCalls (further calls are rejected; pi keeps the parent's record of the first ${PI_NESTED_CALL_RECORD_LIMIT}) · forbidden in children: ${FORBIDDEN_CHILD_TOOLS.join(", ")}`,
		input.limits.parallel
			? `parallel: up to ${input.limits.maxConcurrent} children at once (subagent.parallel); at most one writable role, the rest read-only; a call past either rule is refused (context-pool.ts)`
			: `one child at a time: a second subagent call fails while one runs (globalThis guard, run.ts)`,
		`delegation prompt: ${input.limits.delegationPrompt ? "on — a <delegation> system prompt section states when to hand work to a child (subagent.delegationPrompt)" : "off — subagent.delegationPrompt: false"}`,
		`budget extension: ${input.limits.askToExtend ? `on — a spent budget asks the human once per run (${extensionLadder(input.limits)}), or grants the session's remembered rung without asking` : "off — subagent.askToExtend: false"}`,
	];
}

/**
 * The session's remembered budget, printed beside the dialog that spends it (in every section that shows the
 * dialog's settings, so no view can state the rule while omitting the exception): it is the one ceiling answer that
 * is in no config file, so without this line the only way to notice one is a run that got extended on the strength of
 * a click you gave a while ago.
 */
function sessionBudgetLine(budget: CeilingGrant | undefined): string {
	return !budget
		? "session budget: none — every spent budget is asked about (/subagentc budget)"
		: `session budget: +${budget.turns}t/+${budget.minutes}m — a later run that spends its budget is granted it without asking, once, on its own base; /subagentc budget forgets it`;
}

function statusSection(input: ConfigViewInput): string[] {
	return [formatRunning(input.running, input.now)];
}

/**
 * One line about what is running now — `/subagentc status` shows nothing but this. With `subagent.parallel` on
 * there can be more than one child, and a client that stops one needs every id in view to stop the right one.
 */
export function formatRunning(running: readonly RunGuard[] | undefined, now: number = Date.now()): string {
	if (!running?.length) return "running: none (the tool is blocking, so this line is only ever filled during a run)";
	const parts = running.map((guard) => {
		const seconds = Math.max(0, Math.round((now - guard.startedAt) / 1000));
		return `${guard.role}${guard.writable ? " (writable)" : ""}${guard.defaulted ? " (default role)" : ""} for ${seconds}s (call ${guard.callId})`;
	});
	const head = running.length === 1 ? "running:" : `running ${running.length} children:`;
	return `${head} ${parts.join(" · ")} · Esc/Ctrl-C aborts the whole turn, while a client that can name a call stops one by that id`;
}

function filesSection(input: ConfigViewInput): string[] {
	const lines = ["config files read (last write wins):"];
	if (!input.files.length) lines.push(`  none — built-in defaults; write the section to ${input.defaultConfigFile}`);
	for (const file of input.files) lines.push(`  ${file}${file.startsWith(`${input.cwd}/`) ? " · project scope" : " · global scope"}`);
	if (input.files.length < 2) lines.push(`  project scope ${input.trusted ? "not read (no project file)" : "ignored: this cwd is not trusted"}`);
	return lines;
}

function problemsSection(input: ConfigViewInput): string[] {
	if (!input.errors.length) return ["problems: none"];
	return [`problems (${input.errors.length}):`, ...input.errors.map((error) => `  · ${error}`)];
}

function describeParentTools(tools: readonly string[]): string {
	const callable = tools.filter((name) => !FORBIDDEN_CHILD_TOOLS.includes(name));
	return `${callable.join(", ") || "(none)"} — the parent's ${callable.length} callable tool(s)`;
}

/** `/subagentc models`: what a `subagent.model` pin may name, in the syntax the resolver accepts. */
export function buildModelCatalog(
	models: readonly Model<Api>[],
	opts: { sessionModel?: Model<Api>; pinnedRef?: string; available?: ReadonlySet<string> } = {},
): string {
	const sessionRef = modelRef(opts.sessionModel);
	const sorted = [...models].sort((a, b) => `${a.provider}/${a.id}`.localeCompare(`${b.provider}/${b.id}`));
	const lines = [
		`models (${sorted.length} known) — pin one with "subagent": { "model": "provider/id" } in the config file`,
		...sorted.map((model) => {
			const ref = `${model.provider}/${model.id}`;
			const tags: string[] = [];
			if (ref === sessionRef) tags.push("session model");
			if (opts.pinnedRef && ref === opts.pinnedRef) tags.push("pinned as subagent.model");
			if (opts.available && !opts.available.has(ref)) tags.push("no auth configured");
			if (!model.reasoning) tags.push("non-reasoning (child thinking forced off)");
			return `  ${ref} · ${model.name} · ${formatCount(model.contextWindow)}${tags.length ? ` · ${tags.join(", ")}` : ""}`;
		}),
	];
	return lines.join("\n");
}

function formatCount(value: number): string {
	return value >= 1000 ? `${Math.round(value / 1000)}k` : String(value);
}

function formatBytes(value: number): string {
	return value >= 1024 ? `${(value / 1024).toFixed(1)} KB` : `${value} B`;
}
