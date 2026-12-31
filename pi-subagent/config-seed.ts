/**
 * The `subagent` half of the generated seed (see `pi-gate/config-seed.ts` for why a seed is generated at all).
 *
 * The live values are `DEFAULT_LIMITS`, the role table, `DEFAULT_TOOL_PROMPT` and the ceiling constants, and
 * the `==` doc prose names every number it quotes through those same constants, so the document a clean
 * install gets cannot outlive the code it describes. Two deliberate departures from the code defaults, and only
 * two: `defaultRole: "explore"` (a read-only default is the best-practice posture) and the role budgets in
 * {@link SEED_ROLE_BUDGETS}. Nothing here ships privilege: no grants, no live sampling bags, no `deny`, no
 * ladder beyond the shipped one — those stay `==` documentation, exactly where the old repo file had them.
 *
 * The module imports the pi-gate seed only to hand it this section; the direction (subagent → gate) is the one
 * the codebase already runs (`pi-subagent/config-file.ts` imports pi-gate constants), and the gate never
 * imports this side.
 */

import { EXTEND_TURNS_CEILING, MAX_EXTEND_OPTIONS } from "./config-contract/extend-options.ts";
import { ROLE_TIMEOUT_CEILING_MINUTES, ROLE_TURNS_CEILING } from "./config-contract/role-names.ts";
import { EXTENSION_STEPS } from "./ceiling.ts";
import { DEFAULT_LIMITS } from "./config-file.ts";
import { ROLES, ROLE_ORDER, type RoleName } from "./roles.ts";
import { DEFAULT_TOOL_PROMPT } from "./tool-declaration.ts";
import { MAX_CALLS_CEILING } from "../pi-gate/schema.ts";
import { provideSeedProvider } from "../pi-gate/config-seed.ts";

/** The seed's `subagent.defaultRole`: read-only, so an unnamed call cannot edit before it has read. */
export const SEED_DEFAULT_ROLE: RoleName = "explore";

/**
 * The seed's intentional budget choices: explore and review get the section ceiling (30 turns) instead of
 * their built-in 20/15 — a read-only role may spend turns, it cannot spend privilege.
 */
export const SEED_ROLE_BUDGETS: Record<string, { maxTurns: number }> = { explore: { maxTurns: 30 }, review: { maxTurns: 30 } };

/**
 * The child reporting rules the seed ships: the two house rules a report is judged by, privilege-free and
 * model-agnostic. `subagent.reportPromptTemplate` takes one string or a list; a list is read as lines.
 */
export const SEED_REPORT_PROMPT_TEMPLATE: readonly string[] = [
	"Keep waits short: never sleep or set a command timeout above 30 seconds. If a process needs longer, poll a cheap check (a file, a port, a pid) in a loop instead of one long blind wait.",
	"Never run the same expensive command (test suite, build) twice just to look at its output in two ways. Run it ONCE with the output saved: `cmd > /tmp/run.log 2>&1; echo exit=$?` , then grep, head or tail /tmp/run.log as often as you like. Reading a saved log is free; a second cargo test or npm build costs CPU and a whole round trip.",
];

/** The `==` doc keys of each built-in role entry; every number a sentence names is interpolated. */
const SEED_ROLE_DOCS: Record<RoleName, Record<string, string>> = {
	explore: {
		"==sampling": "suggested bag for a survey: { \"temperature\": 0.3, \"top_p\": 0.8, \"top_k\": 20 } — an explore is paid for paths and quotes it actually saw, and the model's own temp 1.0 is tuned for conversation, not retrieval. Move it onto a \"sampling\" key (no ==) to send it: merged over this model's own samplingParams from models.json, keys top-level in the body, read by the OpenAI-compatible APIs only",
		"==samplingByThinkingLevel": "suggested per-level bag for the sweep people run cheap: { \"off\": { \"temperature\": 0.2, \"presence_penalty\": 1.5, \"chat_template_kwargs\": { \"enable_thinking\": false, \"preserve_thinking\": true } } } — presence_penalty is what stops a stream with no thinking tokens from looping, and a bag naming chat_template_kwargs replaces pi's whole object, so repeat preserve_thinking in it (==roles.<name>.sampling.thinking)",
		"==budget": `${SEED_ROLE_BUDGETS.explore.maxTurns} turns is this file raising the built-in ${ROLES.explore.maxTurns}; subagent.maxTurns ${DEFAULT_LIMITS.maxTurns} caps it again at min(role, section). The read-only tool list is why this is the safe defaultRole`,
	},
	"general-purpose": {
		"==sampling": "suggested bag for a bounded edit job: { \"temperature\": 0.6, \"top_p\": 0.9, \"top_k\": 20 } — enough variety to pick a working command, not enough to invent a path. Move it onto \"sampling\" to send it; the \"*\" tools under the parent's gate, not the temperature, are what bound this role",
		"==samplingByThinkingLevel": "suggested: { \"xhigh\": { \"temperature\": 1.0 }, \"low\": { \"temperature\": 0.5 }, \"off\": { \"temperature\": 0.4, \"presence_penalty\": 1.5 } } — keyed by pi's level words and looked up with the level the run really settles on, so a block written for a rung this model has is folded onto the clamp; the level block wins over the flat one",
		"==budget": `${ROLES["general-purpose"].maxTurns} turns is the built-in number and subagent.maxTurns ${DEFAULT_LIMITS.maxTurns} cuts it back to ${Math.min(ROLES["general-purpose"].maxTurns, DEFAULT_LIMITS.maxTurns)} — the section can tighten a role, never raise one`,
	},
	review: {
		"==sampling": "suggested bag for a critique: { \"temperature\": 0.2, \"top_p\": 0.8, \"top_k\": 20 } — a finding has to be about the code that is there, and a review at temp 1.0 is the one that reports a plausible bug. Move it onto \"sampling\" to send it (==roles.<name>.sampling says what lands on the wire)",
		"==thinkingLevel": "this file sets no level, so a review child thinks at the session's. A written one is requested, not guaranteed: pi clamps it to the rungs models.json declares for this model, and /subagentc roles prints the level as written and as run. A read-only critique is where an explicit \"xhigh\" is worth asking for",
		"==budget": `${SEED_ROLE_BUDGETS.review.maxTurns} turns is this file raising the built-in ${ROLES.review.maxTurns}: a read-only role may spend turns, it cannot spend privilege`,
	},
	plan: {
		"==sampling": "suggested bag for a plan: { \"temperature\": 0.6, \"top_p\": 0.9, \"top_k\": 20 } — a plan pays for the paths it actually saw, and the model's own temp 1.0 is tuned for conversation. Move it onto a \"sampling\" key (no ==) to send it",
		"==samplingByThinkingLevel": "suggested: { \"xhigh\": { \"temperature\": 1.0 }, \"low\": { \"temperature\": 0.5 } } — keyed by pi's level words and looked up with the level the run really settles on; the level block wins over the flat one",
		"==budget": `${ROLES.plan.maxTurns} turns is the built-in number and subagent.maxTurns ${DEFAULT_LIMITS.maxTurns} cuts it back to ${Math.min(ROLES.plan.maxTurns, DEFAULT_LIMITS.maxTurns)} — a plan that must cite file:line needs the reads; the ceiling still decides`,
	},
	verify: {
		"==sampling": "suggested bag for a check-run: { \"temperature\": 0.2, \"top_p\": 0.8, \"top_k\": 20 } — a verdict is reported, not improvised, and a checker at temp 1.0 is the one that guesses a cause. Move it onto \"sampling\" to send it",
		"==samplingByThinkingLevel": "suggested: { \"low\": { \"temperature\": 0.4 }, \"off\": { \"temperature\": 0.2, \"presence_penalty\": 1.5 } } — running a check is mechanical; save the thinking for reading the failure",
		"==budget": `${ROLES.verify.maxTurns} turns is the built-in number, equal to subagent.maxTurns ${DEFAULT_LIMITS.maxTurns}; min(role, section) leaves the ceiling nothing to cut`,
	},
};

/** The `subagent` section of the seed, in the key order the old repo file used. */
export function subagentSeedSection(): Record<string, unknown> {
	const doc: Record<string, unknown> = {
		"enabled": DEFAULT_LIMITS.enabled,
		"model": "inherit",
		"defaultRole": SEED_DEFAULT_ROLE,
		"delegationPrompt": DEFAULT_LIMITS.delegationPrompt,
		"askToExtend": DEFAULT_LIMITS.askToExtend,
		"==askToExtend": "a spent budget is a question before it is a verdict: one dialog per run asks the human for more rope, and only an explicit \"Extend\" choice grants it — Esc, a dialog nobody answered, or no UI at all enforces the ceiling exactly as it was before this existed (subagent.askToExtend: false never asks). The budgets are per-role guesses, and the usual failure is a delegation that turns out bigger than the role guessed. The dialog's last choice, \"Session budget\", switches to the same rungs remembered for the session — which is what a LATER run is granted without being asked",
		"==extendOptions": `the rungs that dialog offers, one entry per rung. A written list REPLACES the shipped ladder ${EXTENSION_STEPS.map((step) => `${step.turns}/${step.minutes}`).join(", ")} (turns/minutes — a rung always hands out both together), so what you write is what you get, offered smallest-first, and a project file replaces the global one instead of merging into it: restate the rungs you want to keep. Both figures are required, bounded by turns 1..${EXTEND_TURNS_CEILING} and minutes 1..${ROLE_TIMEOUT_CEILING_MINUTES} — the turns ceiling is wider than the ${ROLE_TURNS_CEILING} a role may be configured to spend, because the largest rung a watching human clicks is theirs to size for a delegation bigger than any role guessed. The ladder is capped at ${MAX_EXTEND_OPTIONS} rungs, because the question is that list plus Reject plus the session-budget switch and a rung scrolled off the screen cannot be chosen: the surplus is reported by /subagentc limits, the largest rungs kept, and a rung the dialog never showed can never be granted`,
		"==extendOptions.example": "[{ \"turns\": 30, \"minutes\": 10 }, { \"turns\": 200, \"minutes\": 60 }, { \"turns\": 900, \"minutes\": 90 }] — three rungs you would actually click, and exactly three the dialog offers: the four shipped rungs are gone, because a written list replaces them rather than adding to them",
		"==disableExtendTurns": "turn counts of rungs to drop, applied after extendOptions replaces the ladder: [60, 100] removes the two shipped 60- and 100-turn rungs, and because the drop lists concatenate across files a project entry can remove a rung the global ladder wrote. A list that removes every rung is reported and ignored — the ladder before the drops stands",
		"==ceiling.dialog": "the rungs are configurable, the rules are not: Reject is the first choice of the run menu so a stray Enter ends the run rather than paying for more of it, one question is allowed per run, and the answer must name a rung that was shown on the menu you were looking at — a label from another ladder grants nothing. A run already past its budget keeps running while you answer, and the whole exchange gets one dialog's timeout however many menus you switch through",
		"==sessionBudget": "pick a rung from the dialog's \"Session budget\" menu and it is remembered for this session: every LATER run that spends its budget is handed that rope with no dialog at all, which is the whole point — you answer once, and twenty delegations read the same answer. It is bounded so that answer cannot do what a click should not: once per run (a broker spends it and never spends it twice on the same run), on that run's OWN base (the store keeps the +200t/+90m pair, never a total, so a 40-turn child becomes 240 and the next 40-turn child becomes 240 too — nothing one run was extended to is inherited by the next, which is the accumulation that made one 900-turn rung look like a permanent 940-turn ceiling), and never in place of the run's own question (a run that outlives the remembered rung is asked for more like any other, with that same rung at the front of the ladder, marked \"remembered, this run only\", so a second rung costs a click; Reject is still the first choice). A rung the config no longer offers is granted to nobody and shown nowhere but the session menu, where it can be forgotten. Like the permission dialog's session grants it is cleared at a session boundary and written nowhere. /subagentc budget shows it (and /subagentc limits prints it beside the ladder) and forgets it. subagent.extendOptions stays the durable knob",
		"requireFinalReport": DEFAULT_LIMITS.requireFinalReport,
		"==requireFinalReport": "the report is the artifact a delegation pays for, and two endings lose it: the clock's wall came down mid-turn, so the last message is the narration of a step the child never took (\"Now I'll write the code, starting with deps:\"); or the child wrote its next call as text (`[Tool call: bash]`), which runs nothing and ends the run there. With this on, such a child gets one more request on the same session with its tools switched off, so a message is its only move. That turn is bounded by its own 3 minutes, and is never asked of a run you stopped or of one the provider killed. With it off the run hands back whatever text it stopped on — flagged as a fragment either way, never presented as an answer",
		"continueCutReport": DEFAULT_LIMITS.continueCutReport,
		"==continueCutReport": "a third way to lose the report is invisible to the run itself: a provider that closes the stream in the middle of a sentence and reports a clean stop. The message IS the report and the stop reason is honest, so nothing in the protocol says the answer has a hole in it - the last line is read instead, for the shapes no finished report ends on: a ``` block left open, a code span the stream stopped inside, a run of hashes with nothing after them. On, that child gets one tool-less turn on the same session to write the rest, appended to what it already wrote, at ANY length: of the 2188 short answers in the local logs the one that ended inside an open code span was a cut, and a shape is a shape whatever the length of its report. The bets this reader used to make - a comma, a colon, a bracket, a heading whose siblings have bodies - are left to the inference engine's end-of-turn guard (fastasfuck `text-end-guard`, serve/engine.cpp::ends_where), which pays one token in the same stream where this pays a whole turn, is tried first, and may have been switched off on purpose for a like-for-like run. The misses are named: a child on a model with no such guard can end on a seventh heading and be believed. Off, the report comes back labelled `cut` with the seam quoted, and continuing it is the parent's job. The reader is deliberately blind to tails that merely look untidy - a line ending on a closed code span, a table row, a bullet with no full stop - because every false positive spends a turn on a child that already answered (pi-subagent/report-tail.ts)",
		"debugLog": DEFAULT_LIMITS.debugLog,
		"==debugLog": "one JSONL per child run in subagent.debugLogDir: the child's thinking, every nested call, every steer, the ceiling's decisions and the final report turn — the harness's side of a run, which the child's transcript under <sessionDir>/subagent/ does not record. The newest subagent.keepTranscripts files are kept, as the transcripts are. Off, nothing is written outside the transcript dir",
		"==debugLogDir": "where those files go; unset means <tmp>/pi-subagent (honouring TMPDIR). A written path is used verbatim, so a project file can point them at a scratch dir it cleans up itself",
		"==reportFile": "every run that did work writes a file to <sessionDir>/subagent/<child transcript>.report.md — a run that wrote text writes it whole: the child's own words, byte for byte, never truncated and never redacted, whatever subagent.maxResultBytes made the parent read; a run that wrote no text gets a harness note naming its transcript as the only copy, and an aborted half-message carries where it ended in a `cut:` line. That fidelity is the point: a later child handed the path must not have to wonder whether it is holding the middle of something. The harness's header in front of the text says who wrote it, whether the run finished, and whether the text is an answer at all (pi-subagent/transcript/report-spill.ts), and subagent.keepTranscripts keeps a report one shelf longer than the transcript it came out of, because a hand-off cites its path",
		"==reportFile.read": "the report dir lives under your agent dir (by default ~/.pi/agent), which is outside the workspace, so a child handed a report path is asking the gate about an external_directory — and gate.permission.external_directory: ask is a class-wide floor that an allow on read or on path does not answer. Nothing here names that path, so the choice stays yours: to stop paying a dialog per hand-off, add a concrete grant of your own to gate.permission.external_directory, e.g. \"~/.pi/agent/sessions/*/subagent/*.report.md\": \"allow\" — concrete, so it answers the floor, and narrow, so it speaks about a report and nothing else. Declining the dialog's own grant does the same for the rest of the session without editing a file",
		reportPromptTemplate: [...SEED_REPORT_PROMPT_TEMPLATE],
		"==reportPromptTemplate": "your reporting rules for a child, in your own words, as one string or a list of them — what counts as a finding (a file:line and the command that shows it, or the word unverified:), the shape of a summary, the things a child must never assume. A list is read as lines, so both spellings are the same value and the document stays readable here, beside the keys that decide what else a child is; an edit lands on the next child, because the config is re-read when a run starts. Absent means the two rules a child already gets: a locator on every claim, and a handed report verified before anything is built on it. One honest cost: these lines travel as the child's only context file, which pi renders into the system prompt of EVERY request the child makes, so the price is per child turn, not per run — three lines is right, a styleguide is not, and /subagentc limits prints what yours costs. This is the seam for house style: what a good report says is the project's business, while the report file's header and the hand-off's shape are not (pi-subagent/report-prompt.ts)",
		"==reportPromptTemplate.example": [
			"Lead with the verdict, then the evidence.",
			"Every claim names a file:line or the command that shows it; anything you did not check says unverified: in front of it.",
			"A step you skipped is a line in the report — do not describe work you did not do.",
		],
		"==maxCalls": `how many tool calls one child may make before it is told to conclude (exit: callLimit). It is a second budget, not the turn budget in other units: one response is one turn however many calls it issues, so turns bound the child that wanders and this bounds the child that repeats itself eight ways per response -- the run that started the loop guard spent 13 turns and 104 calls. It does not move with the ceiling dialog, which stays turns and minutes: a rung that grants 900 turns does not raise this, so a run extended past ~32 eight-call responses is still cut off here, and raising it is your call. The default is pi's own record bound (\`NESTED_CALL_LIMITS.maxCalls\`, ${DEFAULT_LIMITS.maxCalls}): past it pi truncates the parent's \`nestedCalls\` record and marks it incomplete, which is evidence about what the child did, nothing else -- the card, the report, the counters and the transcript all keep counting. A number in 1..${MAX_CALLS_CEILING}, capped; a run of ${MAX_CALLS_CEILING} nested calls is a bug, and every one of them passes through the parent tool pipeline. /subagentc prints this beside the turn ceiling, so which one binds is visible before the run, not after.`,
		"maxTurns": DEFAULT_LIMITS.maxTurns,
		"timeoutMinutes": DEFAULT_LIMITS.timeoutMinutes,
		"maxResultBytes": DEFAULT_LIMITS.maxResultBytes,
		"maxCalls": DEFAULT_LIMITS.maxCalls,
		"keepTranscripts": DEFAULT_LIMITS.keepTranscripts,
		"parallel": DEFAULT_LIMITS.parallel,
		"==parallel": "let several children run at once: when this is on, the model may issue several subagent calls in ONE message and they run together — still every call blocking, up to subagent.maxConcurrent at once. The rule that keeps the peace: of the calls in one message at most ONE may name a writable role (general-purpose, or any role whose tools can write) — the rest must be read-only, or the call is refused with an error naming the run it collided with. Two writable children editing the same files is the conflict this prevents; read-only children cannot collide. Off, the tool stays scheduled the way it always was: one child at a time, a second call fails. The batch scheduling is re-read at every agent start, so a flip lands without a restart (subagent.parallel)",
		"maxConcurrent": DEFAULT_LIMITS.maxConcurrent,
		"==maxConcurrent": "how many children run at once with subagent.parallel on, in 1..8 — a call past it is refused, never silently queued, so the model reads the cap instead of waiting on arithmetic it cannot see. Keep it where your machine's throughput actually is: on one GPU, decode is bandwidth-bound and more than 2-4 children rarely finish sooner. Inert while subagent.parallel is off",
		"poolTokens": DEFAULT_LIMITS.poolTokens,
		"==poolTokens": "the context tokens EVERY child run may occupy in total — the children's share of the machine's memory, stated as one fixed number, because nothing detectable says how much VRAM a local model server has left. Size it the way you size the server: on a 1M machine, 500k to the parent's own window and 500k here. Concurrent children split whatever running children have not reserved, equally within one message; each child is also capped by its model's own contextWindow (from models.json), and the surplus a small window cannot spend passes to the siblings behind it. A child whose share falls under subagent.minChildContextTokens is refused, not started on a useless window. 0 (the default) means no budget: every child keeps the model's window, exactly as before (pi-subagent/context-pool.ts)",
		"minChildContextTokens": DEFAULT_LIMITS.minChildContextTokens,
		"==minChildContextTokens": "the smallest context window a child will start on when subagent.poolTokens is set: below it the call is refused with what the pool still has, so a squeezed model never spends forty turns rediscovering it had no room to read a file",
		"bashTimeoutSeconds": DEFAULT_LIMITS.bashTimeoutSeconds,
		"==bashTimeoutSeconds": "the default wall-clock timeout for a child's bash calls that carry no explicit timeout — pi kills the whole process tree when it fires. It exists for the deadlocked command: the child waiting days on a pipe nobody will close. 0 (the default) means no timeout, exactly the old behaviour; 120 gives every such call 2 minutes. A call's own timeout wins when smaller, and is capped to this when bigger — a deadlock cannot bargain its way past the knob (pi-subagent/shims.ts)",
		tool: {
			description: DEFAULT_TOOL_PROMPT.description,
			promptSnippet: DEFAULT_TOOL_PROMPT.promptSnippet,
			promptGuidelines: [...DEFAULT_TOOL_PROMPT.promptGuidelines],
		},
		roles: {
			"==templates": `the ${ROLE_ORDER.length} entries below are the built-in roles written out whole — tools, description and child prompt copied verbatim from pi-subagent/roles.ts, budgets this file's own choice — so they are also the template for a new role: copy a block, rename the key to a name that is not a built-in, keep tools, and it is callable as subagent(role: "<name>") and listed in <delegation> and /subagentc roles. Nothing here retunes a request body: an "==" key is documentation, so every suggested sampling bag below is inert until you move it onto a real key`,
			explore: {
				tools: [...ROLES.explore.allowTools],
				description: ROLES.explore.description,
				prompt: ROLES.explore.prompt,
				maxTurns: SEED_ROLE_BUDGETS["explore"]?.maxTurns ?? ROLES.explore.maxTurns,
				timeoutMinutes: ROLES.explore.timeoutMinutes,
				...SEED_ROLE_DOCS.explore,
			},
			"general-purpose": {
				tools: [...ROLES["general-purpose"].allowTools],
				description: ROLES["general-purpose"].description,
				prompt: ROLES["general-purpose"].prompt,
				maxTurns: SEED_ROLE_BUDGETS["general-purpose"]?.maxTurns ?? ROLES["general-purpose"].maxTurns,
				timeoutMinutes: ROLES["general-purpose"].timeoutMinutes,
				...SEED_ROLE_DOCS["general-purpose"],
			},
			review: {
				tools: [...ROLES.review.allowTools],
				description: ROLES.review.description,
				prompt: ROLES.review.prompt,
				maxTurns: SEED_ROLE_BUDGETS["review"]?.maxTurns ?? ROLES.review.maxTurns,
				timeoutMinutes: ROLES.review.timeoutMinutes,
				...SEED_ROLE_DOCS.review,
			},
			plan: {
				tools: [...ROLES.plan.allowTools],
				description: ROLES.plan.description,
				prompt: ROLES.plan.prompt,
				maxTurns: SEED_ROLE_BUDGETS["plan"]?.maxTurns ?? ROLES.plan.maxTurns,
				timeoutMinutes: ROLES.plan.timeoutMinutes,
				...SEED_ROLE_DOCS.plan,
			},
			verify: {
				tools: [...ROLES.verify.allowTools],
				description: ROLES.verify.description,
				prompt: ROLES.verify.prompt,
				maxTurns: SEED_ROLE_BUDGETS["verify"]?.maxTurns ?? ROLES.verify.maxTurns,
				timeoutMinutes: ROLES.verify.timeoutMinutes,
				...SEED_ROLE_DOCS.verify,
			},
		},
		"==roles.<name>": {"tools": ["read", "grep", "find", "ls"], "description": "one line: what /subagentc roles prints and what the <delegation> prompt tells the model", "prompt": "replaces this role's built-in child prompt (it is not appended to it)", "maxTurns": 20, "timeoutMinutes": 10, "thinkingLevel": "off | minimal | low | medium | high | xhigh | max, then clamped to the levels models.json maps for this model (Qwen3.8-Flash-Next answers to reasoning_effort xhigh | medium | low, plus thinking off)", "sampling": {"temperature": 1, "top_p": 0.95, "top_k": 20, "min_p": 0, "presence_penalty": 0, "repetition_penalty": 1}, "samplingByThinkingLevel": {"low": {"temperature": 0.8, "top_p": 0.9}, "medium": {"temperature": 0.9, "top_p": 0.92}, "xhigh": {"temperature": 1, "top_p": 0.95}, "off": {"temperature": 0.7, "top_p": 0.8, "top_k": 20, "min_p": 0, "presence_penalty": 1.5, "repetition_penalty": 1, "chat_template_kwargs": {"enable_thinking": false, "preserve_thinking": true}}}},
		"==roles.<name>.fields": "every field is optional, and a written one replaces the built-in value; maxTurns 1..200 and timeoutMinutes 1..120 are then capped by subagent.maxTurns/timeoutMinutes, so a run gets min(role, section)",
		"==roles.<name>.tools": "\"*\" means the parent's own callable set; a role naming one that does not exist must declare tools, or it is dropped; subagent, codemode and tool_search are stripped from any list",
		"==roles.<name>.sampling": "a free-form request-body bag merged last over the model's own samplingParams from models.json, so top_k, min_p, do_sample or any server key passes through; only the OpenAI-compatible APIs read it. The numbers above are Qwen3.8-Flash-Next's Thinking Mode preset from its model card (temp 1.0 / top_p 0.95 / top_k 20 / min_p 0 / presence_penalty 0 / repetition_penalty 1)",
		"==roles.<name>.samplingByThinkingLevel": "the same bag keyed by thinking level, merged over .sampling for every level the model declares and looked up with the level the run actually settles on. The card names two presets only: thinking (above) and Instruct/non-thinking, which is the \"off\" block (temp 0.7 / top_p 0.8 / presence_penalty 1.5) — presence_penalty is what keeps a stream with no thinking tokens from looping. xhigh/medium/low all take the card's thinking numbers as written; the differing rungs above are an example of per-effort tuning, not card values, and a level block needs only the keys you change",
		"==roles.<name>.sampling.wire": "keys land top-level in the body, so write chat_template_kwargs and top_k here and never under extra_body — that nesting is the OpenAI SDK's client-side convention, which the SDK flattens before the wire. verification/role-sampling-wire.mjs asserts the bytes a child is really sent",
		"==roles.<name>.sampling.thinking": "thinking on/off is pi's job: thinkingLevel is mapped to the field this model takes (enable_thinking, chat_template_kwargs or reasoning_effort, per models.json compat). Naming reasoning_effort in a bag cancels that and warns at config-settle, and naming chat_template_kwargs replaces pi's whole object — repeat preserve_thinking in it or the child loses the reasoning trace the card asks agents to keep",
		"==roles.<new-name>": `an entry naming a role that does not exist adds it: it then appears in <delegation> and /subagentc roles and is callable as subagent(role: "<new-name>"); names match [a-z][a-z0-9_-]{0,31}, case, spaces, - and _ being equal, so "Senior Reviewer" finds "senior_reviewer". Copy one of the ${ROLE_ORDER.length} written-out role blocks above rather than typing a tools list from memory`,
		"==roles.<name>.docs": "the == keys inside a role entry are the same convention: no parser reads them, and a == key where a role name would go is skipped, not refused, because an unread note must never report a config error — an error makes the file degraded and floors every call",
		"==tool": "subagent.tool, written out in full above, rewords the tool's own model-facing strings: description (what the model weighs when it picks a tool), promptSnippet (its line in <available_tools>) and promptGuidelines (the <rules> bullets). The values written there are exactly pi-subagent/tool-declaration.ts's fallback text, spelled out so they are edited here rather than in code — delete a field to take the shipped text back, delete the whole block to change nothing. __tests__/registration.test.ts fails if the two ever differ. pi snapshots a registered tool when the extension loads, so an edit lands on the next request, not the next tool call: the description through prepareLoadout, the snippet and bullets through before_agent_start. Only the role parameter's schema text stays as it was at load, which is why it names no default role and the current list rides in the description",
		"==tool.tokens": "{{roles}} expands to one clause per role with its description (\"explore = Read-only survey of a code base or system, ...\"; a role whose entry wrote no description is listed by name alone), {{roleNames}} to the names alone, {{defaultRole}} to subagent.defaultRole — all three from the effective table, per request. Both lists stop at 8 roles and say \"and N more role(s) in subagent.roles\", the bound <delegation> uses; a role past the bound is still callable, and a wrong name is refused with the full list. Write {{roles}} rather than typing a list: a role added under subagent.roles then appears in the description, the <rules> bullets and the parameter list with no code change, and prose cannot drift from the roles that exist. A {{...}} that is not one of those three is a config error and that field is ignored, so a typo never reaches the model — text pi would not read as a placeholder does reach it verbatim",
	};
	return doc;
}

/** Hand the gate seed module this section; called once from `piSubagent()` at extension load. */
export function registerSubagentSeedProvider(): void {
	provideSeedProvider(() => subagentSeedSection());
}
