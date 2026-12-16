import { afterEach, describe, expect, it } from "vitest";
import { appendPersisted, appendSession, clearSession, createSessionGrants, persistedFile, resetPersisted } from "../grants.ts";
import { defaultLogPath, redact, reviewLog } from "../log.ts";
import { clearPolicyCache, loadPolicy } from "../policy.ts";
import { extract } from "../inspect.ts";
import type { GrantOffer } from "../policy.ts";
import { gateDoc, makeFixture, readJson, writeGlobalConfig, type Fixture } from "./fixture.ts";

let fixture: Fixture | undefined;

const offer = (pattern: string, surface = "bash"): GrantOffer => ({ surface, patterns: [pattern], label: pattern });
/** A multi-segment offer, exactly as a chained command produces one. */
const multiOffer = (...patterns: string[]): GrantOffer => ({ surface: "bash", patterns, label: patterns.join(" && ") });
/** A file outside the workspace: the tool's own surface plus the surface that actually asked. */
const folderOffer = (pattern: string, surface = "edit"): GrantOffer => ({
	surface,
	patterns: [pattern],
	alsoSurfaces: ["external_directory"],
	label: pattern,
});

afterEach(() => {
	fixture?.cleanup();
	fixture = undefined;
	clearPolicyCache();
});

describe("session grants", () => {
	it("live in memory and are cleared without touching a file", () => {
		const grants = createSessionGrants();
		appendSession(grants, offer("git commit *"));
		expect(grants).toEqual([{ surface: "bash", pattern: "git commit *", action: "allow" }]);
		clearSession(grants);
		expect(grants).toEqual([]);
	});

	it("deduplicates the same pattern", () => {
		const grants = createSessionGrants();
		appendSession(grants, offer("ls"));
		appendSession(grants, offer("ls"));
		expect(grants).toHaveLength(1);
	});

	it("stores one rule per segment of a chained command", () => {
		const grants = createSessionGrants();
		const added = appendSession(grants, multiOffer("cd *", "git status *"));
		expect(added).toHaveLength(2);
		expect(grants).toEqual([
			{ surface: "bash", pattern: "cd *", action: "allow" },
			{ surface: "bash", pattern: "git status *", action: "allow" },
		]);
	});

	it("collapses repeated segments into one rule", () => {
		const grants = createSessionGrants();
		expect(appendSession(grants, multiOffer("ls *", "ls *"))).toHaveLength(1);
		expect(grants).toHaveLength(1);
	});

	it("appends only the segments a second chained command adds", () => {
		const grants = createSessionGrants();
		appendSession(grants, multiOffer("cd *", "git status *"));
		expect(appendSession(grants, multiOffer("cd *", "npm test *"))).toEqual([{ surface: "bash", pattern: "npm test *", action: "allow" }]);
		expect(grants).toHaveLength(3);
	});

	it("writes a folder grant on every surface the offer names", () => {
		const grants = createSessionGrants();
		expect(appendSession(grants, folderOffer("/mnt/usb/data/*"))).toEqual([
			{ surface: "edit", pattern: "/mnt/usb/data/*", action: "allow" },
			{ surface: "external_directory", pattern: "/mnt/usb/data/*", action: "allow" },
		]);
		expect(appendSession(grants, folderOffer("/mnt/usb/data/*"))).toEqual([]);
	});
});

describe("persisted grants", () => {
	it("appends both of two sequential grants", async () => {
		fixture = makeFixture();
		writeGlobalConfig(fixture, gateDoc({ bash: { "*": "ask" } }));
		await appendPersisted(offer("git commit -m x"), "global", fixture.cwd);
		await appendPersisted(offer("cargo build"), "global", fixture.cwd);

		const file = persistedFile("global", fixture.cwd);
		const doc = readJson(file) as { gate: { grants: { global: unknown[] }; permission: unknown } };
		expect(doc.gate.grants.global).toHaveLength(2);
		expect(doc.gate.permission).toEqual({ bash: { "*": "ask" } });
	});

	// The grant writer rewrites the whole array, so a form it cannot read is a rule it deletes: this one
	// carries its own advice, which is how you warn about a command you already allow.
	it("keeps a hand-written grant that carries its advice in the object form", async () => {
		fixture = makeFixture();
		writeGlobalConfig(fixture, {
			gate: { permission: { bash: { "*": "ask" } }, grants: { global: [{ surface: "bash", pattern: "grep *", action: { action: "allow", message: "Exclude node_modules from a repo-wide grep." } }], project: [] } },
		});
		await appendPersisted(offer("git status"), "global", fixture.cwd);
		const doc = readJson(persistedFile("global", fixture.cwd)) as { gate: { grants: { global: unknown[] } } };
		expect(doc.gate.grants.global).toHaveLength(2);
		clearPolicyCache();
		const policy = loadPolicy(fixture.cwd, true, fixture.agentDir);
		expect(policy.errors).toEqual([]);
		expect(policy.rules.find((rule) => rule.pattern === "grep *")?.message).toBe("Exclude node_modules from a repo-wide grep.");
	});

	describe("the surface a gate.deny entry names", () => {
		it("is not a warning when the shipped map already knows it", () => {
			fixture = makeFixture();
			writeGlobalConfig(fixture, { gate: { permission: { "*": "allow" }, deny: [{ surface: "bash", pattern: "sudo *" }] } });
			clearPolicyCache();
			expect(loadPolicy(fixture.cwd, true, fixture.agentDir).errors.join(" ")).not.toContain("names surface");
		});
	});

	it("keeps the file valid and re-readable by the policy loader", async () => {
		fixture = makeFixture();
		writeGlobalConfig(fixture, gateDoc({ bash: { "*": "ask" } }));
		await appendPersisted(offer("ls"), "global", fixture.cwd);
		clearPolicyCache();
		const policy = loadPolicy(fixture.cwd, true, fixture.agentDir);
		expect(policy.errors).toEqual([]);
		expect(extract("bash", { command: "ls" }, fixture.cwd, { callId: "c" }).toolName).toBe("bash");
		expect(policy.rules.filter((rule) => rule.origin === "grant")).toHaveLength(1);
	});

	it("merges concurrent writes from the same process instead of losing one", async () => {
		fixture = makeFixture();
		writeGlobalConfig(fixture, gateDoc({ bash: { "*": "ask" } }));
		await Promise.all([
			appendPersisted(offer("git status"), "global", fixture.cwd),
			appendPersisted(offer("git diff"), "global", fixture.cwd),
		]);
		const doc = readJson(persistedFile("global", fixture.cwd)) as { gate: { grants: { global: { pattern: string }[] } } };
		const patterns = doc.gate.grants.global.map((grant) => grant.pattern).sort();
		expect(patterns).toEqual(["git diff", "git status"]);
	});

	it("writes project grants to the project file only", async () => {
		fixture = makeFixture();
		writeGlobalConfig(fixture, gateDoc({ bash: { "*": "ask" } }));
		const written = await appendPersisted(offer("go test ./..."), "project", fixture.cwd);
		expect(written.ok).toBe(true);
		expect(written.file).toContain(".pi/extensions/pi-disciple/config.json");
		const globalDoc = readJson(persistedFile("global", fixture.cwd)) as { gate?: { grants?: unknown } };
		expect(globalDoc.gate?.grants).toBeUndefined();
	});

	it("writes every segment of a chained command as its own grant", async () => {
		fixture = makeFixture();
		writeGlobalConfig(fixture, gateDoc({ bash: { "*": "ask" } }));
		const chained: GrantOffer = { surface: "bash", patterns: ["cd /repo", "git status"], label: "cd /repo && git status" };
		await appendPersisted(chained, "global", fixture.cwd);
		const doc = readJson(persistedFile("global", fixture.cwd)) as { gate: { grants: { global: { pattern: string }[] } } };
		expect(doc.gate.grants.global.map((grant) => grant.pattern)).toEqual(["cd /repo", "git status"]);
	});

	it("is idempotent for a repeated chained grant", async () => {
		fixture = makeFixture();
		writeGlobalConfig(fixture, gateDoc({ bash: { "*": "ask" } }));
		const chained: GrantOffer = { surface: "bash", patterns: ["cd /repo", "git status"], label: "cd /repo && git status" };
		await appendPersisted(chained, "global", fixture.cwd);
		await appendPersisted(chained, "global", fixture.cwd);
		const doc = readJson(persistedFile("global", fixture.cwd)) as { gate: { grants: { global: unknown[] } } };
		expect(doc.gate.grants.global).toHaveLength(2);
	});

	it("clears grants on reset", async () => {
		fixture = makeFixture();
		writeGlobalConfig(fixture, gateDoc({ bash: { "*": "ask" } }));
		await appendPersisted(offer("ls"), "global", fixture.cwd);
		const cleared = await resetPersisted("global", fixture.cwd);
		expect(cleared.ok).toBe(true);
		const doc = readJson(persistedFile("global", fixture.cwd)) as { gate: { grants: { global: unknown[] } } };
		expect(doc.gate.grants.global).toEqual([]);
	});

	it("refuses to write into an unparseable config instead of clobbering it", async () => {
		fixture = makeFixture();
		writeGlobalConfig(fixture, "{ not json ");
		const result = await appendPersisted(offer("ls"), "global", fixture.cwd);
		expect(result.ok).toBe(false);
		expect(result.error).toMatch(/invalid JSON/);
	});
});

describe("review log", () => {
	it("redacts credential-looking values", () => {
		expect(redact("curl -H 'Authorization: Bearer abc123' https://x")).toContain("<redacted>");
		expect(redact("AWS_ACCESS_KEY_ID=AKIA1234 aws s3 ls")).toBe("AWS_ACCESS_KEY_ID=AKIA1234 aws s3 ls");
		expect(redact("--password=hunter2")).toContain("<redacted>");
	});

	it("appends one line per entry", async () => {
		fixture = makeFixture();
		const path = `${fixture.root}/review.jsonl`;
		await reviewLog(path, { ts: "t", callId: "c", toolName: "bash", surface: "bash", resolution: "once" });
		await reviewLog(path, { ts: "t", callId: "d", toolName: "bash", surface: "bash", resolution: "abort" });
		const { readFileSync } = await import("node:fs");
		expect(readFileSync(path, "utf8").trim().split("\n")).toHaveLength(2);
	});

	it("defaults to a path inside the agent dir", () => {
		expect(defaultLogPath()).toContain("extensions/pi-disciple/logs/review.jsonl");
	});
});

describe("concurrent grant writes in one process", () => {
	it("never lose a grant, whichever rename lands last", async () => {
		// Three clicks in one tick. This is a property check, not a reproduction: the read-modify-write
		// spans an `await`, so an interleaving *can* drop a grant, but whether it does depends on fs timing,
		// and the verify-and-retry loop usually heals it — which is exactly why the suite was intermittently
		// red here. `grants.ts::withFileLock` makes the property true by construction instead of usually true.
		fixture = makeFixture();
		writeGlobalConfig(fixture, gateDoc({ bash: { "*": "ask" } }));
		for (let round = 0; round < 5; round++) {
			const file = persistedFile("global", fixture.cwd);
			writeGlobalConfig(fixture, gateDoc({ bash: { "*": "ask" } }));
			await Promise.all([
				appendPersisted(offer("git status"), "global", fixture.cwd),
				appendPersisted(offer("git diff"), "global", fixture.cwd),
				appendPersisted(offer("npm test"), "global", fixture.cwd),
			]);
			const doc = readJson(file) as { gate: { grants: { global: { pattern: string }[] } } };
			expect(doc.gate.grants.global.map((grant) => grant.pattern).sort()).toEqual(["git diff", "git status", "npm test"]);
		}
	});
});
