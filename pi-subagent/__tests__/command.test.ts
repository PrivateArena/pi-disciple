/**
 * The `/subagentc` command wiring: the name the human types, the routing of its sections, and the
 * fact that the config actually reaches the editor text (the view itself is covered in
 * config-view.test.ts). A typo in the section name must answer, never open an empty editor.
 */

import { describe, expect, it } from "vitest";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { Model } from "@earendil-works/pi-ai";
import piSubagent from "../index.ts";
import { ROLES_SECTION_HEADER } from "../config-view.ts";
import { claimGuard, releaseGuard } from "../run.ts";
import { currentSessionBudget } from "../budget/session-budget.ts";
import { tempDir } from "../../test/temp-sandbox.ts";

const model = (provider: string, id: string, reasoning = true): Model<any> =>
	({ provider, id, name: id, reasoning, contextWindow: 200_000, maxTokens: 8_000 }) as unknown as Model<any>;

interface Stub {
	commands: Map<string, Command>;
	names: string[];
	edits: { title: string; body: string }[];
	notices: string[];
}

function stubPi(): Stub {
	const commands = new Map<string, Command>();
	const stub: Stub = { commands, names: [], edits: [], notices: [] };
	const pi = {
		registerTool: (tool: { name: string }) => void stub.names.push(tool.name),
		registerCommand: (name: string, command: Command) => void commands.set(name, command),
		on: () => () => undefined,
		getActiveTools: () => ["read", "bash", "subagent"],
		getAllTools: () => [{ name: "read" }, { name: "bash" }, { name: "subagent" }],
	} as unknown as ExtensionAPI;
	piSubagent(pi);
	return stub;
}

function fixture(config: Record<string, unknown>): { cwd: string; agentDir: string } {
	const root = tempDir("pi-sub-cmd-");
	const cwd = join(root, "repo");
	mkdirSync(join(root, "extensions", "pi-disciple"), { recursive: true });
	mkdirSync(cwd, { recursive: true });
	writeFileSync(join(root, "extensions", "pi-disciple", "config.json"), JSON.stringify(config), "utf8");
	process.env.PI_CODING_AGENT_DIR = root;
	return { cwd, agentDir: root };
}

function stubCtx(where: { cwd: string }, over: Record<string, unknown> = {}): ExtensionContext {
	return {
		cwd: where.cwd,
		isProjectTrusted: () => false,
		model: model("local", "qwen3.8-flash-next", false),
		thinkingLevel: "high",
		sessionManager: { getSessionDir: () => join(where.cwd, ".pi", "sessions", "s1") },
		modelRegistry: {
			getAll: () => [model("local", "qwen3.8-flash-next", false), model("kilo", "kilo-auto/free")],
			getAvailable: () => [model("kilo", "kilo-auto/free")],
		},
		ui: {
			editor: async (title: string, body?: string) => void editors.push({ title, body: body ?? "" }),
			notify: (text: string) => void notices.push(text),
		},
		...over,
	} as unknown as ExtensionContext;
}

const editors: { title: string; body: string }[] = [];
const notices: string[] = [];

type Command = { handler: (args: string, ctx: ExtensionContext) => Promise<void>; getArgumentCompletions?: (prefix: string) => { value: string }[] | null };

async function run(args: string, where: { cwd: string }, over?: Record<string, unknown>) {
	const stub = stubPi();
	await stub.commands.get("subagentc")?.handler(args, stubCtx(where, over));
	return { title: editors.at(-1)?.title ?? "", body: editors.at(-1)?.body ?? "" };
}

describe("/subagentc", () => {
	it("registers the command under the -c name and no longer as /subagents", () => {
		const stub = stubPi();
		expect([...stub.commands.keys()]).toEqual(["subagentc"]);
		expect(stub.names).toContain("subagent");
	});

	it("shows the whole config by default, naming the model and the file it came from", async () => {
		const where = fixture({ subagent: { model: "kilo/kilo-auto/free", maxTurns: 6 } });
		const { title, body } = await run("", where);
		expect(title).toBe("pi-subagent all");
		expect(body).toContain("child model: kilo/kilo-auto/free (pinned by subagent.model)");
		expect(body).toContain("maxTurns");
		expect(body).toContain(ROLES_SECTION_HEADER);
		expect(body).toContain(join(where.agentDir, "extensions", "pi-disciple", "config.json"));
	});

	it("routes each section to its own view", async () => {
		const where = fixture({ subagent: { model: "kilo/kilo-auto/free" } });
		expect((await run("model", where)).body).not.toContain("roles (built-ins");
		expect((await run("roles", where)).body).toContain("general-purpose");
		expect((await run("limits", where)).body).toContain("maxResultBytes");
	});

	it("answers a bad section name instead of opening an empty editor", async () => {
		const before = editors.length;
		const noticesBefore = notices.length;
		await run("nonsense", fixture({}));
		expect(editors.length).toBe(before);
		expect(notices[notices.length - 1]).toContain('unknown section "nonsense"');
		expect(notices.length).toBe(noticesBefore + 1);
	});

	it("keeps the running-child answer on /subagentc status", async () => {
		const where = fixture({});
		const noticesBefore = notices.length;
		claimGuard({ callId: "call-1", role: "review", startedAt: Date.now() - 5_000, abort: () => undefined });
		try {
			await run("status", where);
		} finally {
			releaseGuard("call-1");
		}
		expect(notices.length).toBe(noticesBefore + 1);
		expect(notices[notices.length - 1]).toContain("running: review for 5s (call call-1)");
		await run("status", where);
		expect(notices[notices.length - 1]).toContain("running: none");
	});

	it("completes the section names after the space", () => {
		const command = stubPi().commands.get("subagentc")!;
		expect(command.getArgumentCompletions?.("")?.map((item) => item.value)).toEqual(["all", "model", "limits", "roles", "status", "budget", "models"]);
		expect(command.getArgumentCompletions?.("mo")?.map((item) => item.value)).toEqual(["model", "models"]);
		expect(command.getArgumentCompletions?.("model ")).toBeNull();
	});

	it("shows the session budget on /subagentc budget, and forgets it on request", async () => {
		const where = fixture({});
		const session = currentSessionBudget();
		const noticesBefore = notices.length;
		await run("budget", where);
		expect(notices[notices.length - 1]).toContain("no session budget");
		expect(notices.length).toBe(noticesBefore + 1);
		const asked: { title: string; labels: string[] }[] = [];
		const over = {
			ui: {
				editor: async () => undefined,
				notify: (text: string) => void notices.push(text),
				select: async (title: string, labels: string[]) => {
					asked.push({ title, labels });
					return "Forget it — ask each run instead";
				},
			},
		};
		session.set({ turns: 200, minutes: 50 });
		try {
			await run("budget", where, over);
			expect(asked[0]?.title).toContain("+200 turns / +50 min");
			expect(asked[0]?.title).toContain("is granted this once, on its own base");
			expect(session.get()).toBeUndefined();
			expect(notices[notices.length - 1]).toContain("forgotten");
		} finally {
			session.clear();
		}
	});

	it("keeps the session budget when the human says so", async () => {
		const where = fixture({});
		const session = currentSessionBudget();
		session.set({ turns: 20, minutes: 5 });
		try {
			await run("budget", where, {
				ui: { editor: async () => undefined, notify: () => undefined, select: async () => "Keep it" },
			});
			expect(session.get()).toEqual({ turns: 20, minutes: 5 });
		} finally {
			session.clear();
		}
	});

	it("lists the models a pin may name", async () => {
		const where = fixture({ subagent: { model: "kilo/kilo-auto/free" } });
		const { title, body } = await run("models", where);
		expect(title).toBe("pi-subagent models");
		expect(body).toContain("kilo/kilo-auto/free");
		expect(body).toContain("pinned as subagent.model");
		expect(body).toContain("session model");
	});
});
