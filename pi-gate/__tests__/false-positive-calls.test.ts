import { afterEach, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { extract } from "../inspect.ts";
import { clearPolicyCache, evaluate, loadPolicy, matchLockedRule, type Policy } from "../policy.ts";
import { expandHome } from "../match.ts";
import { makeFixture, writeGlobalConfig, type Fixture } from "./fixture.ts";

/**
 * Calls a real session actually had blocked, kept to the shape that caused it: the command head, the heredoc
 * style, and the line that carried the offending token, with the surrounding prose and the machine's paths
 * replaced. The originals live in the session transcripts under `~/.pi/agent/sessions/`; what is stored here is
 * the part a rule ever saw.
 *
 * `expect` is what the gate owed the call: `allow` for the twenty that were prose wearing the shape of a path,
 * `deny` for the three that really did walk the filesystem. Deleting a case is not allowed to make the suite
 * green, so the last test counts both kinds.
 */
interface BlockedCall {
	id: string;
	expect: "allow" | "deny";
	mechanism: string;
	trigger: string;
	command: string;
}

const CALLS: BlockedCall[] = JSON.parse(readFileSync(new URL("./fixtures/blocked-calls.json", import.meta.url), "utf8"));
/** The spellings the extractor used to mistake for a location, any one of which is enough to keep a case alive. */
const TRIGGER_RE = /(^|\s)\/\s|\/\/|\/\*|\*\/|\$HOME|~|[.\/]env\b|id_rsa|\.pem|>/;
const HOME = expandHome("~");
const ROOT = "/";

let fixture: Fixture | undefined;
afterEach(() => {
	fixture?.cleanup();
	fixture = undefined;
	clearPolicyCache();
});

function policyWith(document: unknown): { policy: Policy; cwd: string } {
	fixture = makeFixture();
	writeGlobalConfig(fixture, document);
	clearPolicyCache();
	return { policy: loadPolicy(fixture.cwd, true, fixture.agentDir), cwd: fixture.cwd };
}

/** The deployment that was bitten: bash allowed wholesale, and the scan guard written as a locked deny. */
function lockedScanGuard(): unknown {
	return {
		gate: {
			enabled: true,
			permission: { "*": "ask", read: "allow", write: "allow", edit: "allow", bash: { "*": "allow" }, path: { "*": "allow" } },
			deny: [
				{ surface: "path", pattern: ROOT, reason: "Avoid searching the whole filesystem." },
				{ surface: "path", pattern: "~", reason: "Home is not a workspace." },
				{ surface: "bash", pattern: "find / *", reason: "Avoid searching the whole filesystem." },
			],
		},
	};
}

describe.each(CALLS)("$id — $mechanism", (call) => {
	const broad = (spelling: string) => spelling === ROOT || spelling === HOME;

	it("names no location it can be denied for", () => {
		const facts = extract("bash", { command: call.command }, "/repo", { callId: call.id });
		const offenders = facts.paths.filter(broad);
		if (call.expect === "allow") {
			// The whole complaint in one line: a call that named a file in `/tmp` was answered as if it had named
			// the root, because a word in the text it was carrying looked like one.
			expect(offenders, `${call.command.slice(0, 60)}…`).toEqual([]);
		} else {
			expect(offenders.length, call.command.slice(0, 60)).toBeGreaterThan(0);
		}
	});

	it("still carries the token that tripped it", () => {
		// A corpus that stops biting is worse than no corpus: this fails the day an entry loses the shape that
		// produced the false fact, which is the only warning that the case was edited into a no-op.
		expect(TRIGGER_RE.test(call.command), call.command.slice(0, 60)).toBe(true);
	});

	it("is not denied by the shipped defaults", () => {
		const { policy, cwd } = policyWith({ gate: { enabled: true } });
		const action = evaluate(extract("bash", { command: call.command }, cwd, { callId: call.id }), policy).action;
		// Not "allow": most of these calls still owe a dialog for reaching outside the temp workspace. The
		// complaint was never the question, it was the scan guard answering for prose.
		if (call.expect === "deny") expect(action, call.id).toBe("deny");
		else expect(action, `${call.id} → ${action}`).not.toBe("deny");
	});

	it("is not denied by a locked deny that allow-everything cannot release", () => {
		const { policy, cwd } = policyWith(lockedScanGuard());
		const facts = extract("bash", { command: call.command }, cwd, { callId: call.id });
		const locked = matchLockedRule(facts, policy);
		if (call.expect === "allow") expect(locked, `${call.id} locked on ${locked?.value}`).toBeUndefined();
		else expect(locked?.value).toBe(ROOT);
	});
});

it("keeps the fixture honest about how many blocks it records", () => {
	expect(CALLS.filter((call) => call.expect === "allow").length).toBe(20);
	expect(CALLS.filter((call) => call.expect === "deny").length).toBe(3);
});
