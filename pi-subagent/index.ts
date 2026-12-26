/**
 * pi-subagent — one blocking `subagent(role, task)` tool (plan steps 15 and 16).
 *
 * Two parameters only: a model-chosen tool list or timeout would be a privilege-escalation primitive, and
 * the role table — built-in plus `subagent.roles` — is human-authored, so the model still only names a role.
 * The call blocks until the child finishes, returns its final message, and reports the child's token usage so
 * pi folds it into the footer and `/session` totals.
 *
 * Permission checks are not implemented here at all: the child's tools are shims onto the parent's
 * `ctx.executeTool()`, so every nested call runs in the parent's tool pipeline, where pi-gate lives.
 */

import { getAgentDir, defineTool, type ExtensionAPI, type ExtensionContext, type ToolLoadout, type ToolLoadoutChanges } from "@earendil-works/pi-coding-agent";
import type { Api, Model } from "@earendil-works/pi-ai";
import { join } from "node:path";
import { type Static, Type } from "typebox";
import { applyRoleConfig, canonicalRole, effectiveBudget, isWritableRole, type RoleId, resolveCallRole, setConfiguredDefaultRole, type RoleTable, DEFAULT_ROLE_NAME } from "./roles.ts";
import { buildShims, type ShimHost } from "./shims.ts";
import { runChild, LIVE_PROGRESS_TICK_MS } from "./child.ts";
import type { RunProgress } from "./child.ts";
import type { CeilingReport } from "./budget/ceiling-vocabulary.ts";
import { childSessionDir } from "./transcript/paths.ts";
import { debugLogDir } from "./transcript/turn-log.ts";
import { pruneTranscripts } from "./transcript/retention.ts";
import { CEILING_SESSION_MENU_LABEL, createCeilingBroker, offeredSteps, resolveExtensionSteps } from "./ceiling.ts";
import { currentSessionBudget } from "./budget/session-budget.ts";
import { loadSubagentLimits, type LoadedLimits, EXTENSION_CONFIG_SLUG } from "./config-file.ts";
import { resolveChildModel } from "./model-override.ts";
import { buildReportPrompt } from "./report-prompt.ts";
import { resolveChildRequest, resolveModelPin } from "./child-request.ts";
import { buildConfigView, buildModelCatalog, COMMAND_ARGS, formatRunning, type SubagentCommandArg } from "./config-view.ts";
import { buildDelegationSection, DELEGATION_SECTION } from "./delegation.ts";
import { registerSubagentSeedProvider } from "./config-seed.ts";
import { buildToolDeclaration, type ToolDeclaration } from "./tool-declaration.ts";
import { claimGuard, releaseGuard, runningGuards } from "./run-guard.ts";
import { admitChild, releaseShare, reservedTokens } from "./context-pool.ts";
import { publishStopApi, registerRun, type LiveRunHandle } from "./stop-api.ts";
import { createStopAsker } from "./stop-dialog.ts";
import { formatProgress, progressDetails } from "./card/progress.ts";
import { composeResult } from "./run.ts";
import { renderSubagentCall, renderSubagentResult } from "./render.ts";

/** How often a running child re-announces itself, even when it emitted no event. */
const PROGRESS_TICK_MS = 2000;

/**
 * The declaration in force: the model-facing strings of this tool, rebuilt from the config's `subagent.tool`
 * overrides and the *effective* role table.
 *
 * It is rebuilt at every `before_agent_start` — the one place that knows both the real cwd and the real trust
 * level, and where the config is already loaded — because pi snapshots a registered tool's `description`,
 * `promptSnippet` and `promptGuidelines` when the extension loads. A role the human added after that load is
 * callable either way (the schema takes a string, `execute` validates it against the table), and this holder is
 * what makes it *visible* in the prose without a restart. `loadSubagentLimits` is mtime-cached, so this costs
 * nothing when the file did not change. What still speaks the load-time text is the `role` parameter's schema and
 * any prompt read outside a run (`session.systemPrompt`), which is why the parameter lists no default and the
 * description repeats the list.
 */
let declaration = renderDeclaration();

/** Build the declaration from a loaded config: the overrides, over the shipped text, over this table. */
function declare(loaded: Pick<LoadedLimits, "limits" | "effectiveRoles">): ToolDeclaration {
	return buildToolDeclaration(
		{ roles: loaded.effectiveRoles, defaultRole: loaded.limits.defaultRole, parallel: { enabled: loaded.limits.parallel, maxConcurrent: loaded.limits.maxConcurrent } },
		loaded.limits.tool,
	);
}

/**
 * Read the config and build the declaration. Everything is inside the `try`, including `process.cwd()` and
 * `getAgentDir()`: this runs at module load, and an extension whose import throws registers nothing at all.
 * The fallback is the shipped text over the built-in table, which is what a machine with no config gets.
 */
function renderDeclaration(cwd?: string, trusted = false): ToolDeclaration {
	try {
		return declare(loadSubagentLimits(cwd ?? process.cwd(), trusted));
	} catch {
		return buildToolDeclaration({ roles: applyRoleConfig(undefined).roles, defaultRole: DEFAULT_ROLE_NAME });
	}
}

/**
 * Where a registered tool may put a description it rebuilt after registration: pi applies `prepareLoadout` to the
 * declared tools of every request, so a description here replaces the one the process registered
 * (`agent-session.js::_applyToolLoadout`).
 */
function applyDeclaredDescription(_loadout: ToolLoadout): ToolLoadoutChanges {
	return { descriptions: { subagent: declaration.description } };
}

type ToolArgs = Static<typeof parameters>;

const parameters = Type.Object({
	// Optional on purpose. A required role made every unnamed call a schema error, which teaches a model
	// that this tool is fragile; an unnamed call now gets the configured default role, visibly, in the card.
	//
	// A string, not an enum: the legal names come from the config (`subagent.roles`), which is read per call,
	// while a registered schema is fixed for the process — a stale enum would refuse a role the human had just
	// added. `execute` refuses a name no role answers to and lists the ones that do. Built-ins stay in the
	// description, which is where a model actually looks — rendered from the table, never hand-written.
	role: Type.Optional(Type.String({ description: declaration.roleParameterDescription })),
	// The long-brief rule is in the `task` description as well as in `<delegation>` because this is the field the
	// model is looking at while it types the brief, and it is the last place that can say "do not send this much
	// text" before the cost: an inline brief that the harness refuses for malformed JSON comes back quoting the
	// whole thing, so the model pays to write it and again to read it (`delegation.ts` carries the reasoning).
	task: Type.String({ description: "Self-contained brief; the child sees no conversation history, so put every file path, symbol and constraint in the text. A brief too long to retype belongs in a file: write it to /tmp/prompt-<topic>.md and name that path here" }),
});

/**
 * Canonicalize a role the model spelled loosely ("Explore", "general purpose", "gp"). An unknown word is
 * left alone on purpose: the schema then rejects it and names the allowed values, which beats silently
 * running some role the model never asked for.
 */
export function prepareRoleArgs(args: unknown): ToolArgs {
	const raw = args as { role?: unknown } | undefined;
	if (!raw || typeof raw !== "object" || typeof raw.role !== "string") return args as ToolArgs;
	const name = canonicalRole(raw.role);
	return name ? ({ ...raw, role: name } as ToolArgs) : (args as ToolArgs);
}

/** The part of the prompt options this helper touches (structural, so the real event type fits). */
interface PromptSectionsLike {
	sections: Record<string, string>;
	/** Deliberately not consulted: see the function's comment. */
	customPrompt?: string;
	forceSystemPrompt?: string;
}

interface PromptDeclarationLike extends PromptSectionsLike {
	/** One-line `<available_tools>` entries, keyed by tool name. */
	toolSnippets?: Record<string, string>;
	/** `<rules>` bullets contributed by each tool, keyed by tool name. */
	toolGuidelines?: Record<string, string[]>;
}

/**
 * The context window a child actually gets: the pool's share when the pool wrote one and the model's own
 * window is bigger, the model otherwise. A clone, never the parent's object — `ctx.model` and every registry
 * entry are shared with the session that delegated, and its window is its own business (`sampling.ts` clones
 * for the same reason).
 */
export function withContextCap(model: Model<Api>, share: number | undefined): Model<Api> {
	if (share === undefined || share <= 0) return model;
	if ((model.contextWindow ?? 0) > 0 && share >= model.contextWindow) return model;
	return { ...model, contextWindow: share };
}

/**
 * Put this run's declaration into the prompt options: pi snapshots `promptSnippet`/`promptGuidelines` at
 * registration (`agent-session.js::_toolPromptSnippets`), and the options are the mutable copy of that snapshot,
 * read again when the sections are built — which happens after `before_agent_start` returns.
 *
 * Only the two prompt fields travel this way. The tool *description* goes through `prepareLoadout` (it is part of
 * the declaration, not the prompt), and the `role` parameter's schema text goes through neither: a registered
 * schema is fixed for the process, which is why its role list is rendered once at load and repeated, current,
 * in the description.
 */
export function applyToolPromptDeclaration(options: PromptDeclarationLike, current: ToolDeclaration): void {
	options.toolSnippets = { ...(options.toolSnippets ?? {}), subagent: current.promptSnippet };
	options.toolGuidelines = { ...(options.toolGuidelines ?? {}), subagent: current.promptGuidelines };
}

/**
 * Add, or take away, the `<delegation>` section of this run's system prompt.
 *
 * It is the only place the *reason* to delegate outlives the tool description: pi renders `promptGuidelines`
 * as flat bullets at the tail of `<rules>`, beside every other tool's mechanics, which states what a tool is
 * and never why to reach for it.
 *
 * A `customPrompt` does not suppress it. pi renders a custom prompt as the `preamble` section and still
 * appends the addendum, project context, skills and cwd after it — a prompt package replaces pi's own
 * preamble, it does not ask for silence from everything else. Measured on a machine with the
 * `pi-system-prompt` package installed: skipping on `customPrompt` meant this section never arrived at all,
 * which is the opposite of the point. `forceSystemPrompt` is different: that is a handler's exact full text
 * for the turn, and adding a section to it would be arguing with the human who set it.
 */
export function applyDelegationSection(
	options: PromptSectionsLike,
	limits: { enabled: boolean; delegationPrompt: boolean; defaultRole: RoleId; parallel: boolean; maxConcurrent: number },
	roles?: RoleTable,
): string {
	if (!limits.enabled || !limits.delegationPrompt || options.forceSystemPrompt) {
		delete options.sections[DELEGATION_SECTION];
		return "";
	}
	const text = buildDelegationSection({ defaultRole: limits.defaultRole, roles, parallel: { enabled: limits.parallel, maxConcurrent: limits.maxConcurrent } });
	options.sections[DELEGATION_SECTION] = text;
	return text;
}

/** What `ToolDefinition.executionMode` accepts; kept local so the tool object can be mutated after registration. */
type ExecutionMode = "parallel" | "sequential";

/**
 * The batch scheduling the config asks for at load, read the same way the shipped declaration is: the global
 * file, no project trust. `before_agent_start` refreshes it per run from the file set that cwd actually has.
 */
function bootExecutionMode(): ExecutionMode {
	try {
		const limits = loadSubagentLimits(process.cwd(), false).limits;
		return limits.parallel && limits.maxConcurrent > 1 ? "parallel" : "sequential";
	} catch {
		return "sequential";
	}
}

export default function piSubagent(pi: ExtensionAPI) {
	// Hand the gate's clean-install seed its `subagent` half (pi-gate/config-seed.ts): load happens before any
	// `session_start`, so the provider is in place whenever a seed is ever generated.
	registerSubagentSeedProvider();
	// Published at load, before any run exists: a client decides whether to *draw* a stop control by asking
	// whether this process can honour one, and mid-run is the one moment it cannot ask (see stop-api.ts).
	publishStopApi();

	// The batch scheduling in force at registration. pi copies `executionMode` into its own tool object when the
	// tool is registered, so following `subagent.parallel` after a config edit means re-registering this same
	// definition (`before_agent_start`), not just rewriting the field.
	let registeredMode = bootExecutionMode();
	const subagentTool = defineTool({
		name: "subagent",
		label: "subagent",
		// The three strings below are the shipped defaults unless `subagent.tool` rewords them, and their role
		// lists come from the role table rather than from prose (`tool-declaration.ts`).
		description: declaration.description,
		promptSnippet: declaration.promptSnippet,
		promptGuidelines: declaration.promptGuidelines,
		parameters,
		prepareArguments: prepareRoleArgs,
		prepareLoadout: applyDeclaredDescription,
		executionMode: registeredMode,
		// The tool draws its own call title and result block, so the report is rendered instead of
		// falling back to the raw result text (see render.ts).
		renderCall: (args, theme, context) => renderSubagentCall(args, theme, { argsComplete: context?.argsComplete }),
		renderResult: (result, options, theme) => renderSubagentResult(result, options, theme),

		async execute(toolCallId, args, signal, onUpdate, ctx) {
			if (!ctx.model) throw new Error("pi-subagent: no model is selected for this session");

			const loaded = loadSubagentLimits(ctx.cwd, ctx.isProjectTrusted());
			for (const error of loaded.errors.slice(0, 2)) ctx.ui.notify(`[subagent] ${error}`, "warning");
			const limits = loaded.limits;
			if (!limits.enabled) throw new Error("pi-subagent is disabled: set \"subagent\": { \"enabled\": true } in the config file");

			// The human's reporting rules for the child, when the config carries them (`subagent.reportPromptTemplate`).
			// No side file and no second read: these lines come from the same `limits` the call above just settled, whose
			// cache breaks on the config file's mtime, so an edit lands on the next child either way.
			const reportPrompt = buildReportPrompt(limits.reportPromptTemplate, loaded.origins.reportPromptTemplate);

			// An unnamed call gets the human's configured default, never a guess about the task text: only the
			// model knows the intent, and it just declined to choose. `roleDefaulted` is carried so the card admits it.
			// The table is the effective one, so a role added under `subagent.roles` is callable the same way.
			const roles = loaded.effectiveRoles;
			const { role, roleDefaulted: defaulted } = resolveCallRole(args.role, limits.defaultRole, roles);
			if (!role) {
				throw new Error(`pi-subagent: role "${String(args.role)}" names no role; use one of ${Object.keys(roles).join(", ")} (or omit it for "${limits.defaultRole}")`);
			}
			setConfiguredDefaultRole(limits.defaultRole);
			const budget = effectiveBudget(role, limits);
			const roleForRun = { ...role, maxTurns: budget.turns, timeoutMinutes: budget.minutes };

			// Child model: the session's model, unless the human pinned subagent.model in the config.
			const pin = resolveModelPin(limits.model, ctx.modelRegistry, ctx.model, (text) => ctx.ui.notify(text, "warning"));

			const controller = new AbortController();
			const parentSignal = signal ?? ctx.signal;
			if (parentSignal?.aborted) controller.abort();
			else parentSignal?.addEventListener("abort", () => controller.abort(), { once: true });

			const startedAt = Date.now();
			// Admission comes first, and its claim is synchronous: when the model issues several `subagent` calls in
			// one message, every sibling has claimed its share before `context-pool.ts` settles anything — the cap,
			// the one-writable rule, an equal split of the unreserved context pool. A refusal is an error the model
			// reads; an admitted child waits no longer than the rest of this tick.
			const admission = admitChild(
				{ callId: toolCallId, writable: isWritableRole(roleForRun), modelWindow: pin.model.contextWindow ?? 0, signal: controller.signal },
				{ enabled: limits.parallel, maxConcurrent: Math.max(1, limits.maxConcurrent), poolTokens: limits.poolTokens, minChildTokens: limits.minChildContextTokens },
			);
			// Everything from the claim to the report lives in one `try`: a shim set that resolves to nothing or a
			// lost model must not leave the guard held or the context reserved, and with several children running
			// a leaked reservation would shrink every sibling and every child after them.
			let claimed = false;
			let liveRun: LiveRunHandle | undefined;
			let heartbeat: ReturnType<typeof setInterval> | undefined;
			// A granted extension goes on the live card, so a run that got more rope looks like one.
			let ceiling: CeilingReport | undefined;
			let latest: RunProgress = { turns: 0, toolCalls: 0, elapsedMs: 0, phase: "thinking", generated: { outputTokens: 0, ms: 0 } };
			/** Whether the last thing the frontend was told was an ended response, which is what the floor must let through once. */
			let endedSent = false;
			let lastEmitAt = 0;
			try {
				// A refusal — the cap, a second writable, no context left in the pool — lands here as an error,
				// before anything was claimed or reserved.
				const share = await admission;
				// The second check against the live count: a call admitted at the edge of a race still cannot pass
				// the cap or overlap a writable child that slipped in between the wave and this line.
				claimGuard(
					{ callId: toolCallId, role: role.name, defaulted, writable: isWritableRole(roleForRun), startedAt, abort: () => controller.abort() },
					limits.parallel ? Math.max(1, limits.maxConcurrent) : 1,
				);
				claimed = true;
				// The scheduling mode this call was admitted under, for the card's badge: the roster is read after the
				// claim, so the count includes this run. A sequential run reports the mode alone — one child at a time
				// has no ceiling to show and no roster to count. Same expression as the mode `before_agent_start`
				// registers the tool under, so the badge and the registration never disagree.
				const scheduling: { executionMode: "parallel" | "sequential"; maxConcurrent?: number; activeRuns?: number } =
					limits.parallel && limits.maxConcurrent > 1
						? { executionMode: "parallel", maxConcurrent: Math.max(1, limits.maxConcurrent), activeRuns: runningGuards().length }
						: { executionMode: "sequential" };
				// The same run, addressable by a client that is not this extension. Registered beside the guard, not
				// after it: a child the guard will not start is a child nothing should be able to stop.
				const liveRunHandle = registerRun({
					callId: toolCallId,
					role: role.name,
					task: args.task,
					startedAt,
					abort: () => controller.abort(),
					// The question, asked in whatever room the run is in: a real dialog in a terminal, an
					// `extension_ui_request` under an RPC client. Same helper shape as the budget offer's.
					askStop: createStopAsker({ hasUI: ctx.hasUI, ui: ctx.ui, signal: controller.signal }),
				});
				liveRun = liveRunHandle;

				// The ceiling itself is enforced where the nested calls actually run (`child.ts`, on the child's own
				// tool counter); the parent only tallies to report the number on the card.
				const tally = { calls: 0 };
				const host: ShimHost = {
					parentCallId: toolCallId,
					executeTool: ctx.executeTool,
					onNestedCall: () => {
						tally.calls++;
					},
				};
				const shims = buildShims(ctx.tools, roleForRun, host, limits);
				const shimNames = shims.map((shim) => shim.name);
				// The child's own model, thinking level and sampling params — decided where it has always been decided,
				// after the guard is claimed (see child-request.ts for why the two halves are not one call). The pool's
				// cap then lands on the clone that request returns, never on the parent session's own model object.
				const childRequest = resolveChildRequest({
					role: roleForRun,
					sessionModel: pin.model,
					overridden: pin.overridden,
					sessionThinkingLevel: ctx.thinkingLevel ?? "off",
					onWarning: (text) => ctx.ui.notify(text, "warning"),
				});
				const model = withContextCap(childRequest.model, share);
				if (model !== childRequest.model) {
					ctx.ui.notify(`[subagent] ${role.name} starts on a ${share}-token context window (subagent.poolTokens)`, "info");
				}
				const childModel = childRequest.label;
				const childLevel = childRequest.thinkingLevel;
				const thinkingText = childRequest.thinking;
				const samplingText = childRequest.sampling;
				const emitProgress = (force = false) => {
					if (!onUpdate) return;
					const now = Date.now();
					// The floor is the child's own live cadence, not the idle heartbeat: `child.ts` already decides *when*
					// a snapshot is worth sending, and a second throttle at 2 s here would drop every streaming sample a
					// frontend needs in order to tell one speed from the next.
					if (!force && now - lastEmitAt < LIVE_PROGRESS_TICK_MS) return;
					lastEmitAt = now;
					onUpdate({
						content: [{ type: "text", text: formatProgress(latest, shims.length) }],
						details: progressDetails(latest, {
							role: role.name,
							roleDefaulted: defaulted,
							task: args.task,
							model: childModel,
							thinking: thinkingText,
							sampling: samplingText,
							shimTools: shimNames,
							nestedCalls: tally.calls,
							ceiling,
							...scheduling,
						}),
					});
				};
				// A child that thinks for minutes without a tool event must still be heard from, or its card
				// sits on a "no activity" placeholder for the whole run.
				heartbeat = setInterval(() => emitProgress(true), PROGRESS_TICK_MS);
				heartbeat.unref?.();

				// A spent budget is a question before it is a verdict: one dialog per run, and only an explicit "Extend"
				// answer raises it. Switched off, or with no UI, nothing is asked and the ceiling lands exactly as it did
				// before this existed. The rungs are the config's (`subagent.extendOptions`), settled once per call, and a
				// rung the human chose from the session menu is what the *next* run is granted without being asked — once,
				// on that run's own base, so no run's ceiling is inherited by any other (`budget/session-budget.ts`).
				const onCeiling = limits.askToExtend
					? createCeilingBroker({
							hasUI: ctx.hasUI,
							ui: ctx.ui,
							signal: controller.signal,
							steps: resolveExtensionSteps(limits.extendOptions, limits.disableExtendTurns),
							session: currentSessionBudget(),
							onOutcome: (reason, answer) => {
								if (answer.outcome !== "granted" || !answer.grant) return;
								ceiling = {
									reason,
									outcome: "granted",
									turns: answer.grant.turns,
									minutes: answer.grant.minutes,
									remembered: answer.remembered,
									autoApplied: answer.autoApplied,
								};
								emitProgress(true);
							},
						})
					: undefined;

				const result = await runChild({
					role: roleForRun,
					task: args.task,
					cwd: ctx.cwd,
					agentDir: getAgentDir(),
					model,
					thinkingLevel: childLevel,
					tools: shims,
					maxCalls: limits.maxCalls,
					sessionDir: ctx.sessionManager.getSessionDir(),
					signal: controller.signal,
					onCeiling,
					requireFinalReport: limits.requireFinalReport,
					continueCutReport: limits.continueCutReport,
					debugLog: limits.debugLog,
					debugLogDir: limits.debugLogDir,
					reportPrompt,
					callId: toolCallId,
					onProgress: (progress) => {
						latest = progress;
						// A response ending is a boundary, not a tick: `child.ts` calls this milliseconds after the sample that
						// carried the response's last characters, so the floor would drop the only event that tells a frontend
						// the text is finished — and the page it ended on would survive in the tracker and never reach a card.
						const ended = progress.stream?.ended === true;
						emitProgress(ended !== endedSent);
						endedSent = ended;
					},
				});
				const removed = await pruneTranscripts(childSessionDir(ctx.sessionManager.getSessionDir()), limits.keepTranscripts);
				// The debug logs are one file per child too, so they follow the same retention as the transcripts.
				const removedLogs = limits.debugLog ? await pruneTranscripts(debugLogDir(limits.debugLogDir), limits.keepTranscripts) : 0;
				return composeResult(result, role.name, limits.maxResultBytes, Date.now() - startedAt, {
					removedTranscripts: removed,
					removedLogs,
					nestedCalls: tally.calls,
					shimTools: shimNames,
					model: childModel,
					thinking: thinkingText,
					sampling: samplingText,
					task: args.task,
					roleDefaulted: defaulted,
					activity: latest.lastTool ?? "reported",
					// Taken here rather than at the moment of the stop, so a human who clicked just as the child
					// reported still gets their words read by the parent instead of a run that looks self-ended.
					stoppedBy: liveRun?.takeStop(),
					...scheduling,
				});
			} finally {
				if (heartbeat) clearInterval(heartbeat);
				// Nothing of this run may still be waiting now that it has ended: a ceiling or stop dialog left open
				// would answer a question no run is asking, and the ceiling's answer can now write the session budget
				// (`ceiling.ts`), so a late click would authorise every later run. Aborting dismisses them.
				controller.abort();
				// The reservation goes back whether this child ran, was refused, or died on the way in —
				// `releaseShare` on a call that reserved nothing is a no-op.
				releaseShare(toolCallId);
				if (claimed) {
					releaseGuard(toolCallId);
					liveRun?.release();
				}
			}
		},
	});
	// Registered once here; `before_agent_start` registers this same definition again only when `subagent.parallel`
	// changed, because pi copies the execution mode into its own tool object when the tool is registered.
	pi.registerTool(subagentTool);

	// Hidden from the model when the config turns the extension off — a tool the human cannot answer
	// for should not be offered at all.
	pi.on("before_agent_start", async (event, ctx: ExtensionContext) => {
		const loaded = loadSubagentLimits(ctx.cwd, ctx.isProjectTrusted());
		// Refresh the declaration before anything below can change the active tools, so the loadout hook and the
		// prompt sections of this run both speak of the table this cwd actually has.
		// A process-global holder: `prepareLoadout` is handed the tool set, never a cwd. Same shape as
		// `setConfiguredDefaultRole` below, and one session per process is what pi gives us.
		declaration = declare(loaded);
		// The batch scheduling follows the config without a restart: pi snapshots `executionMode` when the tool is
		// registered, so a change re-registers this same definition (which replaces the entry and refreshes the
		// tool registry). Whether calls *actually* arrive together is the harness's choice; the cap, the writable
		// rule and the pool are enforced in `execute` either way, so a session that never re-registers is safe,
		// just serial.
		const mode: ExecutionMode = loaded.limits.parallel && loaded.limits.maxConcurrent > 1 ? "parallel" : "sequential";
		if (mode !== registeredMode) {
			subagentTool.executionMode = mode;
			pi.registerTool(subagentTool);
			registeredMode = mode;
			// The flip is the human's own config edit, but the session that carries it may be mid-conversation, and
			// pi snapshots the mode at registration: say it out loud so nobody wonders which mode the next call runs
			// under. The card's badge (`details.executionMode`) carries the per-call truth from here on.
			ctx.ui.notify(`[subagent] execution mode is now ${mode} (subagent.parallel)`, "info");
		}
		const active = pi.getActiveTools();
		const has = active.includes("subagent");
		if (!loaded.limits.enabled && has) pi.setActiveTools(active.filter((name) => name !== "subagent"));
		else if (loaded.limits.enabled && !has && pi.getAllTools().some((tool) => tool.name === "subagent")) {
			pi.setActiveTools([...active, "subagent"]);
		}
		setConfiguredDefaultRole(loaded.limits.defaultRole);
		applyDelegationSection(event.systemPromptOptions, loaded.limits, loaded.effectiveRoles);
		applyToolPromptDeclaration(event.systemPromptOptions, declaration);
	});

	pi.on("session_start", () => {
		// A new, forked, switched or reloaded session is a different conversation with a human: like the gate's
		// session grants (`pi-gate/index.ts`), a budget remembered by this one is not inherited by the next.
		currentSessionBudget().clear();
	});

	// Every child of this session is the session's to end: a shutdown aborts all that run, not just the first.
	pi.on("session_shutdown", () => {
		currentSessionBudget().clear();
		for (const guard of runningGuards()) guard.abort();
	});

	/**
	 * `/subagentc` — the subagent config as it actually applies, because the interesting part of this
	 * extension is invisible otherwise: which model a child runs on, and where that value was set.
	 * `status` keeps the old "what is running" answer, which is only ever informative during a run.
	 */
	pi.registerCommand("subagentc", {
		description: "Subagent config: (all) | model | limits | roles | status | budget | models — the model a child runs on, effective limits, roles, pins, session budget",
		getArgumentCompletions: (argumentPrefix: string) => {
			if (argumentPrefix.includes(" ")) return null; // one argument only
			return COMMAND_ARGS.filter((name) => name.startsWith(argumentPrefix)).map((value) => ({ value, label: value }));
		},
		async handler(args: string, ctx: ExtensionContext) {
			const [raw = "all"] = args.trim().split(/\s+/).filter(Boolean);
			const section = raw.toLowerCase() as SubagentCommandArg;
			if (!COMMAND_ARGS.includes(section)) {
				ctx.ui.notify(`[subagent] unknown section "${raw}" (expected ${COMMAND_ARGS.join(", ")})`, "warning");
				return;
			}
			const loaded = loadSubagentLimits(ctx.cwd, ctx.isProjectTrusted());
			if (section === "models") {
				const pin = loaded.limits.model ? resolveChildModel(loaded.limits.model, ctx.modelRegistry, ctx.model) : undefined;
				await ctx.ui.editor(
					"pi-subagent models",
					buildModelCatalog(ctx.modelRegistry.getAll(), {
						sessionModel: ctx.model,
						pinnedRef: pin?.status === "resolved" ? pin.ref : undefined,
						available: new Set(ctx.modelRegistry.getAvailable().map((model) => `${model.provider}/${model.id}`)),
					}),
				);
				return;
			}
			if (section === "status") {
				const pool = loaded.limits.poolTokens > 0 ? ` · pool: ${reservedTokens()} of ${loaded.limits.poolTokens} context tokens reserved` : "";
				ctx.ui.notify(`[subagent] ${formatRunning(runningGuards())}${pool}`, "info");
				return;
			}
			// The one ceiling answer that is not in the config file. `ceiling.ts` sets it from its session menu, so this
			// is where a human sees what later runs will be handed without asking, and the only way to take it back.
			if (section === "budget") {
				const session = currentSessionBudget();
				const remembered = session.get();
				if (!remembered) {
					ctx.ui.notify(`[subagent] no session budget — every spent budget asks with the plain ladder; the dialog's "${CEILING_SESSION_MENU_LABEL}" choice remembers one`, "info");
					return;
				}
				const ladder = offeredSteps(resolveExtensionSteps(loaded.limits.extendOptions, loaded.limits.disableExtendTurns));
				const offLadder = !ladder.some((step) => step.turns === remembered.turns && step.minutes === remembered.minutes);
				const picked = await ctx.ui.select(
					`pi-subagent session budget: +${remembered.turns} turns / +${remembered.minutes} min\n`
						+ `a later run that spends its budget is granted this once, on its own base (never a ceiling carried between runs)\n`
						+ (offLadder ? "  (no longer a rung of subagent.extendOptions, so no later run can be granted it)" : ""),
					["Forget it — ask each run instead", "Keep it"],
				);
				if (picked?.startsWith("Forget")) {
					session.clear();
					ctx.ui.notify("[subagent] session budget forgotten — the ceiling dialog offers the plain ladder", "info");
				}
				return;
			}
			const reference = loaded.limits.model;
			await ctx.ui.editor(
				`pi-subagent ${section}`,
				buildConfigView(
					{
						limits: loaded.limits,
						origins: loaded.origins,
						effectiveRoles: loaded.effectiveRoles,
						roleOrigins: loaded.roleOrigins,
						toolOrigins: loaded.toolOrigins,
						files: loaded.files,
						defaultConfigFile: join(getAgentDir(), "extensions", EXTENSION_CONFIG_SLUG, "config.json"),
						errors: loaded.errors,
						cwd: ctx.cwd,
						trusted: ctx.isProjectTrusted(),
						sessionModel: ctx.model,
						thinkingLevel: ctx.thinkingLevel,
						pin: reference ? { reference, resolution: resolveChildModel(reference, ctx.modelRegistry, ctx.model) } : undefined,
						parentTools: pi.getActiveTools(),
						sessionDir: ctx.sessionManager.getSessionDir(),
						running: runningGuards(),
						sessionBudget: currentSessionBudget().get(),
					},
					section,
				),
			);
		},
	});
}
