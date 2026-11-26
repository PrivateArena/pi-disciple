import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * The throwaway folders of the live probes — the `verification/*.mjs` sibling of `../test/temp-sandbox.ts`,
 * which the unit suites use. The two stay separate because a probe runs under plain `node` and cannot
 * import a module that reaches for `vitest`; the two rules are the same:
 *
 * - every folder is a child of one per-process root, so the probe's footprint is one removal;
 * - the root goes on `exit`, which covers a probe that throws half-way through a `pi --mode rpc` run —
 *   until now these scripts made a folder per run and nobody deleted it;
 * - `PI_TEST_TMP` relocates them (the same variable as the unit suites, and as Amulet's), so the whole
 *   suite can be pointed at a disk-backed folder at once. `/tmp` is a ramdisk here.
 */

const made = [];
let ownRoot;

function root() {
	if (!ownRoot) {
		const base = process.env.PI_TEST_TMP || tmpdir();
		mkdirSync(base, { recursive: true });
		ownRoot = mkdtempSync(join(base, "pi-test-"));
		made.push(ownRoot);
		process.once("exit", () => {
			for (const dir of made) rmSync(dir, { recursive: true, force: true });
		});
	}
	return ownRoot;
}

/** A fresh folder for one fixture of this probe, removed when the probe ends. */
export function makeTemp(prefix) {
	return mkdtempSync(join(root(), prefix));
}
