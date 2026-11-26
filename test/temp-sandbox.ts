import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterAll } from "vitest";
import { makeSandbox, reclaimSandboxes } from "./sandbox-folders.ts";

/**
 * The one place a test is allowed to make a directory on disk — the sibling of `../vsix-amulet2/test/temp-sandbox.ts`,
 * kept in step with it on purpose: the two repos are one suite loaded by one `pi`, and a sandbox is named the same
 * way in both, so either run reclaims what the other left.
 *
 * A test that reads `config.json` or writes a transcript needs a *real* folder — a mock cannot prove what the
 * loaders would actually read — and `/tmp` on the development machine is a ramdisk, so every folder a test forgets
 * is RAM until the next reboot. Three layers of disposal, because one is not enough:
 *
 * 1. **one sandbox root per test file**, made on first use, every helper directory a child of it, and the root
 *    released when that file ends (`afterAll`). This is what frees the space *during* a run, and it is the only
 *    hook a worker is guaranteed to reach. The leakers it replaced were helpers that made a folder per test and
 *    left deleting to nobody — `input()` in `child.test.ts` alone had left 900+ of them.
 * 2. **`process.on("exit")`**, which under vitest is a formality (measured: a run made 13 roots, released 13,
 *    swept 0 — the pool terminates a worker rather than letting it exit) but is real disposal for anything that
 *    runs under plain node, and a second removal of a root a late writer recreated.
 * 3. **`reclaimSandboxes()`** at the start of a run and, through `globalSetup`, at the end of one — the folders
 *    this suite named whose owner is gone, plus its own once its workers are. `pi-gate`'s guard log is the case
 *    that needs it: it appends to a directory it resolved earlier, so it `mkdir -p`s a fixture (and the released
 *    root above it) back into existence after the file that owned them both is finished.
 *
 * `PI_TEST_TMP` relocates the whole thing to a disk-backed folder; see `./sandbox-folders.ts` for the naming.
 * A suite may still `rmSync` its own folder in `afterEach` — that frees the space earlier — but it cannot be the
 * only disposal, which is why making the folder is not the test's job either.
 */

/** Process-wide registry key: one worker runs several test files. */
const OWED_KEY = "piDiscipleTestSandboxes";

/** The sandbox of the file that imported this module, made on first use. */
let ownRoot: string | undefined;

/** A run reclaims once, not once per file. */
let reclaimed = false;

/** The roots this process has made — every file a worker ran, so the exit sweep sees them all. */
function owedRoots(): Set<string> {
	const holder = globalThis as unknown as Record<string, Set<string> | undefined>;
	const existing = holder[OWED_KEY];
	if (existing) return existing;
	const roots = new Set<string>();
	holder[OWED_KEY] = roots;
	process.once("exit", () => {
		for (const root of [...roots]) {
			rmSync(root, { recursive: true, force: true });
		}
		roots.clear();
	});
	return roots;
}

function release(root: string): void {
	// No `delete` from the registry: the exit handler removes the root a second time, and `force: true` makes
	// removing a folder that is already gone free.
	rmSync(root, { recursive: true, force: true });
}

/** This file's sandbox, created on demand. The path is real, so nothing has to be `realpath`ed. */
function sandbox(): string {
	if (!ownRoot) {
		if (!reclaimed) {
			reclaimed = true;
			reclaimSandboxes();
		}
		ownRoot = makeSandbox();
		owedRoots().add(ownRoot);
	}
	return ownRoot;
}

/**
 * A fresh, empty directory belonging to this test file, named `<prefix><random>`, gone when the file ends —
 * so a test states what it needs and never what it owes.
 */
export function tempDir(prefix: string): string {
	return mkdtempSync(join(sandbox(), prefix));
}

try {
	afterAll(() => {
		if (ownRoot) release(ownRoot);
	});
} catch {
	// Imported outside a test-file collection context: the sweeps own this sandbox instead.
}
