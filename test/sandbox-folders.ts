import { mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * Where a test sandbox lives and how it is recognised — the plain-node half of `./temp-sandbox.ts`, split out
 * because the run's teardown has to find the folders and may not import `vitest` to ask for the rule.
 *
 * A sandbox is named `pi-test-<pid>-<random>`, `<pid>` being the process that made it. The owner in the name is
 * what makes the reclaim below safe: it can prove a folder belongs to a run that no longer exists, and it never
 * has to guess from a timestamp or sweep anything it did not name.
 */

export const PREFIX = "pi-test-";

const SANDBOX_NAME = new RegExp(`^${PREFIX}(\\d+)-`);

/** The base the sandboxes hang off — `PI_TEST_TMP` when set (created on demand), the OS temp dir otherwise. */
export function sandboxBase(): string {
	const base = process.env.PI_TEST_TMP || tmpdir();
	mkdirSync(base, { recursive: true });
	return base;
}

/** Does this pid exist? EPERM means it exists and belongs to somebody else, which still counts as alive. */
function alive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

/**
 * Remove the sandboxes this suite made and nobody released: the ones whose owning process is gone, and — when a
 * caller names itself — the ones *it* made, because a run reaching its end means its own workers are finished.
 *
 * `owner` is what the teardown passes; a run's first call passes nothing, so it reclaims the litter of dead runs
 * while leaving a suite that is executing right now — this repo's or another checkout's — alone.
 */
export function reclaimSandboxes(owner?: number): number {
	const base = sandboxBase();
	let removed = 0;
	for (const name of readdirSync(base)) {
		const found = SANDBOX_NAME.exec(name);
		if (!found) continue;
		const pid = Number(found[1]);
		if (pid !== owner && alive(pid)) continue;
		rmSync(join(base, name), { recursive: true, force: true });
		removed++;
	}
	return removed;
}

/** A new sandbox folder in the base, named for the process that owns it. */
export function makeSandbox(): string {
	return mkdtempSync(join(sandboxBase(), `${PREFIX}${process.pid}-`));
}
