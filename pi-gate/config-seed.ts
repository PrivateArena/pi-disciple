/**
 * The generated seed document: the best-practice `config.json` a clean install gets, built FROM code constants.
 *
 * This module replaced the hand-maintained repo-root `config.json`: the shipped file used to be the single copy
 * of the `==` doc prose and of every shipped default restated, and four drift tests existed only to catch it
 * lying about the code. Generating the text from `DEFAULT_GATE_CONFIG`, `DEFAULT_GUARD_CONFIG`,
 * `DEFAULT_LOOP_CONFIG` and `DEFAULT_SUPERVISOR_CONFIG` makes the data drift structurally impossible, and the
 * doc prose interpolates the numbers it names, so the sentences cannot age either. What is written here is what
 * the code does; editing this file is how the prose changes.
 *
 * The `subagent` half lives in `pi-subagent/config-seed.ts` (gate must not import subagent logic), and registers
 * itself through the provider slot below: `piSubagent()` calls `registerSubagentSeedProvider()` at load, and a
 * normal install loads both extensions from `package.json` before any `session_start`, so the seed a clean
 * install gets is the full `{ gate, subagent }` document. If the provider is somehow absent, the seed is the
 * valid gate-only document — smaller, never wrong.
 *
 * The seed is privilege-free by construction and by test: `permission`/guard/loop/supervisor are the code
 * defaults, `grants` are empty, and there is no live `deny` key. Nothing here widens a permission.
 */

import { DEFAULT_GATE_CONFIG, parseGateConfig } from "./config-contract/gate-section.ts";
import { DEFAULT_GUARD_CONFIG } from "./config-contract/guard-section.ts";
import { DEFAULT_LOOP_CONFIG } from "./config-contract/loop-section.ts";
import { DEFAULT_SUPERVISOR_CONFIG } from "./config-contract/supervisor-section.ts";
import { parseSubagentConfig } from "./config-contract/subagent-section.ts";

/**
 * The `gate` section of the seed: every live value straight from the `DEFAULT_*` constants, every `==` doc key
 * the text the old repo file carried, with the numbers the prose names interpolated from those constants.
 * No live `deny` key: the list stays config-only and human-authored (see `==deny*`).
 */
export function gateSeedSection(): Record<string, unknown> {
	return {
		enabled: DEFAULT_GATE_CONFIG.enabled,
		reviewLog: DEFAULT_GATE_CONFIG.reviewLog,
		promptTimeoutMs: DEFAULT_GATE_CONFIG.promptTimeoutMs,
		permission: JSON.parse(JSON.stringify(DEFAULT_GATE_CONFIG.permission)) as Record<string, unknown>,
		grants: {
			global: [],
			project: [],
			"==entry": { surface: "bash", pattern: "git status *", action: "allow" },
			"==entry.fields": "surface = a tool name (bash, edit, read, subagent, an MCP tool name), or \"path\" | \"external_directory\" | \"*\" · pattern = one glob in that surface (\"cd *\", \"/mnt/usb/data/*\", \"*.env\") · action = \"allow\" | \"ask\" | \"deny\", or the object form \"action\": … , \"message\": \"…\" whose message the model reads (see ==permission.advice), and the winning rule is the one that names most of the call, then the one written later (see ==precedence)",
			"==entry.project": "grants.project is read only from a trusted <cwd>/.pi/extensions/pi-disciple/config.json; session grants are memory-only and are never a key in this file",
		},
		guard: {
			...DEFAULT_GUARD_CONFIG,
			"==what": "the output guard: a model on an XML or JSON call dialect sometimes writes the call *markup* into its message text instead of making the call, and Pi sees text — nothing runs, and the run ends as if the agent had answered. The guard reads the tail of the assistant message at `turn_end`, on the one turn where the model spoke and no tool ran, and tells it so. It never touches a call the harness did parse: those already come back to the model as a tool result",
			"==action": "\"remind\" (default) appends a short note the model reads and asks Pi for another turn, so the call it meant gets made. \"notify\" tells the human and writes the log, and lets the run end. \"off\" never looks",
			"==budget": `maxReminders is per session and a real tool call refills it: a model that cannot stop emitting broken calls is nudged ${DEFAULT_GUARD_CONFIG.maxReminders} times and then left alone, because a guard that loops is worse than the silent stop it replaced`,
			"==rules": "extra detectors you write: { id, pattern, label?, advice? }. pattern is matched against the scanned message tail exactly like every other gate pattern — a glob, or a regex written as \"re:…\" — and a hit is reported under your id, with your label and advice in the reminder. Like `gate.deny`, these are concatenated across the global and project files, never ordered by scope",
			"==disableRules": "built-in rule ids to switch off: call-tag (an XML call envelope in the text) · call-fragment (markup cut off mid-tag) · tool-name-tag (a tag named after one of this session's tools, like <bash> or <read path=…>) · json-call (a call-shaped JSON object as the message tail) · json-call-truncated (the same, cut off) · special-token (a raw <tool_call>/[tool_call] token) · chat-template-token (a <|im_start|> leaked as text) · call-in-thinking (a message with no text whose reasoning stops on the markup). /gatec guard lists them, says which are live and what fired",
			"==allowPatterns": "the veto, and the answer to a false positive: if any pattern matches the message text, the guard stays out of that turn entirely. Useful when the task really is about tool-call syntax",
			"==matchToolNames": "recognise <bash>…</bash> and <edit path=…> as leaked calls. Turn it off if your prompts put tool names in angle brackets",
			"==checkEmptyThinking": "when a message carries no text at all, look at the end of its thinking: the same markup one line from the end is the same accident, and it is the other way a turn dies silently",
			"==limit": "a false positive costs the exact thing the guard saves (a turn the model did not mean to spend), so it reads only the tail — scanTailChars, capped at 4096 by the gate's regex probe budget — never fenced or inline code, and only ever a broken or payload-bearing shape: one balanced <tool_call> named inside a sentence is prose. The guard is also part of the gate, so --no-gate and /gatec off stop it too; /gatec guard off stops only the guard, and /gatec guard remind will switch a disabled one back on for that session",
			"==example": "\"rules\": [{ \"id\": \"qwen-token\", \"pattern\": \"re:<\\\\|tool_call\\\\|>\", \"advice\": \"Make the call; do not describe it.\" }] · \"disableRules\": [\"tool-name-tag\"] · \"allowPatterns\": [\"re:pi-gate\"]",
			"==log": "hits are appended to <agentDir>/extensions/pi-disciple/logs/guard.jsonl — the file where a false positive is audited, whatever `action` is set to",
		},
		supervisor: {
			...DEFAULT_SUPERVISOR_CONFIG,
			"==what": "the sudden-stop supervisor: when an assistant turn ends before its work is finished, append a configurable continuation message and ask Pi for another turn. It runs at turn_end only when the turn completed, no tool result ran, the stop reason is allowed, and no other boundary continuation is already pending",
			"==action": "remind (default) appends the continuation; continue is an alias for remind; notify reports the hit to the human without continuing; off never looks. A session override through /gatec supervisor wins over the config",
			"==checkThinkingOnly": "when the message has a non-empty thinking block but no visible text and no tool call, treat the stop as unfinished. Set false or disableRules [thinking-only] to turn off this detector",
			"==checkShortText": "when visible text is at or below shortText.maxChars and shortText.maxWords, and it matches the narration patterns, treat the stop as unfinished. Narration names the model's own pending work (\"I'll inspect\", \"Reading the config\", \"Now I need\"); a bare sentence-opening Next/Now/First/Then is not narration, because prose for the human opens that way too. A final-answer veto prevents a brief summary from being chased, and a message ending in \"?\" or carrying \"let me know\" is read as a turn that ended on purpose. Set requireThinking true to require a thinking block, or requireNarration false to allow any short text",
			"==shortText": "maxChars and maxWords are independent limits; zero disables that limit. If both are zero the short-text detector cannot fire. minThinkingChars ignores short-text hits when a thinking block is shorter than that many characters; zero disables the check. finalPatterns and narrationPatterns are optional: unset uses the built-in lists, and an explicit empty finalPatterns list disables the final-answer veto",
			"==budget": `maxContinuations (default ${DEFAULT_SUPERVISOR_CONFIG.maxContinuations}) is per session and a real tool call refills it. The budget stops a false-positive detector from keeping the run alive forever; raise it or run /gatec supervisor reset when appropriate`,
			"==rules": "extra pattern detectors: { id, pattern, label?, advice? }. Patterns use the same glob or re: dialect as gate.guard. Built-in detectors are selected by checkThinkingOnly and checkShortText, or switched off by id in disableRules. Lists concatenate across global and project files",
			"==allowPatterns": "a match here vetoes every supervisor detector for that message. Use this when a short narrative answer is intentional for the current task",
			"==stopReasons": "provider stop reasons eligible for supervision. The default is stop and length; an empty list disables all supervisor detections",
			"==session": "run /gatec supervisor for status, off, notify, remind, continue, disable <rule-id>, enable <rule-id>, reset, or default. These controls are session-only; durable tuning belongs in this block",
			"==log": "hits are appended to <agentDir>/extensions/pi-disciple/logs/supervisor.jsonl, including the detector ids, evidence, action, and continuation count",
		},
		loop: {
			...DEFAULT_LOOP_CONFIG,
			"==what": "the loop guard: a model that re-asks a question the context already answers pays a full context read for a copy of that answer, and a model that cannot stop re-asking costs the run. One child run issued the same 157-byte `cd … && grep -rn \"per.folder…\" crates/ | head -10` on 13 turns, eight copies per turn: 104 executions, 102 of them byte-identical results, ~1.5k context tokens a turn, ended only by the harness's nested-call ceiling. The guard answers the copy instead of running it",
			"==how": "a `tool_call` handler, so it sees the session's own calls AND every nested call a subagent makes through the parent's pipeline (a child session loads no extensions -- this is the only seam both travel through). It judges only calls it can PROVE read-only, and only while nothing that could change the answer has run since: a re-ask of one identical read runs `maxRepeats` times, a clone asked back-to-back runs once, and the next is blocked with a note in its place -- the channel a blocked call already has, which the model reads exactly where it expected its result. No message is injected, nothing runs twice, and the dialog never opens for a call the context can already answer. Every note carries the asking count: a note that reads identically every time is one more piece of repeated text in front of a model that is already repeating itself, which is what turns 59-66 of the audit were.",
			"==maxRepeats": `how many times one identical read-only call is really executed while nothing changes: a model that re-asks after going and reading something else gets its second answer, and a model that has asked ${DEFAULT_LOOP_CONFIG.maxRepeats} times is told to go and read it. 1 means "ask once, the context keeps it"; 0 is refused, because the first call has never been answered. One exception is arithmetic rather than judgement: a clone asked with nothing at all in between -- the shape of eight copies of one command in a single assistant message -- gets ONE run, because between two back-to-back asking of the same question nothing executed, so the second cannot return anything the first did not. The audit that set these numbers issued 6-8 clones per turn for 13 turns, and zero back-to-back identical calls in its 53 clean turns.`,
			"==windowCalls": `how many calls back (default ${DEFAULT_LOOP_CONFIG.windowCalls}) an identical read is still the same question. Past it the model has looked at other things, and asking again is a reasonable thing to do`,
			"==note": "what a blocked call is told in place of its result. \"terse\" (default) is one line: how many times this question has been asked and answered, and the two moves that genuinely produce a different answer. \"full\" explains the mechanism as well. The note is spent from the budget the guard exists to save -- it replaces a result, so a note longer than the answer it suppresses costs context instead of saving it, which is what terse is sized against (137 bytes against the 296-byte grep result that started this guard). The count is in both styles on purpose: a note that reads identically every time hands a repeating model identical text to repeat on, which is the failure being treated.",
			"==read": "what counts as read-only: pi's read/grep/find/ls tools, `cd` (pi spawns every bash call in a fresh shell at the session's cwd, so a cd cannot change what the next call sees -- which is why the model types `cd … &&`), a closed list of boring shell commands (grep, cat, head, tail, ls, find, wc, sort, diff, stat, jq, ps, git status|log|diff|show|blame|config --get, npm ls, cargo metadata, docker ps …) and `tool --version` / `--help`. Everything else is a write: an output redirect (an input redirect is a read -- `wc -l < f` makes nothing), a `$(…)` substitution, a `tail -f`, a `sleep` (its whole job is letting time pass, so its answer -- and every answer behind it in the command -- is never the one in the context: the batch-shaped `tail -f`), a `find -delete`, a `sort --output=`, a `date -s`, a `find -fprint`, a wrapper head whose arguments are the real command (`env FOO=1 cargo build`, `xargs rm`, `watch`, `sudo`), an unknown command, any tool the guard has no rule for. A write runs freely every time -- and it retires every earlier answer, because the whole question the guard asks is whether the world changed.",
			"==readOnlyCommands": "your additions, e.g. [\"zcodegraph *\", \"zworkspace *\"]: globs matched against one normalised shell segment, so name the command with its arguments, or write the bare name (\"zcodegraph\" is read as \"zcodegraph *\"). A declared reader is still refused when it carries a redirect. Concatenated across the global and project files like `gate.deny` and `guard.rules`: a project may declare one more reader, and may not delete the global file's",
			"==mutatingCommands": "the veto the other way, same shape: a command here is always a write, so it is never answered from the context and it resets the ledger. Checked BEFORE readOnlyCommands, so \"sed *\" here wins over \"sed *\" there — which is how you say \"that flag looks like a reader and is not\": [\"sed *\", \"zcodegraph -w *\"]",
			"==excludeTools": "tool names the guard never judges. For a tool whose repeats are its own business: a poll, a watch, a server round-trip that legitimately asks the same question twice",
			"==false positive": "what it costs is one call the model wanted, and the note tells it the two ways to get a genuinely different answer: change the path, the pattern or the flags, or run the write that changes what the read would report. What it can never cost is information — nothing is answered from memory that the context is not holding, and a call the guard cannot classify is a call it leaves alone",
			"==off": "gate.loop.enabled: false is the durable switch; /gatec loop off is this session's, /gatec loop status shows what it has blocked and for whom, /gatec loop reset lets a question be asked again. Like the output guard it belongs to the gate, so --no-gate and /gatec off stop it too -- but gate.enabled: false does not, because \"no dialogs\" is not \"no harness\". Switching it off and back on is safe: while it is off it still watches every call and keeps its ledger true, it just does not block, so a write performed in between cannot leave it refusing a real question with \"nothing since could change the answer\". A `!` shell you run yourself retires every answer it was holding, because that is the one write the guard is never told about.",
		},
		"==deny": "the locked list: denies evaluated ABOVE the whole ladder. They block with allow-everything ON, when an `allow` rule matches, when a `gate.grants` entry names the command, and when no UI can answer. Never written by the dialog and never by a grant — only by a human editing this file, which is the whole point. This list was called `hardDeny`: the old key is still read, and the loader says so once, so a rename can never silently stop a guard",
		"==deny.what": "three things `permission` cannot do: (1) a rule here is checked before the ladder, so nothing is ordered past it; (2) the list is concatenated across the global and project files, so a repository the agent is standing in may add an entry and can never delete yours; (3) an entry with no surface names a THING, not a surface — it is probed against every fact, every path spelling and every host the call names, so one line covers the URL in a curl, the host fact, and the same address inside a code string",
		"==deny.entry": "a pattern string, or { surface?, pattern, message? } (`reason` is accepted as an alias) · surface defaults to \"*\" (every surface, including path, external_directory and network) · pattern is matched the way that surface matches, so a network pattern is a domain, a path pattern a path glob, a bash pattern a command glob or re: · there is no `action`, because there is only one here, and a rule with no knob to soften is a rule a click cannot soften · `message` is what the model reads when the call is blocked: its own sentence first, the rule named after it, in place of a generic \"blocked by policy\" it cannot act on",
		"==deny.precedence": "the ladder now refuses to let a loose rule release a `deny` written in another layer (see ==precedence), which covers most of what this list used to be the only answer for. What the list still owns: it is checked BEFORE the ladder, a project file can add to it and never delete a global entry, and one entry is probed against every surface, path spelling and host the call names. Write a guard you intend to keep here; write policy with exceptions in `permission",
		"==deny.limit": "it sits above the mode, not above the gate: --no-gate and gate.enabled=false stop everything, including this list, and a file the agent can rewrite while the mode is on can delete these entries. It is also fact-based — it denies the call that NAMES the address (see ==network.limit)",
		"==deny.example": "[\"169.254.169.254\", {\"pattern\": \"oss.aliyuncs.com\"}, {\"pattern\": \"100.100.100.200\", \"message\": \"cloud metadata endpoint\"}, {\"surface\": \"path\", \"pattern\": \"~/.ssh/*\", \"message\": \"Keys are not for reading: ask for the value you need.\"}]",
		"==permission.scan": "the shipped map denies the two scans an agent reaches for by accident: one rooted at the filesystem ROOT (a `path` rule on the root itself, which answers for every command that names it — `find /`, a `cd /` followed by `find .`, a `du -sh` over everything under it) and one rooted at HOME (a `path` rule on `~` for the `~/…` spelling, plus command rules for the trailing bare form: `find ~`, `grep PATTERN ~`, `rg PATTERN ~`, which name no path an ordinary rule could see). Each carries its own one-line message, because a deny the model cannot explain to itself is a deny it routes around. Two edges: a quoted separator is a DELIMITER, not a directory (the tokenizer tells the path extractor which words were quoted, so `tr '/' \n` never names the root), and a bare tilde in the MIDDLE of an argument list is a search string as often as a directory, so `grep 'a ~ b' f` stays free while `grep x ~ f` would need its own rule. And these live in `permission`: a config file that names its own `bash` or `path` map owns that surface, so re-state them there if you want them kept",
		"==network": "the egress surface: one fact per host a call can reach (URL arguments, hosts inside quoted code strings, user@host:/path, the address in curl --resolve, and a url/uri/endpoint/href parameter of any tool). Loopback is never a fact. A pattern is a domain, and a bare domain covers its subdomains, so \"aliyuncs.com\" also denies oss.aliyuncs.com but not evilaliyuncs.com; \"*.aliyuncs.com\", \"*aliyuncs*\" and \"re:.*aliyuncs.*\" work as globs/regexes too. \"*\": \"allow\" is the shipped default so nothing changes for an existing config; name the surface at all, even with a single allow entry, to opt in, or set \"*\": \"ask\" to be asked about every host",
		"==network.limit": "this matches the ADDRESS A CALL NAMES, not the traffic: it is a fact extracted from the command line, not a firewall. A DNS answer that points at a blocked host, an HTTP redirect to one, a proxy or index configured in ~/.npmrc / pip.conf / $HTTPS_PROXY, and any program that resolves a name itself are all outside it. Enforce egress at the boundary too if you need a guarantee",
		"==network.floor": "every host fact is floored as network_egress, and only the network surface itself can answer it: bash: \"curl *\": \"allow\" says nothing about which host, exactly as it says nothing about which directory. The one exception is the surface's own untouched default, so a config that never mentions egress is not prompted for it",
		"==permission": "every key is a surface, and every value is either \"allow\"|\"ask\"|\"deny\" (which means \"*\" for that surface) or a { pattern: action } map; surface names are free-form, so any tool can be configured",
		"==permission.surfaces": "a `path` or `external_directory` rule matches a LOCATION the call touches, one fact at a time; a `bash` rule matches the TEXT of a command, which includes every quoted string, comment and heredoc body inside it. So a rule about a directory belongs on `path`: one line there covers `find /`, `du -sh /*`, `cd / && find .`, `find ~`, `grep -rl pat ~` and `ls ~`, while a command pattern with a `*` in the middle is a rule about a sentence — `grep * ~ *`, the shape this file used to ship, denied a search whose PATTERN merely mentioned a tilde",
		"==precedence": "one fact is decided by the LAST rule written for it: the ladder is builtin, global, project, grants, and file order inside a scope. That is what lets a project override a global default, and lets an exception sit under the rule it excepts (\"*.env\": \"deny\", then \"*.env.example\": \"allow\"). One exception holds that back: across LAYERS a rule cannot release a `deny` unless it is written in the deny's own language — it names the exact call, or it repeats the deny's spelled-out head and goes further (`/repo/secrets/*` inside `/repo/*`), or it repeats the deny's shape and says more of it (`*.env.example` inside `*.env`). A folder-wide allow is not inside `*.env`, and `find *` is not inside `find / *`: the click that wrote the grant never read the file the deny was typed into. `ask` is not protected — overriding a question is what the ladder is for",
		"==permission.advice": "a pattern's value may be the object form \"action\": \"deny\", \"message\": \"your sentence\" instead of a bare action. `message` is text for the model, and where it appears follows the action it belongs to: on a deny it takes the place of the generic \"Blocked by policy\" line — the model reads your reason instead of guessing at one — and the rule that spoke is still named after it, so the line stays greppable back to this file. On an allow, or on an ask the human answered, the same sentence is prepended to that call's tool result, where the model reads the outcome: that is the warning channel, a rule that says \"avoid searching broadly\" without stopping the call",
		"==permission.advice.classwide": "the class-wide form is the \"*\" key of the map: \"bash\": { \"*\": { \"action\": \"ask\", \"message\": \"…\" } }. Writing { \"action\": … } directly under a surface names a pattern literally called \"action\", which no command can ever be, and the loader reports it as a rule object written one level too high",
		"==permission.advice.on a grant": "a rule in `permission` and a grant in `grants` may name the same pattern (both write \"grep *\"): two rules that name exactly as much resolve to the later one, and grants sit above `permission` in the ladder, so a blanket `grep *` grant wins and the advice in `permission` never shows. To warn about a command you already allow, put the message on the grant itself: { \"surface\": \"bash\", \"pattern\": \"grep *\", \"action\": { \"action\": \"allow\", \"message\": \"…\" } }",
		"==permission.advice.limit": "one sentence per rule and at most three notes reach one call (the human's dialog note first, then the rules that decided it, deduped per rule) — advice is read once and pays context on every later turn, so it is written for the model that has to change its behaviour, not for the log. `reason` is accepted as an alias of `message`, so a line copied from the deny list keeps its sentence",
		"==permission.example": "\"bash\": { \"*\": \"ask\", \"find / *\": { \"action\": \"deny\", \"message\": \"Avoid searching the whole filesystem: it is slow, and the answer is not in it. Name a directory under the workspace, or delegate the survey to subagent(role: explore).\" }, \"grep -r * /\": { \"action\": \"ask\", \"message\": \"A recursive grep from / reads the whole disk — add --exclude-dir=node_modules and a path.\" } }",
		"==commented": "a key prefixed with \"==\" is documentation: no parser reads it, so it cannot change behaviour, and it survives a grants write that a // comment would not. It works in every map of this file — permission, grants, guard, subagent, and subagent.roles too",
	};
}

/** Hands this module the `subagent` half of the seed. Last registration wins; called by `pi-subagent/index.ts`. */
export type SeedProvider = () => Record<string, unknown>;

let seedProvider: SeedProvider | undefined;
let providerFailure: string | undefined;

export function provideSeedProvider(fn: SeedProvider): void {
	seedProvider = fn;
}

/** `{ gate, subagent? }` — the whole document when the subagent half registered, gate-only otherwise. */
export function buildSeedDocument(): Record<string, unknown> {
	providerFailure = undefined;
	const doc: Record<string, unknown> = { gate: gateSeedSection() };
	if (seedProvider) {
		try {
			doc.subagent = seedProvider();
		} catch (error) {
			providerFailure = `subagent seed provider failed: ${(error as Error).message}`;
		}
	}
	return doc;
}

/**
 * The config checker: every error the real loaders would report for this document, at generation time
 * rather than per session. The loaders accept the full doc (they pick their own section), so both halves
 * are judged exactly as a config file would be.
 */
export function checkSeedDocument(doc: unknown): string[] {
	const record = (doc ?? {}) as Record<string, unknown>;
	const errors = [...parseGateConfig(record, "seed").errors];
	if (record.subagent !== undefined) errors.push(...parseSubagentConfig(record.subagent, "seed").errors);
	return errors;
}

/** The seed text and the checker verdict on it: non-empty `errors` means the caller must not ship `text`. */
export function buildSeedText(): { text: string; errors: string[] } {
	const doc = buildSeedDocument();
	const errors = [...(providerFailure ? [providerFailure] : []), ...checkSeedDocument(doc)];
	return { text: JSON.stringify(doc, null, 2), errors };
}

/** What gets written when the generator itself fails: the minimal gate block, which is the old fallback. */
export function seedFallbackText(): string {
	return JSON.stringify({ gate: { ...DEFAULT_GATE_CONFIG } }, null, 2);
}
