import { afterEach, describe, expect, it } from "vitest";
import {
	allowAllActive,
	clearPolicyCache,
	evaluate,
	isFullyDenied,
	loadPolicy,
	matchLockedRule,
	type Policy,
	recomputeActive,
	resolveConfigPaths,
	withSessionGrants,
} from "../policy.ts";
import { extract } from "../inspect.ts";
import { toGrantRules } from "../grants.ts";
import { DEFAULT_GATE_CONFIG } from "../schema.ts";
import { gateDoc, makeFixture, writeGlobalConfig, writeProjectConfig, type Fixture } from "./fixture.ts";

let fixture: Fixture | undefined;

function setup(globalPermission: unknown, projectPermission?: unknown): { policy: Policy; cwd: string; agentDir: string } {
	fixture = makeFixture();
	writeGlobalConfig(fixture, gateDoc(globalPermission));
	if (projectPermission !== undefined) writeProjectConfig(fixture, gateDoc(projectPermission));
	clearPolicyCache();
	const policy = loadPolicy(fixture.cwd, true, fixture.agentDir);
	return { policy, cwd: fixture.cwd, agentDir: fixture.agentDir };
}

function actionOf(policy: Policy, cwd: string, toolName: string, input: Record<string, unknown>): string {
	return evaluate(extract(toolName, input, cwd, { callId: "t" }), policy).action;
}

afterEach(() => {
	fixture?.cleanup();
	fixture = undefined;
	clearPolicyCache();
});

describe("layering and precedence", () => {
	it("last matching pattern wins within one fact, across files", () => {
		const { policy, cwd } = setup(
			{ "*": "ask", bash: { "*": "ask", "git *": "allow" } },
			{ bash: { "git push *": "deny" } },
		);
		expect(actionOf(policy, cwd, "bash", { command: "git push origin main" })).toBe("deny");
		expect(actionOf(policy, cwd, "bash", { command: "git status" })).toBe("allow");
		expect(actionOf(policy, cwd, "bash", { command: "rm x" })).toBe("ask");
	});

	// The hole the ladder now closes: a click-written grant used to out-vote any deny written under it, so a
	// scoped deny lasted until the first "Allow for this project" on the command it was guarding.
	it("will not let a broader grant release a deny", () => {
		const { policy, cwd } = setup({ "*": "ask", bash: { "*": "ask", "find / *": "deny" } });
		expect(actionOf(withSessionGrants(policy, [{ surface: "bash", pattern: "find *", action: "allow" }]), cwd, "bash", { command: "find / -name x" })).toBe("deny");
		expect(actionOf(withSessionGrants(policy, [{ surface: "bash", pattern: "*", action: "allow" }]), cwd, "bash", { command: "find / -name x" })).toBe("deny");
	});

	it("still lets a grant name the call the deny only described", () => {
		const { policy, cwd } = setup({ "*": "ask", bash: { "*": "ask", "find /home/*": "deny" } });
		const command = (p: Policy, command: string) => evaluate(extract("bash", { command }, cwd, { callId: "t" }), p).stages.find((stage) => stage.stage === "command")?.action;
		// An exact command is the strongest exception there is, and a longer spelled-out head is the next one.
		expect(command(withSessionGrants(policy, [{ surface: "bash", pattern: "find /home/me/proj/x -name y", action: "allow" }]), "find /home/me/proj/x -name y")).toBe("allow");
		expect(command(withSessionGrants(policy, [{ surface: "bash", pattern: "find /home/me/proj/*", action: "allow" }]), "find /home/me/proj/a -name y")).toBe("allow");
		expect(command(withSessionGrants(policy, [{ surface: "bash", pattern: "find /home/*", action: "allow" }]), "find /home/me/proj/a -name y")).toBe("deny");
	});

	// A leading-wildcard rule (`*.env`, `*id_rsa*`, `re:.*secret.*`) says nothing about its head, which does
	// NOT make it weaker than an anchored rule: the two describe different shapes and no character count may
	// say one is the exception to the other.
	it("never ranks a secret deny below an anchored allow", () => {
		const { policy, cwd } = setup({ "*": "allow", path: { "/repo/**": "allow" }, bash: { "cat *": "allow" } }, { path: { "*.env": "deny" }, bash: { "re:.*secret.*": "deny" } });
		expect(actionOf(policy, cwd, "read", { path: "/repo/.env" })).toBe("deny");
		expect(actionOf(policy, cwd, "bash", { command: "cat secrets/notes.txt" })).toBe("deny");
		// And the other way round, where the older code let the project's broad allow swallow the deny.
		const written = setup({ "*": "allow", path: { "*.env": "deny" } }, { path: { "/repo/**": "allow" } });
		expect(actionOf(written.policy, written.cwd, "read", { path: "/repo/.env" })).toBe("deny");
	});

	it("keeps file order as the exception mechanism inside one layer", () => {
		const { policy, cwd } = setup({ "*": "ask", bash: { "git *": "deny", "git status": "allow" } });
		expect(actionOf(policy, cwd, "bash", { command: "git status" })).toBe("allow");
		expect(actionOf(policy, cwd, "bash", { command: "git push" })).toBe("deny");
	});

	it("lets a grant close the ask that offered it", () => {
		// The dialog offers the head-plus-star pattern, which names LESS than the rule that asked: an `ask`
		// is not protected, or clicking "Allow for this session" would leave the same dialog on the next call.
		const { policy, cwd } = setup({ "*": "ask", bash: { "*": "ask", "find / *": "ask" } });
		const granted = withSessionGrants(policy, [{ surface: "bash", pattern: "find *", action: "allow" }]);
		expect(evaluate(extract("bash", { command: "find / -name x" }, cwd, { callId: "t" }), granted).stages.find((stage) => stage.stage === "command")?.action).toBe("allow");
	});

	it("lets a click that names the whole command release a deny that named less", () => {
		const { policy, cwd } = setup({ "*": "ask", bash: { "*": "ask", "find / *": "deny" } });
		const exact = withSessionGrants(policy, [{ surface: "bash", pattern: "find / -name x", action: "allow" }]);
		// The command question is closed; the location question (`/` is outside the workspace) is not.
		expect(evaluate(extract("bash", { command: "find / -name x" }, cwd, { callId: "t" }), exact).stages.find((stage) => stage.stage === "command")?.action).toBe("allow");
		expect(actionOf(exact, cwd, "bash", { command: "find / -name x" })).toBe("ask");
	});

	it("lets a narrow allow live inside a broad deny, in the file that wrote the deny", () => {
		const { policy, cwd } = setup({ "*": "allow", bash: { "*": "allow", "find / *": "deny", "find /home/me/proj/*": "allow" } });
		const command = (command: string) => evaluate(extract("bash", { command }, cwd, { callId: "t" }), policy).stages.find((stage) => stage.stage === "command")?.action;
		expect(command("find /home/me/proj/src -name x")).toBe("allow");
		expect(command("find / -name x")).toBe("deny");
	});

	it("lets a project allow override a global ask", () => {
		const { policy, cwd } = setup({ bash: { "*": "ask" } }, { bash: { "go test *": "allow" } });
		expect(actionOf(policy, cwd, "bash", { command: "go test ./..." })).toBe("allow");
	});

	it("combines the facts of one call with most-restrictive-wins", () => {
		const { policy, cwd } = setup({ "*": "allow", bash: { "*": "allow", "rm *": "deny" } });
		expect(actionOf(policy, cwd, "bash", { command: "echo hi && rm -rf build" })).toBe("deny");
		expect(actionOf(policy, cwd, "bash", { command: "echo hi && git status" })).toBe("allow");
	});

	it("ignores an untrusted project config entirely", () => {
		fixture = makeFixture();
		writeGlobalConfig(fixture, gateDoc({ bash: { "*": "ask" } }));
		writeProjectConfig(fixture, gateDoc({ bash: { "*": "allow" } }));
		clearPolicyCache();
		const policy = loadPolicy(fixture.cwd, false, fixture.agentDir);
		expect(resolveConfigPaths(fixture.cwd, false, fixture.agentDir).projectFile).toBeNull();
		expect(policy.rules.some((rule) => rule.scope === "project")).toBe(false);
		expect(evaluate(extract("bash", { command: "ls" }, fixture.cwd, { callId: "t" }), policy).action).toBe("ask");
	});

	it("reports the files it actually read", () => {
		const { policy } = setup({ "*": "allow" }, { bash: { "*": "allow" } });
		expect(policy.files).toHaveLength(2);
	});
});

describe("floors", () => {
	it("escalates an allow on the gate's own config to ask", () => {
		const { policy, cwd, agentDir } = setup({ "*": "allow", path: { "*": "allow" } });
		const configFile = `${agentDir}/extensions/pi-disciple/config.json`;
		expect(actionOf(policy, cwd, "write", { path: configFile, content: "{}" })).toBe("ask");
	});

	it("escalates a wrapper or an expansion to ask", () => {
		const { policy, cwd } = setup({ "*": "allow", path: { "*": "allow" } });
		expect(actionOf(policy, cwd, "bash", { command: "sudo rm -rf /tmp/x" })).toBe("ask");
		expect(actionOf(policy, cwd, "bash", { command: "echo $(rm -rf /tmp/x)" })).toBe("ask");
		expect(actionOf(policy, cwd, "bash", { command: "echo plain" })).toBe("allow");
	});

	it("never lets a per-tool allow override a path deny", () => {
		const { policy, cwd } = setup({ "*": "allow", path: { "*": "allow", "*.env": "deny" } });
		expect(actionOf(policy, cwd, "read", { path: "/repo/.env" })).toBe("deny");
	});

	it("asks for paths outside the working directory", () => {
		const { policy, cwd } = setup({ "*": "allow", path: { "*": "allow" } });
		expect(actionOf(policy, cwd, "read", { path: "/etc/passwd" })).toBe("ask");
	});

	it("escalates every allow when a config file cannot be parsed", () => {
		fixture = makeFixture();
		writeGlobalConfig(fixture, "{ this is not json");
		clearPolicyCache();
		const policy = loadPolicy(fixture.cwd, true, fixture.agentDir);
		expect(policy.degraded).toBe(true);
		expect(evaluate(extract("read", { path: "a.ts" }, fixture.cwd, { callId: "t" }), policy).action).toBe("ask");
	});
});

describe("tool visibility", () => {
	it("hides only a tool that can never be allowed", () => {
		fixture = makeFixture();
		writeGlobalConfig(fixture, gateDoc({ "*": "allow", bash: "deny" }));
		clearPolicyCache();
		const policy = loadPolicy(fixture.cwd, true, fixture.agentDir);
		expect(isFullyDenied("bash", policy)).toBe(true);
		expect(isFullyDenied("read", policy)).toBe(false);
		expect(recomputeActive(["bash", "read", "write"], policy)).toEqual(["read", "write"]);
	});

	it("keeps a tool visible when any pattern could still be allowed", () => {
		fixture = makeFixture();
		writeGlobalConfig(fixture, gateDoc({ "*": "allow", bash: { "*": "deny", "git *": "ask" } }));
		clearPolicyCache();
		const policy = loadPolicy(fixture.cwd, true, fixture.agentDir);
		expect(isFullyDenied("bash", policy)).toBe(false);
	});
});

describe("grants", () => {
	it("applies session grants above every file scope", () => {
		const { policy, cwd } = setup({ bash: { "*": "ask" } });
		const granted = withSessionGrants(policy, [{ surface: "bash", pattern: "git commit *", action: "allow" }]);
		expect(evaluate(extract("bash", { command: "git commit -m x" }, cwd, { callId: "t" }), granted).action).toBe("allow");
		expect(evaluate(extract("bash", { command: "git push" }, cwd, { callId: "t" }), granted).action).toBe("ask");
	});

	it("reads persisted grants from the file that owns them", () => {
		fixture = makeFixture();
		writeGlobalConfig(fixture, {
			gate: { enabled: true, permission: { bash: { "*": "ask" } }, grants: { global: [{ surface: "bash", pattern: "ls", action: "allow" }] } },
		});
		writeProjectConfig(fixture, {
			gate: { enabled: false, permission: { bash: { "go *": "allow" } }, grants: { project: [{ surface: "bash", pattern: "cargo build", action: "allow" }] } },
		});
		clearPolicyCache();
		const policy = loadPolicy(fixture.cwd, true, fixture.agentDir);
		expect(actionOf(policy, fixture.cwd, "bash", { command: "ls" })).toBe("allow");
		expect(actionOf(policy, fixture.cwd, "bash", { command: "cargo build" })).toBe("allow");
		expect(policy.invalidScopes).toEqual([]);
		// FM-6: a project file may not disable the gate.
		expect(policy.config.enabled).toBe(true);
		expect(policy.errors.some((error) => error.includes("enabled=false is ignored"))).toBe(true);
	});
});

describe("defaults", () => {
	it("falls back to the shipped defaults when no config file exists", () => {
		fixture = makeFixture();
		clearPolicyCache();
		const policy = loadPolicy(fixture.cwd, true, fixture.agentDir);
		expect(policy.files).toEqual([]);
		expect(policy.config.permission).toEqual(DEFAULT_GATE_CONFIG.permission);
		expect(policy.defaultAction).toBe("ask");
		expect(policy.rules.length).toBeGreaterThan(0);
		expect(policy.rules.filter((rule) => rule.scope !== "builtin")).toEqual([]);
	});

	it("defaults to ask when permission has no wildcard entry", () => {
		const { policy, cwd } = setup({ read: "allow" });
		expect(policy.defaultAction).toBe("ask");
		expect(actionOf(policy, cwd, "mcp__x__y", { value: 1 })).toBe("ask");
	});
});

describe("grant offers", () => {
	it("are one wildcard rule per segment, the same in every scope", () => {
		const { policy, cwd } = setup({ bash: { "*": "ask" } });
		const decision = evaluate(extract("bash", { command: "git status --short && npm run lint" }, cwd, { callId: "t" }), policy);
		expect(decision.grant?.patterns).toEqual(["git status *", "npm run *"]);
		expect(decision.grant?.label).toBe("git status * && npm run *");
		expect("persistedGrant" in decision).toBe(false);
	});

	it("keep a destructive command exact, so the rule cannot outgrow the call it came from", () => {
		const { policy, cwd } = setup({ bash: { "*": "ask" } });
		const decision = evaluate(extract("bash", { command: "rm -rf build/out" }, cwd, { callId: "t" }), policy);
		expect(decision.grant?.patterns).toEqual(["rm -rf build/out"]);
	});

	it("offers the containing folder for a file tool, so one click covers the directory", () => {
		const { policy, cwd } = setup({ edit: "ask" });
		const decision = evaluate(extract("edit", { path: `${cwd}/src/a.ts` }, cwd, { callId: "t" }), policy);
		expect(decision.grant?.patterns).toEqual([`${cwd}/src/*`]);
		// Inside the workspace nothing else has to be told: the `path` surface already decides it.
		expect(decision.grant?.alsoSurfaces).toBeUndefined();
	});
});

describe("the workspace boundary", () => {
	it("lets file tools work inside the project on the path rules alone", () => {
		// `permission["*"]` is a default for unconfigured tools, not a verdict about a location, so it
		// must not out-rule the `path` surface: this is "internal files pass" as a default, not as config.
		const { policy, cwd } = setup({ "*": "ask" });
		expect(actionOf(policy, cwd, "edit", { path: `${cwd}/src/a.ts` })).toBe("allow");
		expect(actionOf(policy, cwd, "write", { path: `${cwd}/src/new.ts` })).toBe("allow");
		expect(actionOf(policy, cwd, "read", { path: `${cwd}/src/a.ts` })).toBe("allow");
		// An unknown tool's own surface is a rendering of its arguments, not a path, so it keeps asking:
		// only tools whose fact value *is* the path (`read`/`write`/`edit`/`ls`) are decided by location.
		expect(actionOf(policy, cwd, "mcp__fs__put", { path: `${cwd}/out/x.bin` })).toBe("ask");
		// Shell is not a file operation, and the outside is still the outside.
		expect(actionOf(policy, cwd, "bash", { command: `cat ${cwd}/src/a.ts` })).toBe("ask");
		expect(actionOf(policy, cwd, "read", { path: "/etc/passwd" })).toBe("ask");
	});

	it("still honours an explicit per-tool ask inside the workspace", () => {
		const { policy, cwd } = setup({ "*": "allow", edit: "ask", path: { "*": "allow" } });
		expect(actionOf(policy, cwd, "edit", { path: `${cwd}/src/a.ts` })).toBe("ask");
	});

	it("lets a specific path rule out-rule a class-wide one", () => {
		const { policy, cwd } = setup({ "*": "allow", path: { "*": "allow", "/secrets/*": "ask" } });
		expect(actionOf(policy, cwd, "edit", { path: `${cwd}/src/a.ts` })).toBe("allow");
		expect(actionOf(policy, cwd, "edit", { path: "/secrets/api_key" })).toBe("ask");
	});

	it("answers the external_directory floor with a folder grant — one click, then no more dialogs", () => {
		const { policy, cwd } = setup({ "*": "ask", path: { "*": "allow" }, external_directory: "ask" });
		const dir = "/mnt/usb/data";
		const offer = evaluate(extract("edit", { path: `${dir}/a.ts` }, cwd, { callId: "t" }), policy).grant;
		expect(offer?.patterns).toEqual([`${dir}/*`]);
		expect(offer?.alsoSurfaces).toEqual(["external_directory"]);

		const granted = withSessionGrants(policy, toGrantRules(offer!));
		// A sibling file in the same folder, and the folder itself, are both covered now.
		expect(evaluate(extract("edit", { path: `${dir}/b.ts` }, cwd, { callId: "t" }), granted).action).toBe("allow");
		expect(evaluate(extract("ls", { path: dir }, cwd, { callId: "t" }), granted).action).toBe("allow");
		// …and a folder nobody granted still asks.
		expect(evaluate(extract("edit", { path: "/mnt/other/a.ts" }, cwd, { callId: "t" }), granted).action).toBe("ask");
	});

	it("never lets a folder grant walk past a deny rule on the path surface", () => {
		const { policy, cwd } = setup({ "*": "allow", path: { "*": "allow", "*.env": "deny" } });
		const granted = withSessionGrants(policy, [{ surface: "read", pattern: "/repo/*", action: "allow" }]);
		expect(actionOf(granted, cwd, "read", { path: "/repo/config" })).toBe("allow");
		expect(actionOf(granted, cwd, "read", { path: "/repo/.env" })).toBe("deny");
	});
});

describe("allow-everything mode", () => {
	it("runs to the end of the session when no deadline is set, and expires otherwise", () => {
		expect(allowAllActive(undefined, 10)).toBe(false);
		expect(allowAllActive({ until: null }, 10)).toBe(true);
		expect(allowAllActive({ until: 11 }, 10)).toBe(true);
		expect(allowAllActive({ until: 10 }, 10)).toBe(false);
	});

	it("is judged by the switch alone: floors are labels for the audit log, never exceptions", () => {
		// There used to be an `allowAllBypasses()` whitelist that let the soft floors through and kept the
		// hard ones asking. It is gone, so these decisions must still carry their labels and must not be
		// splittable into "silenceable" and "not silenceable" — the pass/fail decision lives in `handle.ts`.
		const { policy, cwd, agentDir } = setup({ "*": "allow", path: { "*": "allow" } });
		const gateConfig = evaluate(extract("write", { path: `${agentDir}/extensions/pi-disciple/config.json` }, cwd, { callId: "t" }), policy);
		expect(gateConfig.action).toBe("ask");
		expect(gateConfig.floors).toContain("protected_path");

		const piSettings = evaluate(extract("bash", { command: `echo x > ${agentDir}/settings.json` }, cwd, { callId: "t" }), policy);
		expect(piSettings.floors).toContain("protected_path");
	});

	it("silences the calls it used to except: an outside path, a hidden argument, the gate's own code", () => {
		// Every one of these is an ask only because of a floor — a config that allows everything else.
		const { policy, cwd, agentDir } = setup({ "*": "allow", path: { "*": "allow" } });
		for (const [toolName, input] of [
			["bash", { command: "cat /etc/hosts" }],
			["bash", { command: "bash -c 'rm -rf /'" }],
			["write", { path: `${agentDir}/extensions/pi-disciple/config.json` }],
			["edit", { path: `${agentDir}/extensions/pi-gate/policy.ts` }],
		] as const) {
			const decision = evaluate(extract(toolName, input, cwd, { callId: "t" }), policy);
			expect(decision.action, `${toolName} ${JSON.stringify(input)}`).toBe("ask");
			expect(decision.floors.length, `${toolName} ${JSON.stringify(input)}`).toBeGreaterThan(0);
		}
		// …and every one of those asks is what allow-everything now swallows (asserted end-to-end in handle.test.ts).
	});

	it("labels a floor even when a rule already asked for it", () => {
		const { policy, cwd } = setup({ bash: { "*": "ask" }, external_directory: "ask", path: { "*": "allow" } });
		const external = evaluate(extract("bash", { command: "cat /etc/hosts" }, cwd, { callId: "t" }), policy);
		expect(external.action).toBe("ask");
		expect(external.floors).toEqual(["external_directory"]);
	});

	it("does not floor pi's own transcripts, and still floors its config and extension code", () => {
		const { policy, cwd, agentDir } = setup({ "*": "allow", path: { "*": "allow" } });
		const transcript = evaluate(extract("read", { path: `${agentDir}/sessions/a/session.jsonl` }, cwd, { callId: "t" }), policy);
		expect(transcript.floors).not.toContain("protected_path");
		expect(transcript.floors).not.toContain("protected_read");

		const extensionCode = evaluate(extract("edit", { path: `${agentDir}/extensions/pi-gate/policy.ts` }, cwd, { callId: "t" }), policy);
		expect(extensionCode.floors).toContain("protected_path");
	});

	it("still distinguishes a protected read from a protected write, for the log and the title", () => {
		const { policy, cwd } = setup({ "*": "allow", path: { "*": "allow" } });
		const gateConfig = `${cwd}/.pi/extensions/pi-disciple/config.json`;
		const read = evaluate(extract("read", { path: gateConfig }, cwd, { callId: "t" }), policy);
		expect(read.action).toBe("ask");
		expect(read.floors).toEqual(["protected_read"]);

		const write = evaluate(extract("edit", { path: gateConfig }, cwd, { callId: "t" }), policy);
		expect(write.floors).toEqual(["protected_path"]);
	});

	it("labels a config file it could not parse, so a silenced call is still traceable", () => {
		fixture = makeFixture();
		writeGlobalConfig(fixture, "{ this is not json");
		clearPolicyCache();
		const policy = loadPolicy(fixture.cwd, true, fixture.agentDir);
		expect(policy.degraded).toBe(true);
		const decision = evaluate(extract("read", { path: "a.ts" }, fixture.cwd, { callId: "t" }), policy);
		expect(decision.action).toBe("ask");
		expect(decision.floors).toContain("degraded_config");
	});
});

describe("exact rules against wrapper floors", () => {
	it("honours a rule that names the wrapper command exactly, or the grant never takes effect", () => {
		const { policy, cwd } = setup({ bash: { "*": "ask" } });
		const granted = withSessionGrants(policy, [{ surface: "bash", pattern: "npx vitest run", action: "allow" }]);
		const decision = evaluate(extract("bash", { command: "npx vitest run" }, cwd, { callId: "t" }), granted);
		expect(decision.floors).toEqual([]);
		expect(decision.action).toBe("allow");
	});

	it("still floors a coarse wildcard over a wrapper, which is permission for arbitrary code", () => {
		const { policy, cwd } = setup({ bash: { "*": "ask", "npx *": "allow" } });
		const decision = evaluate(extract("bash", { command: "npx some-package --flag" }, cwd, { callId: "t" }), policy);
		expect(decision.floors).toContain("wrapper");
		expect(decision.action).toBe("ask");
	});

	it("honours an exact rule over an unexpanded substitution for the same reason", () => {
		const { policy, cwd } = setup({ bash: { "*": "ask" }, path: { "*": "allow" } });
		const command = 'echo "built $(date)" > build/log';
		const granted = withSessionGrants(policy, [{ surface: "bash", pattern: command, action: "allow" }]);
		expect(evaluate(extract("bash", { command }, cwd, { callId: "t" }), granted).action).toBe("allow");
	});
});

describe("shipped defaults inside the workspace", () => {
	it("allows edits and reads in the project, asks for shell, and refuses secret files", () => {
		fixture = makeFixture();
		clearPolicyCache();
		const policy = loadPolicy(fixture.cwd, true, fixture.agentDir);
		const cwd = fixture.cwd;
		expect(actionOf(policy, cwd, "edit", { path: `${cwd}/src/a.ts` })).toBe("allow");
		expect(actionOf(policy, cwd, "write", { path: `${cwd}/src/new.ts` })).toBe("allow");
		expect(actionOf(policy, cwd, "read", { path: `${cwd}/src/a.ts` })).toBe("allow");
		expect(actionOf(policy, cwd, "bash", { command: "ls" })).toBe("ask");
		expect(actionOf(policy, cwd, "read", { path: `${cwd}/.env` })).toBe("deny");
		expect(actionOf(policy, cwd, "read", { path: `${cwd}/.env.example` })).toBe("allow");
		expect(actionOf(policy, cwd, "edit", { path: `${cwd}/.git/hooks/pre-commit` })).toBe("ask");
		expect(actionOf(policy, cwd, "edit", { path: `${cwd}/../else/file.ts` })).toBe("ask");
	});

	// The shipped scan guard: a rule about the ROOT and a rule about HOME, each with its own line.
	it("denies a scan rooted at the filesystem root or at home", () => {
		fixture = makeFixture();
		clearPolicyCache();
		const policy = loadPolicy(fixture.cwd, true, fixture.agentDir);
		const cwd = fixture.cwd;
		const slash = String.fromCharCode(47);
		const tilde = String.fromCharCode(126);
		const dollar = String.fromCharCode(36);
		const deny = (command: string) => expect(actionOf(policy, cwd, "bash", { command })).toBe("deny");
		const free = (command: string) => expect(["ask", "allow"]).toContain(actionOf(policy, cwd, "bash", { command }));

		deny(`find ${slash} -name update.js`);
		deny(`cd ${slash} && find . -name x.js`);
		deny(`du -sh ${slash}* 2>${slash}dev${slash}null | sort -h | tail`);
		deny(`find ${tilde} -name x`);
		deny(`find ${dollar}HOME -name x`);
		deny(`grep -rl coding ${tilde}`);
		deny(`rg coding ${tilde}`);
		deny(`ls ${tilde}/ -a`);

		// Ordinary work, and the two shapes the guard deliberately leaves alone.
		free(`grep -rn TODO src${slash}`);
		free(`find src -name "*.ts" -not -path ${String.fromCharCode(39)}*/node_modules/*${String.fromCharCode(39)}`);
		free(`tr ${String.fromCharCode(39)}${slash}${String.fromCharCode(39)} ${String.fromCharCode(39)}|${String.fromCharCode(39)} < list.txt`);
		free(`grep -rn ${String.fromCharCode(39)}a ~ b${String.fromCharCode(39)} src${slash}`);
		// A directory INSIDE home is not a scan of home; the outside-workspace floor still asks.
		free(`find ${tilde}/projects/site -name x -not -path ${String.fromCharCode(39)}*/node_modules/*${String.fromCharCode(39)}`);
	});
});

describe("the network surface", () => {
	const CURL = { command: "curl https://oss.aliyuncs.com/proxy_temp_file -o out/x" };
	const actionStages = (policy: Policy, input: Record<string, unknown>) =>
		evaluate(extract("bash", input, policy.cwd, { callId: "t" }), policy).stages.map((s) => `${s.stage}:${s.action}`);

	it("denies by bare domain, by wildcard subdomain and by regex", () => {
		for (const pattern of ["aliyuncs.com", "*.aliyuncs.com", "re:.*aliyuncs.*", "re:oss\\.[a-z]+\\.com"]) {
			const { policy } = setup({ "*": "allow", path: { "*": "allow" }, bash: { "*": "allow" }, network: { "*": "allow", [pattern]: "deny" } });
			expect(actionOf(policy, policy.cwd, "bash", CURL), pattern).toBe("deny");
		}
	});

	it("does not let a suffix-lookalike borrow a domain rule", () => {
		// `"*": "allow"` is in the map so the *host matcher* is the only thing under test — a config that
		// names `network` without a class-wide rule has opted into asking, which is its own contract (below).
		const { policy } = setup({ "*": "allow", path: { "*": "allow" }, bash: { "*": "allow" }, network: { "*": "allow", "aliyuncs.com": "deny" } });
		expect(actionOf(policy, policy.cwd, "bash", { command: "curl https://notaliyuncs.com/x" })).toBe("allow");
		expect(actionOf(policy, policy.cwd, "bash", { command: "curl https://evil-aliyuncs.com/x" })).toBe("allow");
	});

	it("escalates to ask over an allowed command: a coarse `curl *` says nothing about a host", () => {
		const { policy } = setup({ "*": "allow", path: { "*": "allow" }, bash: { "*": "allow", "curl *": "allow" }, network: { "*": "ask" } });
		expect(actionStages(policy, CURL)).toEqual(["command:allow", "location:allow", "network:ask"]);
	});

	it("is answered by a scoped network rule, which is what a dialog click writes", () => {
		const { policy } = setup({ "*": "allow", path: { "*": "allow" }, bash: { "*": "allow" }, network: { "*": "ask", "oss.aliyuncs.com": "allow" } });
		expect(actionOf(policy, policy.cwd, "bash", CURL)).toBe("allow");
	});

	it("labels the egress floor for the dialog and the review log", () => {
		const { policy } = setup({ "*": "allow", path: { "*": "allow" }, bash: { "*": "allow" }, network: { "*": "ask" } });
		const decision = evaluate(extract("bash", CURL, policy.cwd, { callId: "t" }), policy);
		expect(decision.floors).toContain("network_egress");
	});

	it("names hosts for MCP-style tools through their url parameter", () => {
		const { policy } = setup({ "*": "allow", network: { "internal.corp": "deny" } });
		expect(actionOf(policy, policy.cwd, "webfetch", { url: "https://internal.corp/api" })).toBe("deny");
	});

	it("is allow-by-default in the shipped config, so nothing changes for existing users", () => {
		const { policy } = setup({ "*": "allow", path: { "*": "allow" }, bash: { "*": "allow" } });
		expect(actionOf(policy, policy.cwd, "bash", CURL)).toBe("allow");
	});

	it("floors every host, but lets the surface's own default answer it", () => {
		// `"*": "ask"` is the shipped config's shape, and an unruled host fact would otherwise fall through
		// to it — a prompt for every host, from a rule nobody wrote about hosts. The floor is still raised
		// (a host really is being reached, and the review log must say so); what answers it is the surface's
		// own documented `allow`, and nothing else.
		const { policy } = setup({ "*": "ask", read: "allow", path: { "*": "allow" }, bash: { "*": "allow" } });
		const decision = evaluate(extract("bash", CURL, policy.cwd, { callId: "t" }), policy);
		expect(decision.floors).toContain("network_egress");
		expect(decision.stages.find((s) => s.stage === "network")!.action).toBe("allow");
	});

	it("does not let a command grant answer the egress floor of an opted-in config", () => {
		// The asymmetry that makes the surface a control: naming `network` at all is opting in, and then
		// only a rule *about hosts* can answer the floor — `"*": "allow"` cannot.
		const { policy } = setup({ "*": "allow", path: { "*": "allow" }, bash: { "*": "allow" }, network: { "github.com": "allow" } });
		expect(actionOf(policy, policy.cwd, "bash", CURL)).toBe("ask");
	});
});

describe("a gate.deny entry reaches the matcher", () => {
	it("checks every surface, host and path spelling of a call", () => {
		fixture = makeFixture();
		writeGlobalConfig(fixture, {
			gate: {
				enabled: true,
				permission: { "*": "allow", path: { "*": "allow" }, bash: { "*": "allow" } },
				deny: [{ pattern: "oss.aliyuncs.com" }],
			},
		});
		clearPolicyCache();
		const policy = loadPolicy(fixture.cwd, true, fixture.agentDir);
		expect(policy.locked).toEqual([{ surface: "*", pattern: "oss.aliyuncs.com", action: "deny", scope: "global", origin: "policy" }]);
		const facts = extract("bash", { command: "curl https://oss.aliyuncs.com/x" }, policy.cwd, { callId: "t" });
		expect(matchLockedRule(facts, policy)?.value).toBe("oss.aliyuncs.com");
	});

	it("a project file can add one, and only a trusted cwd reads it", () => {
		fixture = makeFixture();
		writeGlobalConfig(fixture, gateDoc({ "*": "allow" }));
		writeProjectConfig(fixture, { gate: { enabled: true, permission: { "*": "allow" }, deny: [{ pattern: "evil.test" }] } });
		clearPolicyCache();
		expect(loadPolicy(fixture.cwd, true, fixture.agentDir).locked.map((r) => r.pattern)).toEqual(["evil.test"]);
		clearPolicyCache();
		expect(loadPolicy(fixture.cwd, false, fixture.agentDir).locked).toEqual([]);
	});

	// Concatenated, never layered: the ladder can be re-decided by a later file, and a guard that a
	// checked-out project file could switch off is a guard the repository the agent is standing in owns.
	it("is concatenated, so a project file can add an entry but never delete a global one", () => {
		fixture = makeFixture();
		writeGlobalConfig(fixture, { gate: { enabled: true, permission: { "*": "allow" }, deny: [{ pattern: "global.test" }] } });
		writeProjectConfig(fixture, { gate: { enabled: true, permission: { "*": "allow" }, deny: [{ pattern: "project.test" }] } });
		clearPolicyCache();
		expect(loadPolicy(fixture.cwd, true, fixture.agentDir).locked.map((rule) => rule.pattern)).toEqual(["global.test", "project.test"]);
	});
});

describe("a regex deny rule reaches a shell segment", () => {
	it("fires on one segment whatever pipes its source contains", () => {
		const { policy, cwd } = setup({ "*": "ask", bash: { "*": "ask", "re:(find|du) (/|~) ": "deny" } });
		expect(actionOf(policy, cwd, "bash", { command: "find / -name x" })).toBe("deny");
		expect(actionOf(policy, cwd, "bash", { command: "du ~ -s" })).toBe("deny");
		expect(actionOf(policy, cwd, "bash", { command: "grep -rn x src/" })).toBe("ask");
	});
});

describe("a wildcard argument is a statement about its directory", () => {
	// The hole a command glob cannot cover: `du -sh /*` never spells the root as `/`, so only the
	// location rules can say "not the whole filesystem" for every command that tries it.
	it("answers a `/` rule with a call that named only /*", () => {
		const { policy, cwd } = setup({ "*": "ask", bash: { "*": "ask" }, path: { "*": "allow", "/": "deny", "/build": "deny" } });
		expect(actionOf(policy, cwd, "bash", { command: "du -sh /*" })).toBe("deny");
		expect(actionOf(policy, cwd, "bash", { command: "ls /*" })).toBe("deny");
		// `/build/*` is not the spelling `/build`, and no glob in a rule can say "this directory, with or
		// without a wildcard tail" — the parent spelling is what closes the `/build` rule on it.
		expect(actionOf(policy, cwd, "bash", { command: "rm -rf /build/*" })).toBe("deny");
		expect(actionOf(policy, cwd, "read", { path: "/build/generated.cc" })).not.toBe("deny");
		expect(actionOf(policy, cwd, "bash", { command: "du -sh /home/me/cache" })).toBe("ask");
		expect(actionOf(policy, cwd, "bash", { command: "ls src/*" })).toBe("ask");
	});
});

describe("a gate.deny entry that names an unknown surface is visible, not silent", () => {
	function withDeny(deny: unknown, permission: unknown = { "*": "allow" }) {
		fixture = makeFixture();
		writeGlobalConfig(fixture, { gate: { ...gateDoc(permission).gate, deny } });
		clearPolicyCache();
		return loadPolicy(fixture.cwd, true, fixture.agentDir);
	}

	it("warns when the surface matches nothing the gate knows", () => {
		const policy = withDeny([{ surface: "netowrk", pattern: "aliyuncs.com" }]);
		expect(policy.errors.join(" ")).toContain("netowrk");
	});

	it("stays quiet for the cross-cutting surfaces, the tool wildcard and a real tool name", () => {
		expect(withDeny([{ surface: "path", pattern: "*/secrets/*" }]).errors.join(" ")).not.toContain("names surface");
		expect(withDeny([{ surface: "network", pattern: "aliyuncs.com" }]).errors.join(" ")).not.toContain("names surface");
		expect(withDeny([{ pattern: "aliyuncs.com" }]).errors.join(" ")).not.toContain("names surface");
		const withTool = withDeny([{ surface: "webfetch", pattern: "aliyuncs.com" }], { "*": "allow", webfetch: "ask" });
		expect(withTool.errors.join(" ")).not.toContain("names surface");
	});
});
