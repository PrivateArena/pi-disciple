import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { CreateAgentSessionOptions } from "@earendil-works/pi-coding-agent";
import type { AgentToolCallOutcome } from "@earendil-works/pi-agent-core";
import { buildShims, createQueue, FORBIDDEN_CHILD_TOOLS, isDeniedByLimit, withBashTimeout, PI_BASH_MAX_TIMEOUT_SECONDS } from "../shims.ts";
import { DEFAULT_LIMITS } from "../config-file.ts";
import { ROLES, applyRoleConfig } from "../roles.ts";
import type { ShimHost } from "../shims.ts";

const tool = (name: string, extra: Partial<AgentTool> = {}): AgentTool =>
	({
		name,
		label: name,
		description: `the ${name} tool`,
		parameters: { type: "object", properties: { path: { type: "string" } } },
		execute: async () => ({ content: [{ type: "text", text: name }], details: undefined }),
		...extra,
	}) as unknown as AgentTool;

const parentTools = [tool("read"), tool("write"), tool("bash"), tool("edit"), tool("grep"), tool("subagent"), tool("codemode")];

function outcome(text: string, isError = false): AgentToolCallOutcome {
	return { toolCall: { type: "toolCall", id: "x", name: "read", arguments: {} }, result: { content: [{ type: "text", text }], details: undefined }, isError } as unknown as AgentToolCallOutcome;
}

afterEach(() => vi.useRealTimers());

describe("buildShims", () => {
	it("copies name, description and parameter schema verbatim", () => {
		const host: ShimHost = { parentCallId: "P", executeTool: async () => outcome("ok") };
		const shims = buildShims(parentTools, ROLES["general-purpose"], host);
		const read = shims.find((shim) => shim.name === "read");
		expect(read?.description).toBe("the read tool");
		expect(read?.parameters).toBe(parentTools[0]?.parameters);
		expect(read?.executionMode).toBe("sequential");
	});

	it("never exposes a nested delegation or escape hatch", () => {
		const host: ShimHost = { parentCallId: "P", executeTool: async () => outcome("ok") };
		const names = buildShims(parentTools, ROLES["general-purpose"], host).map((shim) => shim.name);
		for (const forbidden of FORBIDDEN_CHILD_TOOLS) expect(names).not.toContain(forbidden);
		expect(isDeniedByLimit("subagent")).toBe(true);
	});

	it("restricts a read-only role to its declared tools", () => {
		const host: ShimHost = { parentCallId: "P", executeTool: async () => outcome("ok") };
		const names = buildShims(parentTools, ROLES.explore, host).map((shim) => shim.name).sort();
		expect(names).toEqual(["bash", "grep", "read"]);
	});

	it("builds the shims a config-defined role asked for, and only those", () => {
		const host: ShimHost = { parentCallId: "P", executeTool: async () => outcome("ok") };
		const roles = applyRoleConfig({ auditor: { tools: ["read", "grep", "subagent"] }, wildcard: { tools: ["*"] } });
		expect(buildShims(parentTools, roles.roles.auditor!, host).map((shim) => shim.name).sort()).toEqual(["grep", "read"]);
		// A config role may ask for "*", which still cannot reach an escape hatch.
		const wide = buildShims(parentTools, roles.roles.wildcard!, host).map((shim) => shim.name);
		for (const forbidden of FORBIDDEN_CHILD_TOOLS) expect(wide).not.toContain(forbidden);
	});

	it("builds the shims a config-defined role asked for, and only those", () => {
		const host: ShimHost = { parentCallId: "P", executeTool: async () => outcome("ok") };
		const roles = applyRoleConfig({ auditor: { tools: ["read", "grep", "subagent"] }, wide: { tools: ["*"] } });
		// The forbidden name in the list is stripped, so a config role cannot hand the child a second subagent.
		expect(buildShims(parentTools, roles.roles.auditor!, host).map((shim) => shim.name).sort()).toEqual(["grep", "read"]);
		// A config role may ask for "*", which still stops at the escape hatches.
		const wide = buildShims(parentTools, roles.roles.wide!, host).map((shim) => shim.name);
		for (const forbidden of FORBIDDEN_CHILD_TOOLS) expect(wide).not.toContain(forbidden);
		expect(wide).toContain("write");
	});

	it("throws rather than handing the child the real built-ins (FM-1)", () => {
		const host: ShimHost = { parentCallId: "P", executeTool: async () => outcome("ok") };
		expect(() => buildShims([tool("subagent")], ROLES.explore, host)).toThrow(/no tools/);
	});

	it("forwards the tool call to the parent pipeline and keeps the denial reason", async () => {
		const executeTool = vi.fn(async () => outcome('[gate] Blocked by the user: rm -rf build. Do not retry it.', true));
		const host: ShimHost = { parentCallId: "P", executeTool };
		const shim = buildShims(parentTools, ROLES.explore, host).find((s) => s.name === "bash")!;
		const result = await shim.execute("child-id", { command: "rm -rf build" }, undefined, undefined, {} as never);
		expect(executeTool).toHaveBeenCalledWith("bash", { command: "rm -rf build" }, expect.objectContaining({}));
		expect(result.isError).toBe(true);
		expect((result.content[0] as { text?: string })?.text).toMatch(/\[gate\] Blocked by the user/);
	});

	it("counts every nested call it forwards, for the caller's ceiling", async () => {
		const seen: string[] = [];
		const host: ShimHost = { parentCallId: "P", executeTool: async () => outcome("ok"), onNestedCall: (name) => seen.push(name) };
		const shims = buildShims(parentTools, ROLES.explore, host);
		await shims[0]!.execute("c", {}, undefined, undefined, {} as never);
		await shims[1]!.execute("c", {}, undefined, undefined, {} as never);
		expect(seen).toEqual(["read", "bash"]);
	});
});

describe("createQueue", () => {
	it("serialises concurrent tool executions in submission order", async () => {
		const events: string[] = [];
		const queue = createQueue();
		const slow = (label: string, ms: number) => queue(async () => {
			events.push(`start ${label}`);
			await new Promise((resolve) => setTimeout(resolve, ms));
			events.push(`end ${label}`);
			return label;
		});
		const results = await Promise.all([slow("a", 20), slow("b", 1), slow("c", 5)]);
		expect(results).toEqual(["a", "b", "c"]);
		expect(events).toEqual(["start a", "end a", "start b", "end b", "start c", "end c"]);
	});

	it("keeps the queue alive after a rejection", async () => {
		const queue = createQueue();
		await expect(queue(async () => { throw new Error("nope"); })).rejects.toThrow("nope");
		await expect(queue(async () => "still working")).resolves.toBe("still working");
	});
});

describe("withBashTimeout", () => {
	const limits = { ...DEFAULT_LIMITS, bashTimeoutSeconds: 120 };

	it("stamps the configured default onto a bash call that has none", () => {
		expect(withBashTimeout("bash", { command: "sleep 999" }, limits)).toEqual({ command: "sleep 999", timeout: 120 });
	});

	it("keeps a smaller explicit timeout", () => {
		expect(withBashTimeout("bash", { command: "x", timeout: 5 }, limits)).toEqual({ command: "x", timeout: 5 });
	});

	it("caps a bigger or unusable explicit timeout to the configured one", () => {
		expect(withBashTimeout("bash", { command: "x", timeout: 86_400 }, limits)).toEqual({ command: "x", timeout: 120 });
		expect(withBashTimeout("bash", { command: "x", timeout: 0 }, limits)).toEqual({ command: "x", timeout: 120 });
		expect(withBashTimeout("bash", { command: "x", timeout: "2m" }, limits)).toEqual({ command: "x", timeout: 120 });
	});

	it("passes everything through when the knob is 0 (the old infinite behaviour) or unnamed", () => {
		expect(withBashTimeout("bash", { command: "x" }, DEFAULT_LIMITS)).toEqual({ command: "x" });
		expect(withBashTimeout("bash", { command: "x" }, undefined)).toEqual({ command: "x" });
	});

	it("touches no other tool and no non-object args, and never mutates the caller's object", () => {
		expect(withBashTimeout("read", { timeout: 1 }, limits)).toEqual({ timeout: 1 });
		const args = { command: "x" };
		withBashTimeout("bash", args, limits);
		expect(args).toEqual({ command: "x" });
		expect(withBashTimeout("bash", null, limits)).toBeNull();
	});

	it("never stamps a timeout pi itself would reject", () => {
		const huge = { ...DEFAULT_LIMITS, bashTimeoutSeconds: PI_BASH_MAX_TIMEOUT_SECONDS * 10 };
		const stamped = withBashTimeout("bash", { command: "x" }, huge) as { timeout: number };
		expect(stamped.timeout).toBe(PI_BASH_MAX_TIMEOUT_SECONDS);
	});

	it("a shim built with limits forwards the stamped args to the parent pipeline", async () => {
		const executeTool = vi.fn(async () => outcome("ok"));
		const host: ShimHost = { parentCallId: "P", executeTool };
		const shim = buildShims(parentTools, ROLES.explore, host, limits).find((s) => s.name === "bash")!;
		await shim.execute("child-id", { command: "python3 -c 'import time; time.sleep(1e9)'" }, undefined, undefined, {} as never);
		expect(executeTool).toHaveBeenCalledWith("bash", { command: "python3 -c 'import time; time.sleep(1e9)'", timeout: 120 }, expect.objectContaining({}));
	});
});

describe("child options", () => {
	it("lists every shim name in the tool allowlist", () => {
		const host: ShimHost = { parentCallId: "P", executeTool: async () => outcome("ok") };
		const shims = buildShims(parentTools, ROLES["general-purpose"], host);
		const options: CreateAgentSessionOptions = { tools: shims.map((shim) => shim.name), customTools: shims };
		expect(options.tools).toEqual(["read", "write", "bash", "edit", "grep"]);
		expect(options.customTools).toHaveLength(shims.length);
	});
});
