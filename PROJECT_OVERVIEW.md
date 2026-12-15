<!-- codegraph-file-count: 114, last-commit: 707f6be52d5f0fcb453a101e793db1af442baad6 -->

# pi-disciple v2.1.0 — TypeScript (strict ESM) pi extensions

## Purpose

Two independent **pi** (coding-agent harness) extensions built to the plan in `.scratch/ARCHITECTURE_PLAN_pi-sub-gate.md`, shipped from one repo and loaded together by `package.json → pi.extensions`. `pi-gate/` is a multi-scope permission gate: it turns every `tool_call` into a policy `Decision` (path / command / network facts → layered rules → dialog) and additionally runs an *output guard* that catches a model writing a tool call as text instead of making it. `pi-subagent/` adds one blocking `subagent(role, task)` tool that runs a child `AgentSession` in-process with zero extensions, a role table, wall-clock/turn ceilings with a human "extend?" dialog, and a report spilled to a transcript file; with `subagent.parallel` the model may issue several calls in one message and they run together — bounded by `maxConcurrent`, one writable child, and a fixed context-token pool. Language stack: TypeScript only (134+ `.ts`, strict, `noEmit`, run directly by pi), plus 11 hand-run `.mjs` live probes in `verification/` and one Python analysis helper.

## Architecture

```
pi harness events ──> pi-gate/index.ts ──> handle.ts ──> inspect(extract Facts) ──> fact-evaluation(evaluate)
tool_call ───────────> pi-gate/index.ts ──> loop-guard/ (identity · effect · ledger) ──> block a duplicate read
turn_end ───────────> output-guard/turn-end-pipeline ──> detection ──> detectors/* ──> reminder message
grant accepted ─────> grants.ts (session array | file write, locked) ──> policy-loading re-read
pi.registerTool(subagent) ──> run.ts ──> child.ts (AgentSession + shims) ──> ceiling-clock ──> ceiling dialog (run menu \| session menu)
child tool call ────> shim.execute() ──> parent ExtensionToolContext.executeTool() ──> (back to tool_call above)
```

## File Tree

```
pi-disciple/
  package.json  tsconfig.json   pi.extensions = [pi-gate/index.ts, pi-subagent/index.ts]; ES2022/NodeNext, strict, noEmit, erasableSyntaxOnly
  config.json   the shipped default config both extensions seed from and document — one file at the repo root, because it carries both `gate` and `subagent`
  pi-gate/
    index.ts  handle.ts  inspect.ts  network.ts  prompt.ts  grants.ts  log.ts  config-file.ts  ordered-unique.ts
    schema.ts  match.ts  policy.ts  guard.ts        facades: re-export the sub-packages, no logic
    config-contract/        parsed config sections + shared vocabularies (8 files)
    loop-guard/             the duplicate-call guard: call identity, effect, per-actor ledger (4 files)
    pattern/                regex / glob / path / shell-segmentation primitives (8 files)
    policy-resolution/      Rule/Policy/Decision types, loading, evaluation, grant offers (6 files)
    output-guard/           turn_end malformed-call detection + detectors/ (12 files)
    render/text.ts          dialog/footer text
  pi-subagent/
    index.ts  run.ts  child.ts  child-request.ts  child-messages.ts  call-text.ts  final-report.ts  shims.ts  roles.ts
    config-view.ts  config-file.ts  ceiling.ts  render.ts  delegation.ts  tool-declaration.ts  prompt.ts  labels.ts
    model-override.ts  sampling.ts  report-budget.ts  report-prompt.ts  report-tail.ts  run-guard.ts  stop-api.ts  stop-dialog.ts  run-exit.ts
    reasoning.ts  streaming.ts  context-usage.ts  context-pool.ts
    budget/  card/  transcript/  config-contract/                                (17 files)
  verification/  .scratch/     10 live .mjs RPC/TUI probes + `stop-client.ts` (a stop-API client) (not in `npm test`); plan doc + .py helper; `temp-sandbox.mjs` (a probe's temp folder, deleted on exit)
  test/          `temp-sandbox.ts` (the one place a test makes a folder on disk), `sandbox-folders.ts` (where they live, how a stale one is recognised), `sandbox-teardown.ts` (the run's last word), `temp-sandbox.test.ts` (the guard)
```

Scopes: `pi-gate` 66 files (13 root, 39 subsystem, 14 tests), `pi-subagent` 70 (30 root, 17 subsystem, 23 tests), other 1. Both are over the 60 mark, so both are candidates for their own overview file.

## Component Roles

### pi-gate (permission gate)

| File / Module | Role | LOC | Key Exports (with signatures) |
|---|---|---|---|
| pi-gate/index.ts | Extension entry: registers `--no-gate` flag, `/gatec`, the footer, and all six event handlers. | ~430 | `piGate(pi: ExtensionAPI)` |
| pi-gate/handle.ts | The permission pipeline for one `tool_call`: hard-deny → policy → allow-all → ask → apply grant → log. | ~338 | `handleToolCall(event, ctx, state: GateState, deps?: GateDeps): Promise<ToolCallEventResult \| undefined>`; `attachNote(event: ToolResultEvent, notes: PendingNotes): ToolResultEventResult \| undefined`; `observeSubagentCall(state, event): void`; `subagentOwner(state, parentToolCallId?): {role, task} \| undefined`; `setAllowAll(state, allowAll: AllowAll): void` |
| pi-gate/inspect.ts | Turns a tool call into `Facts` (surfaces, path spellings, shell segments, hosts) via per-surface extractors. | ~256 | `extract(toolName, input: Record<string,unknown> \| undefined, cwd, call: {callId, parentCallId?}): Facts`; `shellSegments(facts): string[]`; `isShellTool(toolName): boolean`; `segmentEnvPrefix(seg): string[]`; `redirectTargets(seg): string[]` |
| pi-gate/network.ts | Egress facts: parse a host out of any token spelling, decide loopback/metadata, match domain rules. | ~390 | `parseNetworkTarget(token): NetworkTarget \| undefined`; `networkTargets(seg, cwd): string[]`; `hostDomainMatches(pattern, host): boolean`; `canonicalIpv4(value): string \| undefined`; `isMetadataEndpoint(host): boolean` |
| pi-gate/prompt.ts | The human half: dialog title/options, grant summary text, block reasons, and `ask()`. | ~177 | `ask(ctx, decision: Decision, options: {cwd, signal?, timeoutMs?, sub?, io?, note?}): Promise<AskResult>`; `blockReason(decision, kind: "policy_deny"\|"hard_deny"\|"user_abort"\|"no_ui", instruction?): string`; `neededOffers(decision): GrantOffer[]`; `ruleLine(decision): string` |
| pi-gate/grants.ts | Session-scoped grants array + persisted grant files under an in-process file lock. | ~182 | `createSessionGrants(): GrantRule[]`; `appendSession(grants, offer): GrantRule[]`; `appendPersisted(offer, scope: "global"\|"project", cwd): Promise<WriteResult>`; `resetPersisted(kind, cwd): Promise<WriteResult>`; `hasSessionGrant(grants, surface, value): GrantRule \| undefined` |
| pi-gate/config-file.ts | Read/seed `<scope>/extensions/pi-disciple/config.json` (slug `EXTENSION_CONFIG_SLUG`) with JSONC tolerance and mtime probe. | ~124 | `readConfigFile(file): ConfigFileRead`; `getGlobalConfigFile(agentDir?): string`; `getProjectConfigFile(cwd): string`; `writeDefaultConfig(file, text): {created, error?}`; `stripJsonComments(text): string` |
| pi-gate/log.ts | Redacted JSONL review + guard logs under `extensions/pi-disciple/logs/`. | ~89 | `reviewLog(path, entry: LogEntry): Promise<void>`; `guardLog(path, entry: GuardLogEntry): Promise<void>`; `redact(text): string`; `defaultLogPath(): string` |
| pi-gate/ordered-unique.ts | First-seen-order dedupe list the fact collectors share (a `Set` would lose the order). | ~15 | `pushUnique<T>(list: T[], value: T): boolean` |
| pi-gate/schema.ts | Facade over `config-contract/` — the **only** module pi-subagent may import (type-only). | ~19 | no exports declared; `export * from "./config-contract/*"` |
| pi-gate/policy.ts | Facade over `policy-resolution/`, keeps module-level re-exports. | ~32 | no exports declared; `export * from "./policy-resolution/*"` |
| pi-gate/match.ts | Facade over `pattern/` + `render/`. | ~22 | no exports declared; `export * from "./pattern/*"` |
| pi-gate/guard.ts | Facade over `output-guard/`; doc-only prose explaining the guard. | ~38 | no exports declared; `export * from "./output-guard/*"` |
| pi-gate/policy-resolution/call-decision.ts | The decision vocabulary: every interface the pipeline passes around. | ~170 | `interface Rule extends PermissionEntry`; `interface Policy`; `interface FactCheck`; `interface GrantOffer`; `interface Decision`; `type Stage = "command"\|"location"\|"network"`; `isLocationSurface(surface): boolean`; `isNetworkSurface(surface): boolean` |
| pi-gate/policy-resolution/fact-evaluation.ts | Core evaluator: facts → per-fact rule match → stage decisions → one call action. | ~301 | `evaluate(facts: Facts, policy: Policy): Decision`; `evaluateCall(toolName, input, cwd, call, policy): Decision`; `decideCall(stages, policy): {action, matched?}`; `isFullyDenied(toolName, policy): boolean`; `hiddenTools(toolNames, policy): string[]`; `recomputeActive(toolNames, policy): string[]` |
| pi-gate/policy-resolution/policy-loading.ts | Build a `Policy` from builtin + global + project + grants layers, cached by file mtime. | ~203 | `loadPolicy(cwd, trusted, agentDir): Policy`; `buildPolicy({cwd, trusted, agentDir, globalFile, projectFile}): Policy`; `withSessionGrants(policy, grants: readonly GrantRule[]): Policy`; `resolveConfigPaths(cwd, trusted, agentDir?): {globalFile, projectFile}`; `clearPolicyCache(): void` |
| pi-gate/policy-resolution/grant-offers.ts | Derive the rule a "allow next time" choice should write, per surface class. | ~131 | `offerGrant(facts, policy?): GrantOffer \| undefined`; `offerLocationGrant(facts, policy, checks): GrantOffer \| undefined`; `offerNetworkGrant(facts, policy, checks): GrantOffer \| undefined` |
| pi-gate/policy-resolution/surface-matching.ts | One rule lookup for one (surface, value) pair across the precedence ladder. | ~50 | `patternMatches(surface, pattern, value, segments?): boolean`; `matchRule(surface, value, policy, isToolSurface, segments?): Rule \| undefined`; `matchFact(...): {rule?, specificity}` |
| pi-gate/policy-resolution/override-mode.ts | The layer above the ladder: hard-deny list and timed "allow all" window. | ~67 | `matchHardDeny(facts, policy): {rule: HardDenyRule, value} \| undefined`; `allowAllActive(allowAll: AllowAll \| undefined, now: number): boolean` |
| pi-gate/pattern/shell-segmentation.ts | Bash-aware split: segments, heredocs, `$(…)`, env prefixes, quoting. | ~185 | `segmentCommands(command): string[]`; `tokenize(seg): string[]`; `peelEnvPrefix(seg): {command, stripped}`; `hasUnparsedExpansion(seg): boolean` |
| pi-gate/pattern/shell-commands.ts | Command identity: wrappers, interpreters, destructive heads, pattern suggestions. | ~151 | `normaliseCommand(seg): string`; `suggestBashPattern(seg): string`; `commandName(seg): string`; `isWrappedSegment(seg, inPipeline?): boolean`; `isDestructiveHead(seg): boolean` |
| pi-gate/pattern/regex-dialect.ts | The `re:` pattern dialect, with ReDoS shape rejection and a per-round match budget. | ~145 | `isRegexPattern(pattern): boolean`; `compileRegexPattern(pattern): RegExp \| undefined`; `regexPatternError(pattern): string \| undefined`; `beginRegexRound(): void` |
| pi-gate/pattern/path-spellings.ts | Every spelling of a path a rule could name (relative, absolute, realpath). | ~93 | `pathSpellings(p, cwd): string[]`; `pathPatternMatches(pattern, spelling): boolean`; `directoryPattern(spelling): string`; `realpathNearest(p): string \| undefined` |
| pi-gate/pattern/protected-locations.ts | The always-ask floors: protected config/paths, and writes outside the cwd. | ~55 | `protectedPathGlobs(cwd, agentDir): string[]`; `isProtectedPath(spellings, globs): boolean`; `isExternalPath(spellings, cwd): boolean` |
| pi-gate/pattern/glob.ts | `*`/`**` matching plus `~` expansion; the leaf every matcher bottoms out in. | ~66 | `wildcardMatch(pattern, value): boolean`; `expandHome(p): string` |
| pi-gate/pattern/compound-patterns.ts | Chained (`&&`, `;`) patterns matched segment by segment. | ~45 | `compoundPatternParts(pattern): string[] \| undefined`; `matchesSegmentPattern(patternSegments, segments): boolean` |
| pi-gate/pattern/rule-shape.ts | What a rule's text says about it (exact vs. scoped). | ~25 | `isExactRule(rule: {pattern}, value): boolean`; `isScopedRule(rule?: {surface, pattern}): boolean` |
| pi-gate/loop-guard/loop-guard.ts | The `tool_call` seam of the loop guard: one actor ledger per session and per child run, and the note a blocked duplicate is answered with. Keeps the ledger true while it may not block, and never lets its own failure stop a call. | ~193 | `createLoopGuardState(): LoopGuardState`; `observeCall(event, config: LoopConfig, state, mayBlock = true): LoopNotice \| undefined`; `actorOf(event): string`; `noteWorldChanged(state): void`; `resetLoopGuard(state): void`; `duplicateCallText(toolName, input, verdict, config): string`; `loopStatusLines(state, config): string[]`; `ACTOR_LIMIT` |
| pi-gate/loop-guard/call-effect.ts | Can this call change the world? The only question answered before a repeat may be answered from memory. | ~179 | `classifyCall(toolName, input, config): "read" \| "write"`; `isReadOnlySegment(seg, config): boolean`; `callHead(toolName, input): string`; `READ_ONLY_TOOLS`, `READ_ONLY_COMMANDS`, `NEVER_READ_HEADS`, `WAIT_HEADS`, `READ_ONLY_SUBCOMMANDS` |
| pi-gate/loop-guard/call-identity.ts | The key one call is filed under: sorted argument tree, shell spacing re-flowed outside quotes only. | ~55 | `callKey(toolName, input): string`; `collapseSpacing(command): string` |
| pi-gate/loop-guard/repeat-tracker.ts | What one actor has already asked since the last write, and whether this asking is the one to block (a clone asked back-to-back gets one run, a re-ask with something between gets `maxRepeats`). Counting and announcing belong to the caller, so a guard that is off keeps the truth. | ~151 | `createActorTracker(): ActorTracker`; `countRead(tracker, key, callId, config): RepeatVerdict \| undefined`; `markBlocked(tracker, key): void`; `noteWrite(tracker): void`; `CALLS_PER_ACTOR` |
| pi-gate/config-contract/action-vocabulary.ts | The 3-value action alphabet shared by both extensions. | ~76 | `type Action = "allow"\|"ask"\|"deny"`; `type Scope`; `interface PermissionEntry`, `GrantRule`, `HardDenyRule`; `mostRestrictive(a, b): Action`; `isRecord(v): v is Record<string,unknown>` |
| pi-gate/config-contract/gate-section.ts | Parse/flatten the `gate` section: permission, hardDeny, grants. | ~226 | `parseGateConfig(raw, where): ParsedGateConfig`; `flattenPermission(permission): PermissionEntry[]`; `parseHardDenyList(raw, where, errors): HardDenyRule[]`; `parseGrantList(raw, where, errors): GrantRule[]` |
| pi-gate/config-contract/loop-section.ts | Parse/deep-merge the `gate.loop` section (the loop guard's knobs). | ~145 | `interface LoopConfig`; `DEFAULT_LOOP_CONFIG`; `LOOP_NOTE_STYLES`; `parseLoopConfig(raw, where, errors): Partial<LoopConfig>`; `mergeLoopConfigs(files): LoopConfig`; `LOOP_WINDOW_LIMIT` |
| pi-gate/config-contract/guard-section.ts | Parse/deep-merge the `gate.guard` section. | ~215 | `parseGuardConfig(raw, where, errors): Partial<GuardConfig>`; `mergeGuardConfigs(files): GuardConfig`; `type GuardAction = "off"\|"notify"\|"remind"` |
| pi-gate/config-contract/subagent-section.ts | Parse the `subagent` section: limits, model pin, role table, tool declaration text, extension ladder, parallel/pool knobs. | ~480 | `parseSubagentConfig(raw, where?): ParsedSubagentConfig`; `parseRolesConfig(raw, where, errors): RoleConfigMap \| undefined`; `parseToolPromptConfig(raw, where, errors): SubagentToolPrompt \| undefined`; `parseExtendOptions(raw, where, errors): ExtendOption[] \| undefined`; `parseDisableExtendTurns(raw, where, errors): number[] \| undefined`; `parseModelValue(value): ModelValue`; `MAX_EXTEND_OPTIONS`; `EXTEND_TURNS_CEILING`; `MAX_CONCURRENT_CEILING`; `SUBAGENT_TOOL_PROMPT_TOKENS` |
| pi-gate/config-contract/role-vocabulary.ts | Role names/ids, thinking-level words, the `RoleConfig` shape. | ~80 | `type SubagentRoleName = "explore"\|"general-purpose"\|"review"`; `interface RoleConfig`; `type RoleConfigMap`; `isThinkingLevelWord(v): v is ThinkingLevelWord`; `foldRoleId(value): string` |
| pi-gate/config-contract/sampling-vocabulary.ts | Tolerant parse of `.sampling` / `.samplingByThinkingLevel` bags. | ~102 | `type SamplingValue`; `parseRoleSampling(value, id, where, errors): Pick<RoleConfig,"sampling"\|"samplingByThinkingLevel"\|"thinkingLevel">`; `parseSamplingBlock(value, where, errors): SamplingConfig \| undefined` |
| pi-gate/config-contract/tolerant-parse.ts | The typed-read probes every parser shares; a bad key is an error, not a throw. | ~46 | `readBoolean(doc, key, label, errors): boolean \| undefined`; `readNumber(doc, key, label, min, errors): number \| undefined`; `checkedPattern(pattern, label, errors): string \| undefined` |
| pi-gate/output-guard/turn-end-pipeline.ts | The `turn_end` handler: detect, budget, notify or inject a reminder. | ~139 | `guardTurnEnd(event: TurnEndEvent, ctx, state: GuardTurnState, deps?: GuardTurnDeps): TurnEndEventResult \| undefined`; `effectiveGuardAction(config, budget): GuardAction` |
| pi-gate/output-guard/detection.ts | Rule dispatch: run the active detectors in order, return the first hit. | ~83 | `detectMalformedCall(input: GuardInput): GuardHit \| undefined`; `activeRuleIds(config, sessionDisabled?): string[]` |
| pi-gate/output-guard/detectors/tag-rules.ts | XML dialect: `<tool_call>`, `<invoke name=>`, `<parameter>` fragments. | ~92 | `callTags(scan: Scan): Tag[]`; `isCallNamePrefix(name): boolean`; `isToolNamePrefix(name, scan): boolean` |
| pi-gate/output-guard/detectors/json-rules.ts | JSON dialect: call-shaped objects and truncated call tails. | ~152 | `isCallShapedJson(value, depth?): boolean`; `jsonCandidates(text): {source, end}[]`; `isTruncatedCall(text): boolean` |
| pi-gate/output-guard/detectors/protocol-tokens.ts | Literal protocol-token rules (the `<tool_call>`-style markers). | ~29 | no exports (rules register through `rule-registry.ts`) |
| pi-gate/output-guard/message-scan.ts | Pre-scan a message once: strip code fences, collect tags, resolve tool names. | ~41 | `buildScan(text, toolNames: ReadonlySet<string>, config): Scan`; `stripCode(text): string` |
| pi-gate/output-guard/tag-shapes.ts | Tag lexer shared by the tag rules. | ~72 | `scanTags(text): Tag[]`; `normaliseTagName(name): string`; `hasArgumentShape(tag): boolean` |
| pi-gate/output-guard/rule-registry.ts | id → rule table, and the user's own patterns grafted onto it. | ~41 | `builtinRuleIds(): string[]`; `matchConfiguredPattern(pattern, text): string \| undefined` |
| pi-gate/output-guard/session-budget.ts | Per-session reminder/notice budget with refill. | ~46 | `createGuardBudget(): GuardBudget`; `refillGuardBudget(budget): void`; `resetGuardSession(budget): void`; `resetGuardCounters(budget): void` |
| pi-gate/output-guard/guard-rule.ts | The `Rule` / `GuardHit` contracts one detector implements. | ~22 | `interface Rule`; `interface GuardHit` |
| pi-gate/output-guard/guard-limits.ts | Tuning constants and the guarded message type id. | ~28 | `GUARD_MESSAGE_TYPE`, `REMINDABLE_STOP_REASONS`, `THINKING_TAIL_CHARS`, `JSON_CANDIDATE_LIMIT`, `THINKING_RULE_ID` |
| pi-gate/output-guard/reminder-copy.ts | The reminder/notice text a detected call produces. | ~25 | `reminderText(hit: GuardHit, truncated: boolean): string`; `guardNotice(hit, action: GuardAction): string` |
| pi-gate/render/text.ts | Markdown-safe text for dialogs and footer. | ~41 | `codeSpan(value): string`; `shorten(value, maxChars): string`; `displaySnippet(value, maxChars): string` |
| pi-gate/__tests__/ (13 files) | Vitest suites: unit + `wiring.test.ts` boots the real extension against a fake `ExtensionAPI`; `stages.test.ts` asserts stage behaviour. | ~2.6k | n/a |

### pi-subagent (delegation tool)

| File / Module | Role | LOC | Key Exports (with signatures) |
|---|---|---|---|
| pi-subagent/index.ts | Extension entry: `subagent` tool (TypeBox params; `executionMode` follows `subagent.parallel`, re-registered at `before_agent_start` when it flips), `/subagentc` (incl. `budget`, which shows/forgets the session budget), `before_agent_start` delegation section; clears the session budget at session boundaries. | ~540 | `piSubagent(pi: ExtensionAPI)`; `applyDelegationSection(options: PromptSectionsLike, limits, roles?): string`; `prepareRoleArgs(args): ToolArgs`; `withContextCap(model, share): Model` |
| pi-subagent/run.ts | Turns a `ChildResult` into the tool result the parent model reads, with the byte budget applied, the report-source banner and the report's path on every run — and the `report: NOT WRITTEN` line when the spill failed; the facade over `card/`. | ~180 | `composeResult(result: ChildResult, role: RoleId, maxResultBytes, elapsedMs, extra?: Partial<SubagentDetails>): AgentToolResult<SubagentDetails>`; `reportNote(source, hasText, reason?, tail?): {header?, banner?}` |
| pi-subagent/child.ts | Build and run the child `AgentSession` (no extensions, shim tools, ceiling clock, transcript dir, live stream sample), then guarantee it answers. | ~740 | `runChild(input: ChildRunInput): Promise<ChildResult>`; `interface ChildResult`; `interface RunProgress`; `makeNullLoader(systemPrompt, contextFiles?): ResourceLoader`; `settleAbort(session, signal): Promise<void>`; `callTextReminder(hit)`; `LIVE_PROGRESS_TICK_MS`; `MAX_STEERS`/`MAX_CALL_REMINDERS` |
| pi-subagent/call-text.ts | Is this *text* a tool call the model wrote out by hand? The dialects, with code spans stripped, and the two windows they are judged on. | ~157 | `looksLikeToolCallText(text): boolean` (reminder path); `endsWithCallMarkup(text): boolean` (report path); `callTextEvidence(text): {id, evidence}?`; `callTextRuleIds(text): string[]`; `stripCode(text): string` |
| pi-subagent/final-report.ts | The report guarantee: what the run's freshest text is worth, and the one tool-less turn that makes an unanswered child answer — or writes the rest of one its provider stopped early. | ~240 | `classifyReport({text, stopReason?, hasToolCall?}): ReportShape`; `planFinalReport({exit, shape, allowed, cut?, continueCut?}): ReportPlan`; `requestFinalReport(session, {prompt, graceMs?, signal}): Promise<FinalReportOutcome>` (the grace bounds the whole rescue, not just the request); `finalReportPrompt(reason, tail?)`; `FINAL_REPORT_GRACE_MS` |
| pi-subagent/report-tail.ts | Does the *last line* of a report prove its provider closed the stream mid-thought? A heading at a level the report already used, a heading cut in the middle of its hashes, an inline code span or a ``` block left open, a comma where a sentence ended (`;` is not one: `free(p);` is a finished answer). One rule with `ends_message()` in the inference server, which measures the same tails on the stream. |
| pi-subagent/child-request.ts | Resolve the child's model + thinking level + sampling from the role, honouring `inherit` pins. | ~102 | `resolveChildRequest({role, sessionModel, overridden, sessionThinkingLevel, onWarning}): ChildRequest`; `resolveModelPin(pin, registry, sessionModel, onWarning): ChildModelPin` |
| pi-subagent/child-messages.ts | Read the child transcript back: what a message carries (including call markup on the text channel), final text, usage totals, generation counters, context pressure. | ~169 | `contentShape(message): {text, toolCall, callText}`; `assistantText(message): string`; `assistantThinking(message): string`; `lastAssistantText(messages): string`; `lastAssistantMessage(messages): AgentMessage?`; `totalUsage(messages): Usage \| undefined`; `generationStats(messages): GenerationStats`; `lastAssistantError(messages): string \| undefined`; `contextTokens(message): number` |
| pi-subagent/context-usage.ts | How full the child's own context window is — the one figure that says how much room a run that cannot compact has left. pi's `AgentSession.getContextUsage()` is the source (projected, so a tool result no response has billed yet is counted); the fallback is the billed size of the last response, which is what the overflow steer divides. A projected zero is refused: an empty branch is not an empty context. | ~85 | `interface SubagentContextUsage` (`{tokens: number \| null, contextWindow: number, percent: number \| null}`); `readContextUsage(session, contextWindowFallback?): SubagentContextUsage \| undefined`; `formatContextUsage(usage): string` (`ctx 43%`) |
| pi-subagent/reasoning.ts | The bounded view of a child's thinking that is safe to send on every progress tick (newest turns, per-turn clip, `truncated`). | ~78 | `createReasoningTrail(): ReasoningTrailBuilder`; `interface ReasoningTrail`, `ReasoningTurn`; `REASONING_TURN_CHARS`; `REASONING_TRAIL_CHARS` |
| pi-subagent/streaming.ts | The response that is streaming *right now*: what the in-flight response has produced (the provider's count when it named one, else characters / `CHARS_PER_TOKEN`), its own clock (`ms`, and `decodeMs` once the first token arrived), and the newest characters of its text — what a card needs to show a speed and a thought before the response ends. Cumulative within a response, bounded, and retired when it ends — except prose, whose last page survives the boundary labelled `ended` until the next response writes, because a child's answer usually lands between two progress events (a thought belongs to `reasoning.ts` and a call to `tool_execution_start`, so those tails are dropped: the card would print the same text twice) | ~262 | `createStreamTracker(): StreamTracker` (`begin(turn, message?, atMs?)`, `offer(event, message?, atMs?, turn?)` — an `*_end` event of another channel is a receipt and changes nothing, `end(atMs?)`, `sample(atMs?)`); `interface StreamProgress` (`ended` on a sample means the response finished with prose on the screen); `type StreamChannel`, `StreamEvent`, `StreamMessage`; `clipTail(text, maxChars): string`; `CHARS_PER_TOKEN`; `STREAM_PREVIEW_CHARS` |
| pi-subagent/shims.ts | Re-wrap parent tools for the child; `execute()` forwards into the parent pipeline, one at a time. | ~99 | `buildShims(tools: readonly AgentTool[], role: Role, host: ShimHost, limits?): ToolDefinition[]`; `isAllowedForRole(name, role): boolean`; `isDeniedByLimit(name, limits?): boolean`; `createQueue(): <T>(fn: () => Promise<T>) => Promise<T>` |
| pi-subagent/roles.ts | The role table: built-ins plus config-applied roles, tool sanitisation, per-role ceilings, which roles can write. | ~345 | `resolveCallRole(input, fallback: RoleId, roles?): {role?: Role, roleDefaulted}`; `applyRoleConfig(config: RoleConfigMap \| undefined): AppliedRoleConfig`; `effectiveBudget(role, limits): {turns, minutes}`; `isWritableRole(role): boolean` (`"*"` or any tool outside read/grep/find/ls/bash); `sanitiseTools(tools): {keep, dropped}`; `canonicalRole(input): RoleName \| undefined`; `mergeSamplingByLevel(base, override)` |
| pi-subagent/config-file.ts | Read the `subagent` section of the shared config (deliberate copy of `pi-gate/config-file.ts`), cached on the files' mtime and re-read on every tool call, so an edit lands on the next run. | ~365 | `loadSubagentLimits(cwd, trusted, agentDir?): LoadedLimits`; `readSubagentSection(file, errors): Record<string,unknown> \| undefined` |
| pi-subagent/config-view.ts | The `(all)\|model\|limits\|roles\|status\|budget\|models` text `/subagentc` prints, incl. the `session budget:` line and the parallel/pool rows, which travel with the dialog's settings; the highest fan-out module. | ~400 | `buildConfigView(input: ConfigViewInput, section?: ConfigSection): string`; `buildModelCatalog(models, opts?): string`; `formatRunning(running: readonly RunGuard[], now?): string`; `describeParentTools(tools): string` |
| pi-subagent/ceiling.ts | The "budget ran out" dialog broker: the ladder (written `subagent.extendOptions` **replaces** the shipped rungs, else the shipped ones), the two menus (per-run, and the session one whose choice later runs are granted without asking — once per run, on that run's own base), title, labels, answer mapping. | ~420 | `createCeilingBroker(host: CeilingBrokerHost): CeilingAskHandler`; `resolveExtensionSteps(options?, disabledTurns?): ExtensionStep[]`; `ceilingTitle(ask, menu?): string`; `ceilingPickFor(picked, steps?, menu?): CeilingPick`; `ceilingAnswerFor(picked, steps?): CeilingAnswer`; `ceilingLabels(steps?, menu?, remembered?): string[]`; `rememberedRungLabel(step): string`; `EXTENSION_STEPS` |
| pi-subagent/budget/ceiling-clock.ts | Wall-clock + turn counter with grant extensions, abort wiring, overflow detection. | ~282 | `createCeilingClock(host: CeilingClockHost): CeilingClock`; `interface CeilingClock`; `interface CeilingCounters` |
| pi-subagent/budget/ceiling-vocabulary.ts | Ceiling ask/grant/outcome types (no runtime imports). | ~80 | `type CeilingReason = "maxTurns"\|"timeout"`; `interface CeilingAsk`, `CeilingGrant`, `CeilingAnswer` (+`remembered`, +`autoApplied`), `CeilingReport`; `type CeilingAskHandler = (ask) => Promise<CeilingAnswer>` |
| pi-subagent/budget/session-budget.ts | The one rung a human answered with: in-memory store the broker hands to a later run *without asking* — bounded to once per run, added to that run's own role figures (a rung, never a total, so no ceiling is inherited between runs), and never the run's own question. Never written to a file; cleared at `session_start`/`session_shutdown`. | ~72 | `createSessionBudget(): SessionBudget`; `interface SessionBudget` (`get()`, `set(grant)`, `clear(): boolean`); `currentSessionBudget(): SessionBudget` |
| pi-subagent/model-override.ts | Resolve a human-written `provider/model` pin, incl. fuzzy `:`-less splits. | ~116 | `resolveChildModel(reference, registry, parent?): ChildModelResolution`; `parseModelRef(input, isProvider): ModelRef \| undefined`; `childThinkingLevel(model, requested): ThinkingLevel`; `childThinkingLabel(model, asked, effective, roleNamedLevel): string \| undefined` |
| pi-subagent/sampling.ts | Fold the role's sampling bag for the child's effective thinking level onto the request. | ~147 | `applyRoleSampling(model, role, thinkingLevel): AppliedRoleSampling`; `isSamplingCapable(model): boolean`; `roleThinkingLevel(role, inherited): ThinkingLevel`; `samplingLabel(applied): string` |
| pi-subagent/delegation.ts | The system-prompt section that teaches the model when to delegate, how to hand one child's report to the next, and — with `subagent.parallel` on — the multi-call rule (several calls in one message, at most one writable), generated from the live role table. | ~85 | `buildDelegationSection({defaultRole, roles?, parallel?}): string`; `roleLines(defaultRole, roles): string[]`; `delegationSectionWords(section): number`; `DELEGATION_WORD_BUDGET` |
| pi-subagent/tool-declaration.ts | The tool's model-facing text — description, snippet, rules bullets — built from the live role table, the `{{concurrency}}` sentence `subagent.parallel` decides, and `subagent.tool`, whose shipped values the config file also spells out. | ~140 | `buildToolDeclaration({roles, defaultRole, parallel?}, overrides?): ToolDeclaration`; `expandToolTokens(text, tokens): string`; `DEFAULT_TOOL_PROMPT`; `DEFAULT_ROLE_PARAMETER_DESCRIPTION` |
| pi-subagent/render.ts | Tool-call / tool-result renderers for the TUI card, including the live speed line and the streaming text. | ~245 | `renderSubagentCall(args, theme, context?): Text`; `renderSubagentResult(result, options, theme): Text`; `formatStatusLine(details, usage, theme): string`; `formatRunStats(details, usage): string`; `formatStreamLine(details, theme): string`; `STREAM_LINE_CHARS` |
| pi-subagent/card/details.ts | The `SubagentDetails` payload the card and the report both read, and the formatted numbers a card prints from it. | ~232 | `interface SubagentDetails extends SubagentCardFields` (+`reportSource`, `reportReason`, `reminders`, `turnLogFile`, `generated`, `stream`, `usage`, `contextUsage`); `cardFields(host, run): SubagentCardFields`; `pendantHeader(host): {pendant}`; `previewOf(report, maxChars?): string`; `formatTokens(usage): string`; `formatRate(generated, stream): string`; `MIN_RATE_MS`/`MIN_RATE_TOKENS` |
| pi-subagent/card/progress.ts | Live progress → card fields while the child runs. | ~76 | `formatProgress(progress: RunProgress, toolCount): string`; `progressDetails(progress, host: ProgressContext): SubagentDetails` |
| pi-subagent/card/ui-status.ts | Map the run exit onto the card's status word. | ~35 | `uiStatus(exit: Exit): SubagentUiStatus` |
| pi-subagent/labels.ts | Small display formatters shared by card and config view. | ~85 | `formatCeiling(report?: CeilingReport): string`; `formatDuration(ms): string`; `roleDisplayName(role?): string`; `taskLabel(task?): string` |
| pi-subagent/transcript/paths.ts | Where a child's session file and spilled report live. | ~20 | `childSessionDir(parentSessionDir): string`; `reportFileFor(transcriptFile): string` |
| pi-subagent/report-prompt.ts | The human's own reporting rules for a child (`subagent.reportPromptTemplate`): the config's lines turned into the child's one context file, named by the file they came from, with no length refused and no side file to keep fresh. | ~44 | `buildReportPrompt(lines: string[] \| undefined, origin?: string): ReportPrompt \| undefined`; `interface ReportPrompt {path, content}`; `REPORT_PROMPT_KEY` |
| pi-subagent/transcript/report-spill.ts | Write the run's report out of the context and leave a path behind: the child's words whole and unredacted whatever the parent read, under a header that says who wrote it, whether the text is an answer, and how many bytes follow it. A `.tmp` rename, so a reader never sees half; a failed write returns its reason. | ~114 | `writeReport(transcriptFile: string \| undefined, report, provenance?: ReportProvenance): ReportSpill`; `interface ReportSpill {file?, error?}`; `interface ReportProvenance` |
| pi-subagent/transcript/retention.ts | Keep the last N child transcripts (and, beside a run, the last N debug logs); a report outlives its transcript by N of its own, because a hand-off cites its path. | ~62 | `pruneTranscripts(dir, keep): Promise<number>` |
| pi-subagent/transcript/turn-log.ts | One JSONL per child run in `<tmp>/pi-subagent`: thinking, nested calls, steers, ceiling decisions, the final report turn (`subagent.debugLog`), private to the user. | ~125 | `openTurnLog(input): TurnLog` (`line(kind, detail)`, `close(): Promise<void>`); `debugLogDir(override?): string`; `debugLogFileName(startedAt, role, id): string`; `logSlice(text, maxChars?): string`; `logRedact(text): string`; `LOG_RESULT_CHARS` |
| pi-subagent/run-guard.ts | GlobalThis-registered run Map: how many children may run (`claimGuard(guard, max)`), which of them can write (`hasWritableRun`), and the roster `/subagentc status` lists (`runningGuards`). | ~95 | `claimGuard(guard: RunGuard, max?: number): void` (throws past the cap — the old one-at-a-time sentence at 1 — or on a second writable); `runningGuards(): RunGuard[]`; `currentGuard(): RunGuard \| undefined` (the oldest); `hasWritableRun(exceptCallId?): RunGuard \| undefined`; `releaseGuard(callId: string): void` |
| pi-subagent/context-pool.ts | The parallel admission: siblings of one message claim synchronously before their first `await`, and a `setImmediate` flush settles the wave — `maxConcurrent`, the one-writable rule, and an equal split of the unreserved `subagent.poolTokens` (each child also capped by its model's `contextWindow`; below `minChildContextTokens` a call is refused, never queued). Reservations live on `globalThis` like the guard's. | ~185 | `admitChild(req: AdmitRequest, limits: PoolLimits): Promise<number \| undefined>` (the share in tokens; `undefined` = keep the native window); `releaseShare(callId): void`; `reservedTokens(): number`; `resetPool()` (tests) |
| pi-subagent/stop-api.ts | The per-run stop another extension can call: same `globalThis`/`Symbol.for` channel as the guard, addressed by the parent's `subagent` tool call id. | ~250 | `SUBAGENT_STOP_KEY`; `publishStopApi(): SubagentStopApi`; `registerRun(run: LiveRun): LiveRunHandle` (`takeStop()`, `release()`); `api.stop({callId, reason, answered}): Promise<SubagentStopResult>`; `stopNote(reason)` | 
| pi-subagent/stop-dialog.ts | The "may I end this child?" question a stop asks when no human has answered yet. | ~100 | `stopDialogTitle(q: StopQuestion): string`; `stopLabels()`; `createStopAsker({hasUI, ui, signal, timeoutMs})`; `STOP_KEEP_LABEL`/`STOP_STOP_LABEL` |
| pi-subagent/run-exit.ts | The terminal reason of a run, in severity order. | ~21 | `type Exit = "done"\|"aborted"\|"timeout"\|"maxTurns"\|"callLimit"\|"overflow"\|"error"`; `pickEarlier(a, b): Exit` |
| pi-subagent/report-budget.ts | Byte-exact truncation of the report handed to the parent. | ~35 | `reportHead(report, maxBytes): {head, truncated, totalBytes}`; `sliceBytes(text, maxBytes): string` |
| pi-subagent/prompt.ts | Assemble the child's system prompt (role text + cwd). | ~20 | `buildChildSystemPrompt(role: Role, cwd): string` |
| pi-subagent/config-contract/ (7 files) | pi-subagent's own mirror of the config readers it needs (`readRoles`, `readRoleSampling`, `readModelValue`, `readToolPrompt`, `readExtendOptions`, `isRoleId`) so it never imports gate logic. | ~365 | `readRoles(raw, file, errors): RoleConfigMap \| undefined`; `readToolPrompt(raw, where, errors): SubagentToolPrompt \| undefined`; `readExtendOptions(raw, file, errors): ExtendOption[] \| undefined`; `readDisableExtendTurns(raw, file, errors): number[] \| undefined`; `readRoleSampling(value, id, file, errors)`; `readModelValue(value): {model?, error?}`; `MAX_EXTEND_OPTIONS`; `EXTEND_TURNS_CEILING`; `TOOL_PROMPT_TOKENS` |
| pi-subagent/__tests__/ (19 files) | Vitest suites; `config-parity.test.ts` asserts the two mirrored parsers still agree, `call-text.test.ts` that the child's call-markup dialects stay a subset of the gate's guard, and `streaming.test.ts` that the live counters stay cumulative, bounded, and retired when a response ends. | ~2.6k | n/a |

### root / verification

| File / Module | Role | LOC | Key Exports |
|---|---|---|---|
| package.json | Workspace root: `pi.extensions`, peer deps on the pi runtime, vitest/tsc scripts; ships the root `config.json`. | 33 | n/a |
| config.json | The shipped default document (both `gate` and `subagent` sections), spelling out every configurable key including `requireFinalReport`, `continueCutReport`, `debugLog`/`debugLogDir`, `gate.loop` and the parallel block (`parallel`/`maxConcurrent`/`poolTokens`/`minChildContextTokens`), seeded to `<agentDir>/extensions/pi-disciple/config.json` on a clean install by `pi-gate/index.ts`. | ~247 | n/a |
| tsconfig.json | strict, `noEmit`, `verbatimModuleSyntax`, `erasableSyntaxOnly` — type-only cross-extension imports are provably erased. | 20 | n/a |
| verification/rpc-gate-dialog.mjs | Drive `pi --mode rpc` with pi-gate loaded; assert the real dialog and its answers. | ~98 | script |
| verification/rpc-subagent-gate.mjs | Assert a child's tool call raises the gate dialog **in the parent**. | ~60 | script |
| verification/rpc-ceiling-dialog.mjs | Assert the ceiling dialog appears and grants extend the run. | ~115 | script |
| verification/guard-turn-end.mjs | Live check that `gate.guard` keeps a run alive after a text-form tool call. | ~141 | script |
| verification/rpc-loop-guard.mjs | Live check that `gate.loop` answers a repeated read-only call from the context instead of running it. | ~75 | script |
| verification/role-sampling-wire.mjs | Live check that a role's `sampling` reaches the child's HTTP request body. | ~213 | script |
| verification/tui-card.mjs, probe-subagent-render.mjs | What pi's terminal component actually draws for a subagent call. | ~74 / ~131 | script |

## Cross-References

| File | Called by / calls | Why it's central |
|---|---|---|
| pi-gate/policy-resolution/policy-loading.ts | ← `handle.ts`, `index.ts`, `fact-evaluation.ts` and 5 test files; → `config-contract/*`, `grants.ts` | Every decision reads the `Policy` this builds; the mtime cache and the layer order live here |
| pi-gate/policy-resolution/fact-evaluation.ts | ← `handle.ts`, `policy.test.ts`, `stages.test.ts`; → `inspect.ts`, `surface-matching.ts`, `grant-offers.ts`, `protected-locations.ts`, `rule-shape.ts` | The single place where rules, stages and actions meet |
| pi-gate/inspect.ts | ← `fact-evaluation.ts`, `grant-offers.ts`, `override-mode.ts`; → `network.ts`, `shell-segmentation.ts`, `path-spellings.ts`, `render/text.ts` | Converts arbitrary tool inputs into the typed `Facts` the whole gate consumes |
| pi-gate/handle.ts | ← `index.ts`; → `grants.ts`, `log.ts`, `prompt.ts`, `override-mode.ts`, `policy-loading.ts`, `render/text.ts` | The one orchestrator: policy, dialog, grant write and log all in one function |
| pi-subagent/child.ts | ← `index.ts` (via `run.ts`); → `budget/ceiling-clock.ts`, `child-messages.ts`, `prompt.ts`, `run-exit.ts`, `transcript/paths.ts` | Composes the child session: model, shims, ceiling, transcript |
| pi-subagent/config-view.ts | ← `index.ts`, `config-view.test.ts`; → `model-override.ts`, `roles.ts`, `sampling.ts`, `transcript/paths.ts` | Reads every subsystem's effective state; highest reference count in the repo |

## Data Flow

```
pi event                pi-gate handler                            result
  tool_call        ──>  loop guard: key = (tool, canonical args) · effect = read | write
                            read re-asked with something else between, < `maxRepeats` runs · clone asked back-to-back, > 1 run ──>  block(reason) — the terse note IS the result the model reads
                            (before the dialog: a call the context can answer must never cost a human a question)
  tool_call        ──>  handleToolCall ── extract ── evaluate ──>  {allow | deny(blockReason) | ask}
                            ask ── ctx.ui.select ── choice ──>    grants.ts (session | appendPersisted, locked)
                            done ──>  reviewLog(JSONL, redacted)
  tool_result      ──>  attachNote ──>  notes pending for the next call
  turn_end         ──>  guardTurnEnd ── detect ──> GuardHit ──>   notify message | injected reminder (keeps run alive)

pi-subagent                direction
  model ── tool "subagent(role, task)" ──> runChild ── child AgentSession (0 extensions)
     child tool call ── shim.execute ──> parent executeTool ──> parent tool_call event  (gate sees it, same dialog)
     child stream (a delta) ──> streaming.ts tracker ──> RunProgress{stream,usage,contextUsage} ──> progressDetails ──> the parent's
            `tool_execution_update`: an event-driven snapshot, plus a live sample no faster than
            LIVE_PROGRESS_TICK_MS (and the 2 s keep-alive heartbeat) — the only route any card has to a child
     child call written as text ──> call-text.ts ──> steer reminder (≤ 2), logged to <tmp>/pi-subagent/*.jsonl
     ceiling-clock ── ctx.ui.select (parent UI) ── grant/extend ──> clock reset
     session budget set ──> budget/session-budget.ts ──> a later run that spends its budget is granted that rung, once, on its own base (no dialog);
            its own ceiling then asks, with the same rung at the front of the ladder marked "remembered, this run only"
     no report (cut off, or markup) ──> final-report.ts ──> one tool-less turn ──> reportSource: rescued
     report the provider stopped mid-thought (honest `stop`, a span or a block left open) ──> report-tail.ts reads the last line
            ──> the same one turn, whose text is APPENDED (a continuation replaces nothing) ──> reportSource: rescued
            ──> seam judged again on the joined document, because what is left to chase is a structure: an open span
                or block is finished only when its closer arrived (the bets - a comma, a colon, a heading whose
                siblings have bodies - belong to the inference engine's `text-end-guard`, a veto that costs one token
                in the same stream where this costs a whole turn, and one the operator may have switched off)
            ──> still ending mid-thought, or `subagent.continueCutReport` off ──> reportSource: cut + the seam quoted
                   in the parent's header, in the card, and in the report file's own `cut:` line, so the next reader
                   continues it instead of building on half an answer (`delegation.ts` teaches that move)
     child report ──> report-spill file (harness header + the child's words WHOLE, whatever maxResultBytes cut the
            parent down to; `bytes:` in the header says how much, and a failed write is said to the parent) ──> composeResult (byte budget + source banner + `report:` path) ──> parent tool_result
            └─ a later child is handed that path instead of a re-typed report, and verifies it before building on it
```

## Key Architectural Patterns

1. **Facade modules**: `schema.ts`, `match.ts`, `policy.ts`, `guard.ts` contain no logic, only `export *` of their sub-package. Tests and `pi-subagent` keep importing the old paths; nothing in a sub-package imports its facade, so there is no cycle.
2. **Type-only cross-extension coupling**: `pi-subagent` imports `../pi-gate/schema.ts` with `import type` only. `verbatimModuleSyntax` + `erasableSyntaxOnly` make the erasure verifiable, so deleting `pi-gate` leaves `subagent` running with defaults.
3. **Mirrored, not shared, parsers**: `pi-subagent/config-contract/*` is a deliberate copy of the gate's readers, kept honest by `pi-subagent/__tests__/config-parity.test.ts` — ownership boundary over DRY.
4. **Facts → stages → one action**: `extract()` produces surface-tagged facts; `buildStages` groups them into `command` / `location` / `network` questions; `decideCall` takes the most restrictive stage. Rules are ordered so "last match wins" always resolves towards the human.
5. **Shim forwarding instead of IPC**: child tools are `ToolDefinition` wrappers whose `execute()` calls the parent's `ExtensionToolContext.executeTool()`, so nested calls are gated by the parent's policy with no second config or permission channel.
6. **Injectable I/O seams**: `prompt.ts::AskIO`, `ceiling.ts::CeilingIO`, `turn-end-pipeline.ts::GuardTurnDeps`, `child.ts`'s `ResourceLoader` and `handle.ts::GateDeps` are all defaulted parameter objects, so no test needs a TTY or a live session.
7. **Ordered-unique collection**: `pushUnique` arrays everywhere instead of `Set`, because the order facts were spelled in is what the dialog and the grant offer show.
8. **mtime-keyed caches + file lock**: `policy-loading` caches the parsed policy by file mtime; `grants.ts` serialises grant-file writes through `withFileLock` so concurrent sessions cannot lose an append.
9. **A result contract, not a hopeful prompt**: a child's report is *classified* (`final-report.ts::classifyReport`) from the message that carries it — completed? carrying a real tool call? written as call markup? — and anything that is not a report either gets one more tool-less turn to produce one, or is labelled `salvaged` in front of the text so no reader takes narration for an answer. `exit` alone never decides it: a run can end "done" on a sentence about work it never did. The same rule holds where the parent cannot be seen: the spilled file carries the label in its own header (`transcript/report-spill.ts::reportHeader`), because the reader may be a second child, and honesty prose in a prompt is a plea where a header is a fact.
10. **Contract is ours, content is theirs**: the shape of a report — where it lands, what its header claims, that a claim carries a locator, that the *file* is never cut while the parent's copy is — is the harness's, and fixed; what a good report *says* is the project's, and arrives through `subagent.reportPromptTemplate` (`report-prompt.ts`) as the child's one context file, or through `roles.<name>.prompt` for one role, or the `task` for one run. A child discovers no skills and loads no extensions; it is handed exactly one named text, which is why the isolation is still assertable in a test.
11. **The wave, not the guess**: parallel admission must size *this message's* children, and a call cannot see the siblings that arrive after its first `await`. pi dispatches every sibling of an assistant message by calling its `execute()` in one synchronous loop, so `context-pool.ts` claims synchronously before the first `await` and settles the whole wave from one `setImmediate` flush — a macrotask cannot start before that dispatch loop yields, which makes "split equally" exact rather than racy. Refused, never queued: a call past `maxConcurrent`, a second writable role, or a share under `minChildContextTokens` gets an error naming the roster and the knob, because a model waits patiently only for what it can see.

## Read Triggers

| If you need to... | Open these files |
|---|---|
| Add a new tool surface the gate must judge (e.g. a new MCP tool) | pi-gate/inspect.ts (extractors, `looksLikePath`), pi-gate/policy-resolution/call-decision.ts (`Stage`, surface taxonomy), pi-gate/policy-resolution/surface-matching.ts |
| Change what counts as the same call, what counts as a read, or how often one may run | pi-gate/loop-guard/call-identity.ts (the key), pi-gate/loop-guard/call-effect.ts (the read/write lists), pi-gate/loop-guard/repeat-tracker.ts (the ledger), `gate.loop` in config.json + pi-gate/config-contract/loop-section.ts, wiring in pi-gate/index.ts (`tool_call`) |
| Change how a rule pattern is matched (glob/regex/path) | pi-gate/pattern/glob.ts, pi-gate/pattern/regex-dialect.ts, pi-gate/pattern/path-spellings.ts, pi-gate/policy-resolution/surface-matching.ts |
| Add a config key, or change precedence / defaults | pi-gate/policy-resolution/policy-loading.ts (`buildPolicy`, `orderRules`, `fallbackRulesFor`), config-contract/gate-section.ts, pi-gate/config-contract/tolerant-parse.ts, mirror pi-subagent/config-contract/* |
| Change the permission dialog (options, wording, timeouts) | pi-gate/prompt.ts (`optionLabels`, `ask`, `blockReason`), pi-gate/handle.ts (`handleToolCall`), pi-gate/render/text.ts |
| Add a new output-guard detector | pi-gate/output-guard/guard-rule.ts (interface), pi-gate/output-guard/detectors/*.ts as a template, pi-gate/output-guard/rule-registry.ts, pi-gate/config-contract/guard-section.ts (rule id list) |
| Change what the child is told about its own report | pi-subagent/prompt.ts (the two rules the child gets), pi-subagent/call-text.ts (what a written-out call looks like), pi-subagent/final-report.ts (what happens anyway), pi-subagent/report-tail.ts (what counts as "the provider stopped early", and what is deliberately left alone) |
| Change how a report reaches the *next* child, or what the human may tell a child about reporting | pi-subagent/run.ts (`report:` path, always-spill, the `NOT WRITTEN` line), pi-subagent/transcript/report-spill.ts (its header, its `.tmp` rename, its byte count), pi-subagent/transcript/retention.ts (how long the path resolves), `subagent.reportPromptTemplate` + pi-subagent/report-prompt.ts (the human's own rules), pi-subagent/delegation.ts (the hand-off line) · **reading a report is an `external_directory` question outside the cwd: `==reportFile.read` in config.json is the grant a human writes, which nothing in code hardcodes** |
| Change the subagent's debug log, its dir or its retention | pi-subagent/transcript/turn-log.ts, `subagent.debugLog`/`.debugLogDir` in config.json, `pi-subagent/config-file.ts` |
| Add or change a subagent role / its ceiling / sampling | pi-subagent/roles.ts, pi-gate/config-contract/role-vocabulary.ts, pi-subagent/sampling.ts, pi-subagent/child-request.ts |
| Reword what the model is told about the subagent tool | `subagent.tool` in config.json (placeholders in `==tool.tokens`), pi-subagent/tool-declaration.ts, pi-subagent/index.ts (`prepareLoadout`, `applyToolPromptDeclaration`) |
| Change what the child is allowed to call | pi-subagent/shims.ts (`FORBIDDEN_CHILD_TOOLS`, `isAllowedForRole`), pi-subagent/roles.ts (`sanitiseTools`) |
| Change budget/timeout behaviour or the extend dialog | pi-subagent/budget/ceiling-clock.ts, pi-subagent/ceiling.ts, pi-subagent/budget/ceiling-vocabulary.ts |
| Change when a child is cut off (turns, minutes, **calls**) | `subagent.maxTurns` / `.timeoutMinutes` / `.maxCalls` in config.json; the turn and minute budgets in pi-subagent/roles.ts + pi-subagent/budget/ceiling-clock.ts, the call budget in pi-subagent/child.ts (`input.maxCalls`, compared at `tool_execution_start`); `PI_NESTED_CALL_RECORD_LIMIT` and `MAX_CALLS_CEILING` in pi-gate/config-contract/subagent-section.ts. Turns and calls are separate budgets: one response is one turn however many calls it issues |
| Change how many children run at once, the writable rule, or the context pool | pi-subagent/context-pool.ts (wave admission, the split, the refusals), pi-subagent/run-guard.ts (the run Map, the cap, `hasWritableRun`), `subagent.parallel`/`.maxConcurrent`/`.poolTokens`/`.minChildContextTokens` in config.json + `MAX_CONCURRENT_CEILING` in the gate's parser and its mirror; the `executionMode` flip and the pool-capped model clone in pi-subagent/index.ts (`before_agent_start`, `withContextCap`); the model-facing rule in delegation.ts + tool-declaration.ts (`{{concurrency}}`) |
| Change the "answer this once for the session" budget (its store, its menu, where it is shown or forgotten, its once-per-run bound) | pi-subagent/budget/session-budget.ts, pi-subagent/ceiling.ts (`standingRung`, `ceilingLabels(..., "session")`, `ceilingPickFor`), pi-subagent/budget/ceiling-clock.ts (`offerSettled` vs. `autoApplied`), pi-subagent/index.ts (`/subagentc budget`), pi-subagent/config-view.ts (`session budget:` line) |
| Change what the "more rope?" dialog offers (`subagent.extendOptions` / `.disableExtendTurns`, their ceilings `MAX_EXTEND_OPTIONS` / `EXTEND_TURNS_CEILING`) | pi-subagent/ceiling.ts (`EXTENSION_STEPS`, `resolveExtensionSteps`, `offeredSteps`), pi-gate/config-contract/subagent-section.ts, mirror pi-subagent/config-contract/extend-options.ts, `==extendOptions` in config.json |
| Change the TUI card, the report text, or what `/subagentc` prints | pi-subagent/render.ts, pi-subagent/card/details.ts, pi-subagent/card/progress.ts, pi-subagent/run.ts (`composeResult`), pi-subagent/report-budget.ts, pi-subagent/config-view.ts |
| Change what a running child may say about itself (speed, live thinking or call text, the running bill, how full its window is) | pi-subagent/streaming.ts (the counters and the tail), pi-subagent/context-usage.ts (the window reading), pi-subagent/child.ts (`emit`, `tickLive`, `LIVE_PROGRESS_TICK_MS`), pi-subagent/card/details.ts (`formatRate`, `stream`, `usage`, `contextUsage`), pi-subagent/render.ts (`formatStreamLine`, `formatRunStats`); the reader's half of the same contract is `vsix-amulet2`'s `webview/src/components/exec-view/subagent-calls/`, which links `childSessionFile`, `turnLogFile` and `reportFile` by tool call id (`openSubagentArtifact`) and prints `contextUsage` as the footer's window figure — rename any of them and that footer loses one |
| Change where a test's temp folder lives, or who deletes it | `test/temp-sandbox.ts`, `test/sandbox-folders.ts`, `test/sandbox-teardown.ts`, `vitest.config.ts` (the `globalSetup`) |
| Change what `/gatec` prints or logs | pi-gate/index.ts (`registerCommand`), pi-gate/log.ts, pi-gate/prompt.ts |

## Dependencies

### Runtime host (peerDependencies, `*` — provided by the pi install, never bundled)
| Package / Module | Role |
|---|---|
| @earendil-works/pi-coding-agent | `ExtensionAPI`, `ExtensionContext`, `AgentSession`, `ToolDefinition`, event types |
| @earendil-works/pi-ai | `Model<Api>`, `ModelRegistry`, `ThinkingLevel`, `Usage` |
| @earendil-works/pi-tui | `Text`, `Theme` for the call/result renderers |
| typebox | TypeBox schema for the `subagent` tool parameters |
| Node builtins (`node:fs`, `node:path`, `node:os`, `node:readline`) | config read, grant file locking, transcripts, logging |

### Dev toolchain
| Package / Module | Role | Version |
|---|---|---|
| typescript | `tsc --noEmit` typecheck (no emit step; pi loads `.ts` directly) | ^5.9.3 |
| vitest | unit + wiring suites under `__tests__/` | ^3.2.4 |

## Build & Run

| Command | Purpose |
|---|---|
| `npm test` | Full vitest suite (`vitest run`) |
| `PI_TEST_TMP=/some/disk/path npm test` | Put the suites' sandboxes on disk instead of the `/tmp` ramdisk (also honoured by `verification/*.mjs` and by Amulet) |
| `npx vitest run pi-gate/__tests__/stages.test.ts` | One suite while iterating |
| `npm run typecheck` | `tsc --noEmit` over `pi-gate/**`, `pi-subagent/**` |
| `node verification/rpc-gate-dialog.mjs` | Live `pi --mode rpc` probe of the real dialog |
| `node verification/rpc-loop-guard.mjs` | Live probe: three identical read-only calls, the third answered from the context |
| `pi` with this repo on the extension path | Load both extensions (`pi.extensions` in package.json) |
