/**
 * pi-gate — a multi-scope permission gate for pi (plan steps 8 and 9).
 *
 * Scopes, lowest precedence first: built-in defaults, `~/.pi/agent/extensions/pi-disciple/config.json`,
 * `<cwd>/.pi/extensions/pi-disciple/config.json` (trusted projects only), `grants.global`,
 * `grants.project`, and in-memory session grants. Dialog choices: allow once / allow with a note /
 * this session / this project / all projects / abort / abort with a note / allow everything.
 *
 * A note from "allow with reason" is delivered on that call's `tool_result`, which is the only channel
 * to the model that a `tool_call` handler still has.
 *
 * The gate applies to every `tool_call` in the session, including the nested calls a subagent makes
 * through the parent's tool pipeline — which is why `pi-subagent` needs no permission code at all.
 *
 * The same event carries `gate.loop`, the loop guard: a read-only call whose answer the context already holds
 * is answered with a note instead of being run (`loop-guard/`). It is asked before the permission pipeline,
 * because a call that should never happen must never reach a dialog, and it is a *verdict about the call*
 * rather than about permission — which is why `gate.enabled: false` (no dialogs) leaves it running, exactly
 * like the output guard, while `--no-gate` and `/gatec off` stop both.
 */

import { getAgentDir, type ExtensionAPI, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { existsSync, renameSync } from "node:fs";
import { buildSeedText, seedFallbackText } from "./config-seed.ts";
import { isFullyDenied, recomputeActive } from "./policy-resolution/fact-evaluation.ts";
import type { Policy } from "./policy-resolution/call-decision.ts";
import { loadPolicy, resolveConfigPaths, withSessionGrants } from "./policy-resolution/policy-loading.ts";
import { writeDefaultConfig } from "./config-file.ts";
import { clearSession, createSessionGrants, resetPersisted, type PersistedScope } from "./grants.ts";
import { handleToolCall, attachNote, type GateState, type PendingNotes } from "./handle.ts";
import { activeRuleIds } from "./output-guard/detection.ts";
import { builtinRuleIds } from "./output-guard/rule-registry.ts";
import { createGuardBudget, refillGuardBudget, resetGuardCounters, resetGuardSession } from "./output-guard/session-budget.ts";
import { createLoopGuardState, loopStatusLines, noteWorldChanged, observeCall, resetLoopGuard } from "./loop-guard/loop-guard.ts";
import { effectiveGuardAction, guardTurnEnd, type GuardTurnState } from "./output-guard/turn-end-pipeline.ts";
import { activeSupervisorRuleIds } from "./supervisor/detection.ts";
import { createSupervisorBudget, refillSupervisorBudget, resetSupervisorCounters, resetSupervisorSession } from "./supervisor/session-budget.ts";
import { effectiveSupervisorAction, superviseTurnEnd, type SupervisorTurnState } from "./supervisor/turn-end-pipeline.ts";
import { SUPERVISOR_BUILTIN_RULE_IDS } from "./config-contract/supervisor-section.ts";
import { ALLOW_ALL_WINDOW_MINUTES, ALLOW_ALL_WINDOW_MS, type AllowAll } from "./policy-resolution/override-mode.ts";
import { DEFAULT_GATE_CONFIG } from "./config-contract/gate-section.ts";
import { GUARD_BUILTIN_RULE_IDS } from "./config-contract/guard-section.ts";
import { type GrantRule } from "./config-contract/action-vocabulary.ts";
import { regexPatternTimeouts } from "./pattern/regex-dialect.ts";

export default function piGate(pi: ExtensionAPI) {
	let policy: Policy | undefined;
	const sessionGrants: GrantRule[] = createSessionGrants();
	const hiddenByGate = new Set<string>();
	const subagentCalls = new Map<string, { role: string; task: string }>();
	const pendingNotes: PendingNotes = new Map();
	const guardBudget = createGuardBudget();
	const supervisorBudget = createSupervisorBudget();
	/** The loop guard's per-actor memory: the session's own calls, plus one ledger per child run. */
	const loopState = createLoopGuardState();
	let offForSession = false;
	let allowAll: AllowAll | undefined;
	let allowAllTimer: ReturnType<typeof setTimeout> | undefined;

	pi.registerFlag("no-gate", { type: "boolean", default: false, description: "Disable the permission gate for this run" });

	const disabled = () => offForSession || pi.getFlag("no-gate") === true;

	/** Generate and seed the best-practice config on a clean install (step 2), so the human has something to edit. */
	const seedConfig = (file: string): { file: string; checkerErrors: string[] } => {
		const { text, errors } = buildSeedText();
		const written = writeDefaultConfig(file, errors.length ? seedFallbackText() : text);
		return { file: written.created ? file : (written.error ?? file), checkerErrors: errors };
	};

	const refresh = (ctx: ExtensionContext): Policy => {
		const loaded = loadPolicy(ctx.cwd, ctx.isProjectTrusted(), getAgentDir());
		policy = withSessionGrants(loaded, sessionGrants);
		return policy;
	};

	const report = (ctx: ExtensionContext, current: Policy) => {
		for (const error of current.errors.slice(0, 4)) ctx.ui.notify(`[gate] ${error}`, "warning");
	};

	/** Step 9: a grant can un-hide a tool, a deny can hide one, before the next agent run. */
	const applyToolVisibility = (current: Policy) => {
		const active = new Set(pi.getActiveTools());
		let changed = false;
		for (const tool of pi.getAllTools()) {
			if (isFullyDenied(tool.name, current)) {
				if (active.delete(tool.name)) {
					hiddenByGate.add(tool.name);
					changed = true;
				}
			} else if (hiddenByGate.has(tool.name)) {
				active.add(tool.name);
				hiddenByGate.delete(tool.name);
				changed = true;
			}
		}
		if (changed || active.size !== pi.getActiveTools().length) pi.setActiveTools([...active]);
	};

	const footer = (ctx: ExtensionContext) => {
		const on = !disabled() && policy?.config.enabled !== false;
		if (!on) return ctx.ui.setStatus("pi-gate", "gate: off");
		const nudged = guardBudget.reminders > 0 ? ` · guard: ${guardBudget.reminders} reminder(s)` : "";
		const supervised = supervisorBudget.continuations > 0 ? ` · supervisor: ${supervisorBudget.continuations} continuation(s)` : "";
		const looped = loopState.blocked > 0 ? ` · loop: ${loopState.blocked} duplicate call(s) blocked` : "";
		const base = `gate: on · ${policy?.files.length ?? 0} file(s)${nudged}${supervised}${looped}`;
		if (!allowAll) return ctx.ui.setStatus("pi-gate", base);
		const mode = allowAll.until === null ? "allow-everything: session" : `allow-everything: ${Math.max(0, Math.round((allowAll.until - Date.now()) / 1000))}s`;
		ctx.ui.setStatus("pi-gate", `${base} · ${mode}`);
	};

	/** The timed window has to close on its own — a status line is not a timer. */
	const applyAllowAll = (ctx: ExtensionContext, next: AllowAll | undefined) => {
		allowAll = next;
		if (allowAllTimer) clearTimeout(allowAllTimer);
		allowAllTimer = undefined;
		const until = next?.until;
		if (typeof until === "number") {
			const remaining = Math.max(0, until - Date.now());
			allowAllTimer = setTimeout(() => {
				allowAll = undefined;
				allowAllTimer = undefined;
				footer(ctx);
				ctx.ui.notify(`[gate] allow-everything window (${ALLOW_ALL_WINDOW_MINUTES} min) expired — approvals are back on`, "info");
			}, remaining);
		}
		footer(ctx);
	};

	/** The guard judges output, not permissions: it needs the fresh policy too, plus the session's tool names. */
	const guardState = (ctx: ExtensionContext): GuardTurnState => ({
		policy: refresh(ctx),
		toolNames: new Set(pi.getActiveTools().map((name) => name.toLowerCase())),
		budget: guardBudget,
	});

	const supervisorState = (ctx: ExtensionContext): SupervisorTurnState => ({
		policy: refresh(ctx),
		budget: supervisorBudget,
	});

	/** One block about the guard for `/gatec status`: what it does, what it saw, which rules are live. */
	const guardStatusLine = (ctx: ExtensionContext): string => {
		const current = policy ?? refresh(ctx);
		const guard = current.config.guard;
		const action = effectiveGuardAction(guard, guardBudget);
		const overridden = guardBudget.action !== undefined && guardBudget.action !== guard.action ? ` (session override of "${guard.action}")` : "";
		const off = [...guard.disableRules, ...guardBudget.disabled];
		const problems = current.errors.filter((error) => error.includes("gate.guard"));
		return [
			`guard: ${action === "off" ? "off" : `${action}${overridden}`}`,
			`reminders: ${guardBudget.reminders}/${guard.maxReminders} (refilled by a real tool call, or by /gatec guard reset)`,
			guardBudget.last ? `last: ${guardBudget.last.label} (${guardBudget.last.rules.join(", ")})` : "last: nothing caught",
			`rules: ${activeRuleIds(guard, guardBudget.disabled).join(", ")}`,
			off.length ? `switched off: ${off.join(", ")}` : "",
			guard.rules.length ? `configured rules: ${guard.rules.map((rule) => `${rule.id} ${rule.pattern}`).join(" · ")}` : "",
			guard.allowPatterns.length ? `vetoes: ${guard.allowPatterns.join(" · ")}` : "",
			problems.length ? `guard config problems:\n${problems.map((error) => `  · ${error}`).join("\n")}` : "",
		]
			.filter(Boolean)
			.join("\n");
	};

	/** `/gatec guard …`: session-only knobs, so a false positive is answerable mid-run without editing config. */
	const guardCommand = async (parts: string[], ctx: ExtensionContext): Promise<void> => {
		const current = policy ?? refresh(ctx);
		const verb = (parts[0] ?? "").toLowerCase();
		const knownRule = (id: string): boolean => GUARD_BUILTIN_RULE_IDS.includes(id) || current.config.guard.rules.some((rule) => rule.id === id);
		if (verb === "off" || verb === "notify" || verb === "remind") {
			guardBudget.action = verb;
			ctx.ui.notify(`[gate] guard is "${verb}" for this session (${guardBudget.reminders} reminder(s) already spent)`, "info");
			return;
		}
		if (verb === "disable" || verb === "enable") {
			const id = parts[1]?.trim();
			if (!id) {
				ctx.ui.notify(`[gate] /gatec guard ${verb} <rule-id> — built-in rules: ${builtinRuleIds().join(", ")}`, "warning");
				return;
			}
			if (!knownRule(id)) {
				ctx.ui.notify(`[gate] no guard rule named "${id}" — /gatec guard lists the ones there are`, "warning");
				return;
			}
			if (verb === "disable") guardBudget.disabled.add(id);
			else guardBudget.disabled.delete(id);
			ctx.ui.notify(`[gate] guard rule ${id} ${verb === "disable" ? "off" : "on"} for this session`, "info");
			return;
		}
		if (verb === "reset") {
			resetGuardCounters(guardBudget);
			ctx.ui.notify("[gate] guard reminder budget cleared", "info");
			return;
		}
		if (verb === "default") {
			resetGuardSession(guardBudget);
			ctx.ui.notify("[gate] guard session overrides cleared (the config file is back in charge)", "info");
			return;
		}
		await ctx.ui.editor(
			"/gatec guard",
			[
				guardStatusLine(ctx),
				"",
				"/gatec guard off|notify|remind — what to do about a malformed call, for this session only",
				"/gatec guard disable|enable <rule-id> — switch one detector, for this session only",
				"/gatec guard reset — refill the reminder budget",
				"/gatec guard default — drop every session override",
			].join("\n"),
		);
	};

	/** One block about the sudden-stop supervisor for `/gatec status`. */
	const supervisorStatusLine = (ctx: ExtensionContext): string => {
		const current = policy ?? refresh(ctx);
		const supervisor = current.config.supervisor;
		const action = effectiveSupervisorAction(supervisor, supervisorBudget);
		const overridden = supervisorBudget.action !== undefined && supervisorBudget.action !== supervisor.action ? ` (session override of "${supervisor.action}")` : "";
		const off = [...supervisor.disableRules, ...supervisorBudget.disabled];
		const problems = current.errors.filter((error) => error.includes("gate.supervisor"));
		return [
			`supervisor: ${action === "off" ? "off" : `${action}${overridden}`}`,
			`continuations: ${supervisorBudget.continuations}/${supervisor.maxContinuations} (refilled by a real tool call, or by /gatec supervisor reset)`,
			supervisorBudget.last ? `last: ${supervisorBudget.last.label} (${supervisorBudget.last.rules.join(", ")})` : "last: nothing caught",
			`rules: ${activeSupervisorRuleIds(supervisor, supervisorBudget.disabled).join(", ") || "none"}`,
			`short text: ${supervisor.checkShortText ? `maxChars=${supervisor.shortText.maxChars}, maxWords=${supervisor.shortText.maxWords}, requireThinking=${supervisor.shortText.requireThinking}, requireNarration=${supervisor.shortText.requireNarration}` : "off"}`,
			off.length ? `switched off: ${off.join(", ")}` : "",
			supervisor.rules.length ? `configured rules: ${supervisor.rules.map((rule) => `${rule.id} ${rule.pattern}`).join(" · ")}` : "",
			supervisor.allowPatterns.length ? `vetoes: ${supervisor.allowPatterns.join(" · ")}` : "",
			problems.length ? `supervisor config problems:\n${problems.map((error) => `  · ${error}`).join("\n")}` : "",
		]
			.filter(Boolean)
			.join("\n");
	};

	/** `/gatec supervisor …`: session-only controls for a false positive or a one-off rescue. */
	const supervisorCommand = async (parts: string[], ctx: ExtensionContext): Promise<void> => {
		const current = policy ?? refresh(ctx);
		const verb = (parts[0] ?? "status").toLowerCase();
		if (verb === "off" || verb === "notify" || verb === "remind" || verb === "continue") {
			supervisorBudget.action = verb === "continue" ? "remind" : verb;
			ctx.ui.notify(`[gate] supervisor is "${supervisorBudget.action}" for this session (${supervisorBudget.continuations} continuation(s) already spent)`, "info");
			return;
		}
		if (verb === "disable" || verb === "enable") {
			const id = parts[1]?.trim();
			const knownRule = (ruleId: string): boolean =>
				(SUPERVISOR_BUILTIN_RULE_IDS as readonly string[]).includes(ruleId) || current.config.supervisor.rules.some((rule) => rule.id === ruleId);
			if (!id) {
				ctx.ui.notify(`/gatec supervisor ${verb} <rule-id> — built-in rules: ${SUPERVISOR_BUILTIN_RULE_IDS.join(", ")}`, "warning");
				return;
			}
			if (!knownRule(id)) {
				ctx.ui.notify(`[gate] no supervisor rule named "${id}" — /gatec supervisor lists the ones there are`, "warning");
				return;
			}
			if (verb === "disable") supervisorBudget.disabled.add(id);
			else supervisorBudget.disabled.delete(id);
			ctx.ui.notify(`[gate] supervisor rule ${id} ${verb === "disable" ? "off" : "on"} for this session`, "info");
			return;
		}
		if (verb === "reset") {
			resetSupervisorCounters(supervisorBudget);
			ctx.ui.notify("[gate] supervisor continuation budget cleared", "info");
			return;
		}
		if (verb === "default") {
			resetSupervisorSession(supervisorBudget);
			ctx.ui.notify("[gate] supervisor session overrides cleared (the config file is back in charge)", "info");
			return;
		}
		await ctx.ui.editor(
			"/gatec supervisor",
			[
				supervisorStatusLine(ctx),
				"",
				"/gatec supervisor off|notify|remind|continue — what to do about a sudden stop, for this session only",
				"/gatec supervisor disable|enable <rule-id> — switch one detector, for this session only",
				"/gatec supervisor reset — refill the continuation budget",
				"/gatec supervisor default — drop every session override",
			].join("\n"),
		);
	};

	const state = (ctx: ExtensionContext): GateState => ({
		// Reload per call: `loadPolicy` is mtime-stamped, so config edits apply without a restart (step 5).
		policy: refresh(ctx),
		sessionGrants,
		allowAll,
		subagentCalls,
		pendingNotes,
		policyChanged: (next: Policy) => {
			policy = next;
			applyToolVisibility(next);
		},
		allowAllChanged: (next: AllowAll) => applyAllowAll(ctx, next),
	});

	pi.on("session_start", (_event, ctx) => {
		clearSession(sessionGrants);
		hiddenByGate.clear();
		subagentCalls.clear();
		pendingNotes.clear();
		resetGuardSession(guardBudget);
		resetSupervisorSession(supervisorBudget);
		resetLoopGuard(loopState);
		allowAll = undefined;
		if (allowAllTimer) clearTimeout(allowAllTimer);
		allowAllTimer = undefined;
		const current = refresh(ctx);
		if (current.files.length === 0) {
			const seeded = seedConfig(resolveConfigPaths(ctx.cwd, true).globalFile);
			ctx.ui.notify(
				`[gate] no config file — wrote the generated best-practice seed to ${seeded.file}. ` +
					(seeded.checkerErrors.length ? `The generator check failed (${seeded.checkerErrors[0]}) — wrote the minimal gate-only file instead. ` : "") +
					`Edit it and run /gatec reload; /gatec seed regenerates.`,
				seeded.checkerErrors.length ? "warning" : "info",
			);
			footer(ctx);
		}
		report(ctx, current);
		footer(ctx);
	});

	pi.on("session_shutdown", (_event, ctx) => {
		clearSession(sessionGrants);
		hiddenByGate.clear();
		subagentCalls.clear();
		pendingNotes.clear();
		resetGuardSession(guardBudget);
		resetSupervisorSession(supervisorBudget);
		resetLoopGuard(loopState);
		allowAll = undefined;
		if (allowAllTimer) clearTimeout(allowAllTimer);
		allowAllTimer = undefined;
		ctx.ui.setStatus("pi-gate", undefined);
	});

	pi.on("tool_call", async (event, ctx) => {
		const gateState = state(ctx);
		// **The loop guard is asked first.** A call the context has already answered must never reach the
		// human as a dialog, and it must never reach a shell: the whole cost of the spiral this stops is one
		// identical result copied into the context per turn, and a dialog would pay that in attention instead.
		//
		// It is asked even when the gate is off, and only told to block when it is not: keeping the ledger
		// true while `/gatec off` means a write performed in between is seen, so switching the guard back on
		// cannot bring a stale answer with it. `emitToolCall` has no per-handler catch (unlike
		// `emitToolResult`), so a throw here would reach the model as an engine error and skip
		// `observeSubagentCall`, leaving later dialogs without the child's role: the guard never gets to be
		// the reason a call fails, and says so once rather than per call.
		let looped: ReturnType<typeof observeCall>;
		try {
			looped = observeCall(event, gateState.policy.config.loop, loopState, !disabled());
		} catch (error) {
			looped = undefined;
			if (loopState.errors++ === 0) ctx.ui.notify(`[gate] loop guard failed and let the call through: ${String(error).slice(0, 140)} — /gatec loop off to silence it`, "warning");
		}
		if (looped) {
			if (looped.notice) ctx.ui.notify(looped.notice, "warning");
			footer(ctx);
			return looped.result;
		}
		if (disabled()) return;
		const result = await handleToolCall(event, ctx, gateState);
		// The model made a call that worked: the guard's budget is for the trouble it is in, not for the run.
		if (!result?.block) {
			refillGuardBudget(guardBudget);
			refillSupervisorBudget(supervisorBudget);
		}
		return result;
	});

	// A shell the human ran themselves is the one write the guard cannot see coming — `! ./regen.sh` between
	// two turns changes what a read would report. Nothing is judged here; every answer is retired.
	pi.on("user_bash", (_event, ctx) => {
		noteWorldChanged(loopState);
		if (!disabled()) footer(ctx);
	});

	// The output guard: a call the model wrote as text instead of making would end the run as an answer.
	// The footer follows it, because "why did it keep going?" is asked while the run is still going.
	pi.on("turn_end", (event, ctx) => {
		if (disabled()) return;
		let guardHandled = false;
		const guardResult = guardTurnEnd(event, ctx, guardState(ctx), {
			onHandled: (handled) => {
				guardHandled = handled;
			},
		});
		if (guardResult || guardHandled) {
			footer(ctx);
			return guardResult;
		}
		const result = superviseTurnEnd(event, ctx, supervisorState(ctx));
		footer(ctx);
		return result;
	});

	// "Allow with reason": the note the human typed goes on the result of the call it approved.
	pi.on("tool_result", (event) => attachNote(event, pendingNotes));

	pi.on("before_agent_start", (_event, ctx) => {
		if (disabled()) return;
		applyToolVisibility(policy ?? refresh(ctx));
	});

	pi.registerCommand("gatec", {
		description: "Permission gate: status | grants | reload | seed [force] | allow [off|5min|session] | guard [off|notify|remind|disable <rule>|enable <rule>|reset|default] | supervisor [off|notify|remind|continue|disable <rule>|enable <rule>|reset|default] | loop [off|on|reset] | reset grants [project|global] | off | on",
		async handler(args: string, ctx: ExtensionContext) {
			const parts = args.trim().split(/\s+/).filter(Boolean);
			const sub = (parts[0] ?? "status").toLowerCase();

			if (sub === "off" || sub === "on") {
				offForSession = sub === "off";
				footer(ctx);
				ctx.ui.notify(offForSession ? "[gate] off for this session" : "[gate] on", offForSession ? "warning" : "info");
				return;
			}
			if (sub === "reload") {
				hiddenByGate.clear();
				const current = refresh(ctx);
				applyToolVisibility(current);
				footer(ctx);
				report(ctx, current);
				ctx.ui.notify(`[gate] reloaded ${current.files.length || "no"} config file(s), ${current.rules.length} rule(s)`, "info");
				return;
			}
			if (sub === "seed") {
				const force = (parts[1] ?? "").toLowerCase() === "force";
				const file = resolveConfigPaths(ctx.cwd, true).globalFile;
				if (force) {
					try {
						if (existsSync(file)) renameSync(file, `${file}.bak`);
					} catch (error) {
						ctx.ui.notify(`[gate] seed backup failed: ${(error as Error).message} — nothing written`, "error");
						return;
					}
				}
				const { text, errors } = buildSeedText();
				const written = writeDefaultConfig(file, errors.length ? seedFallbackText() : text);
				if (written.created) {
					refresh(ctx);
					footer(ctx);
					ctx.ui.notify(`[gate] wrote ${file}${force ? ` (previous file kept as ${file}.bak)` : ""}${errors.length ? ` — checker: ${errors[0]}` : ""}. /gatec reload to apply.`, errors.length ? "warning" : "info");
				} else {
					ctx.ui.notify(`[gate] ${file} already exists — edit it, or run /gatec seed force to regenerate (current file kept as ${file}.bak)`, "info");
				}
				return;
			}
			if (sub === "allow") {
				const mode = (parts[1] ?? "off").toLowerCase();
				if (mode === "off") {
					applyAllowAll(ctx, undefined);
					ctx.ui.notify("[gate] allow-everything is off", "info");
					return;
				}
				const next: AllowAll = mode === "session" ? { until: null } : { until: Date.now() + ALLOW_ALL_WINDOW_MS };
				applyAllowAll(ctx, next);
				ctx.ui.notify(
					next.until === null
						? "[gate] allow-everything on for this session — nothing will ask again, protected paths and pi's own config included"
						: `[gate] allow-everything on for ${ALLOW_ALL_WINDOW_MINUTES} minutes — nothing will ask again, protected paths and pi's own config included`,
					"warning",
				);
				return;
			}
			if (sub === "reset") {
				const kind: PersistedScope = parts[1] === "project" ? "project" : "global";
				const result = await resetPersisted(kind, ctx.cwd);
				refresh(ctx);
				ctx.ui.notify(
					result.ok ? `[gate] cleared ${kind} grants in ${result.file}` : `[gate] reset failed: ${result.error}`,
					result.ok ? "info" : "error",
				);
				return;
			}
			if (sub === "guard") {
				await guardCommand(parts.slice(1), ctx);
				return;
			}
			if (sub === "supervisor") {
				await supervisorCommand(parts.slice(1), ctx);
				return;
			}
			if (sub === "loop") {
				const loopConfig = (policy ?? refresh(ctx)).config.loop;
				const verb = (parts[1] ?? "status").toLowerCase();
				if (verb === "off") {
					loopState.offForSession = true;
					ctx.ui.notify(`[gate] loop guard is off for this session (${loopState.blocked} duplicate call(s) already blocked) — /gatec loop on puts it back`, "warning");
					footer(ctx);
					return;
				}
				if (verb === "on") {
					loopState.offForSession = false;
					ctx.ui.notify("[gate] loop guard is on for this session", "info");
					footer(ctx);
					return;
				}
				if (verb === "reset") {
					resetLoopGuard(loopState);
					ctx.ui.notify("[gate] loop guard forgot every call it had answered", "info");
					footer(ctx);
					return;
				}
				await ctx.ui.editor(
					"/gatec loop",
					[
						...loopStatusLines(loopState, loopConfig),
						"",
						"/gatec loop off|on — stop or start answering duplicates for this session only",
						"/gatec loop reset — forget the calls it has seen, so a question may be asked again",
						"durable knobs are gate.loop (enabled, maxRepeats, windowCalls, readOnlyCommands, mutatingCommands, excludeTools)",
					].join("\n"),
				);
				return;
			}
			if (sub === "grants") {
				const current = policy ?? refresh(ctx);
				const persisted = current.rules.filter((rule) => rule.origin === "grant");
				const body = [
					`session grants (${sessionGrants.length}, memory only):`,
					...(sessionGrants.length ? sessionGrants.map((g) => `  · ${g.surface} "${g.pattern}" ${g.action}`) : ["  (none)"]),
					`persisted grants (${persisted.length}):`,
					...(persisted.length ? persisted.map((r) => `  · [${r.scope}] ${r.surface} "${r.pattern}" ${r.action}`) : ["  (none)"]),
				].join("\n");
				await ctx.ui.editor("pi-gate grants", body);
				return;
			}

			const current = policy ?? refresh(ctx);
			const tools = pi.getAllTools().map((tool) => tool.name);
			const body = [
				`enabled: ${current.config.enabled && !disabled() ? "yes" : "no"}${pi.getFlag("no-gate") === true ? " (--no-gate)" : offForSession ? " (/gatec off)" : ""}`,
				`review log: ${current.config.reviewLog ? "on" : "off"} · prompt timeout: ${current.config.promptTimeoutMs || "wait"}`,
				`config files: ${current.files.length ? current.files.join(", ") : "none (built-in defaults)"}`,
				`trusted project dir: ${ctx.isProjectTrusted() ? "yes" : "no (project config ignored)"}`,
				`session grants: ${sessionGrants.map((g) => `${g.surface} "${g.pattern}"`).join(", ") || "none"}`,
				`allow-everything: ${!allowAll ? "off" : allowAll.until === null ? "on for this session" : `on for ${Math.max(0, Math.round((allowAll.until - Date.now()) / 1000))}s`} (absolute: no call reaches the dialog; only a \`deny\` rule or a \`gate.deny\` entry still blocks)`,
				`hidden tools: ${[...hiddenByGate].join(", ") || "none"}`,
				guardStatusLine(ctx),
				supervisorStatusLine(ctx),
				...loopStatusLines(loopState, current.config.loop),
				`rules: ${current.rules.length} · visible tools: ${recomputeActive(tools, current).length}/${tools.length}`,
				`bash surface: ${JSON.stringify(current.config.permission.bash ?? DEFAULT_GATE_CONFIG.permission.bash)}`,
				`network surface: ${JSON.stringify(current.config.permission.network ?? DEFAULT_GATE_CONFIG.permission.network)} · deny list: ${current.locked.length ? current.locked.map((rule) => `"${rule.pattern}"`).join(", ") : "none"} (blocks even with allow-everything on)`,
				regexPatternTimeouts.size ? `regex rules that ran past their time budget and stopped matching this session: ${[...regexPatternTimeouts].map((s) => `re:${s}`).join(", ")} — rewrite them bounded` : "",
				current.errors.length ? `problems:\n${current.errors.map((e) => `  · ${e}`).join("\n")}` : "problems: none",
			].join("\n");
			await ctx.ui.editor("/gatec status", body);
		},
	});
}
