import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { PREFIX, reclaimSandboxes, sandboxBase } from "./sandbox-folders.ts";
import { tempDir } from "./temp-sandbox.ts";

/**
 * The rule `temp-sandbox.ts` exists to make possible: a test asks for a folder and never arranges its
 * own disposal, and never decides where on disk the ask lands. The scan is the enforcement — a
 * hand-rolled folder in a new test file is RAM until the reboot, and it is invisible in review.
 *
 * The scan covers the two `__tests__` folders only, so that every file it reads is one whose folder is
 * a fixture. Production code legitimately knows the OS temp dir (`transcript/turn-log.ts` defaults the
 * run-log directory to it), and `verification/*.mjs` are hand-run live probes.
 */

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SCOPES = ["pi-gate/__tests__", "pi-subagent/__tests__"];

/** Every TypeScript file of the two test folders, helpers like `fixture.ts` included. */
function testTreeFiles(): string[] {
	return SCOPES.flatMap((scope) =>
		readdirSync(join(repoRoot, scope))
			.filter((name) => name.endsWith(".ts"))
			.map((name) => join(repoRoot, scope, name)),
	);
}

describe("the temp-dir rule", () => {
	const files = testTreeFiles();

	it("finds the suites it is meant to police", () => {
		expect(files.length).toBeGreaterThan(20);
	});

	it("lets no test make a directory outside the sandbox", () => {
		const offenders = files
			.filter((file) => {
				const text = readFileSync(file, "utf8");
				return /mkdtempSync\s*\(/.test(text) || /tmpdir\s*\(\s*\)/.test(text);
			})
			.map((file) => file.slice(repoRoot.length + 1));
		expect(offenders).toEqual([]);
	});
});

describe("tempDir", () => {
	it("hands out a fresh empty folder, unique per call", () => {
		const first = tempDir("rule-a-");
		const second = tempDir("rule-b-");

		expect(first).not.toBe(second);
		expect(readdirSync(first)).toEqual([]);
	});

	it("nests every folder of a file in one sandbox root", () => {
		const one = tempDir("root-a-");
		const two = tempDir("root-b-");

		// One removal at the end of the file, because one path owns them all.
		expect(dirname(one)).toBe(dirname(two));
	});
});

describe("reclaimSandboxes", () => {
	// A pid nothing can be using, checked rather than assumed: `kill -0` answers from the real table.
	const deadPid = (() => {
		for (let pid = 99_999; pid > 9_999; pid--) {
			try {
				process.kill(pid, 0);
			} catch {
				return pid;
			}
		}
		return 0;
	})();

	const stub = (owner: number): string => {
		const dir = join(sandboxBase(), `${PREFIX}${owner}-stub`);
		mkdirSync(dir, { recursive: true });
		return dir;
	};

	it("takes the folder of a process that is gone", () => {
		expect(deadPid).toBeGreaterThan(0);
		const stale = stub(deadPid);

		expect(reclaimSandboxes()).toBeGreaterThan(0);
		expect(existsSync(stale)).toBe(false);
	});

	it("leaves a live owner's folder, and anything this suite did not name", () => {
		const running = stub(process.pid);
		const foreign = join(sandboxBase(), "not-a-sandbox");
		mkdirSync(foreign, { recursive: true });

		reclaimSandboxes();

		expect(existsSync(running)).toBe(true);
		expect(existsSync(foreign)).toBe(true);
		for (const dir of [running, foreign]) rmSync(dir, { recursive: true, force: true });
	});

	it("takes a folder whose owner says the run is over, though it is still alive", () => {
		// pid 1 is the definition of a live process, so the owner argument is what removes this one —
		// which is how the teardown collects a run's own folders without guessing at pids.
		const finished = stub(1);

		expect(reclaimSandboxes(1)).toBeGreaterThan(0);
		expect(existsSync(finished)).toBe(false);
	});
});
