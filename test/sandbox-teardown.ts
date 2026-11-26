import { reclaimSandboxes } from "./sandbox-folders.ts";

/**
 * vitest's last word, in the process that started the run and after every worker is finished.
 *
 * A worker cannot have it: `afterAll` is the only hook it is guaranteed to reach, its `process.on("exit")` never
 * fires because the pool terminates it, and an extension may still be holding a path it resolved earlier — a
 * guard-log append that lands after its file ended re-creates the folder that file had already released. Those
 * folders are this run's own, so this is where they are collected: `reclaimSandboxes(process.pid)` takes what
 * this process named, and whatever a killed worker left behind (dead owner).
 */
export default async function sandboxTeardown(): Promise<() => void> {
	return () => {
		reclaimSandboxes(process.pid);
	};
}
