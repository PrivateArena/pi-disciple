/**
 * The pool's arithmetic: who may start next, and with what window. The wave is real `setImmediate` timing —
 * every admission is synchronous until the flush, exactly as the harness's batch dispatch delivers it.
 */

import { afterEach, describe, expect, it } from "vitest";
import { admitChild, releaseShare, resetPool, reservedTokens, type PoolLimits } from "../context-pool.ts";
import { claimGuard, releaseGuard, RUN_GUARD_KEY } from "../run-guard.ts";

const OFF: PoolLimits = { enabled: true, maxConcurrent: 8, poolTokens: 0, minChildTokens: 16384 };
const POOL_500K: PoolLimits = { enabled: true, maxConcurrent: 8, poolTokens: 500_000, minChildTokens: 16384 };

const settle = (n: number, window = 1_000_000) => admitChild({ callId: `c${n}`, writable: false, modelWindow: window }, POOL_500K);

afterEach(() => {
	resetPool();
	delete (globalThis as Record<symbol, unknown>)[RUN_GUARD_KEY];
});

describe("the context pool", () => {
	it("splits the pool equally across the children of one message", async () => {
		// Both claims are synchronous; the flush sees the whole wave before either resolves.
		const first = settle(1);
		const second = settle(2);
		expect(await first).toBe(250_000);
		expect(await second).toBe(250_000);
		expect(reservedTokens()).toBe(500_000);
	});

	it("passes the surplus a small window cannot spend to the child behind it", async () => {
		const small = admitChild({ callId: "s", writable: false, modelWindow: 100_000 }, POOL_500K);
		const big = admitChild({ callId: "b", writable: false, modelWindow: 1_000_000 }, POOL_500K);
		// 500k/2 = 250k, capped to the 100k window; the second child gets the whole remainder.
		expect(await small).toBe(100_000);
		expect(await big).toBe(400_000);
	});

	it("reserves nothing and caps nothing when there is no pool", async () => {
		expect(await admitChild({ callId: "a", writable: false, modelWindow: 1_000_000 }, OFF)).toBeUndefined();
		expect(reservedTokens()).toBe(0);
	});

	it("lets a late child have only what the running ones left", async () => {
		const wave = await settle(1);
		expect(wave).toBe(500_000); // sole child of its wave: capped by the model's own window, the whole pool reserved
		// That reservation is held until `releaseShare`, so the next message's child finds nothing free —
		// refused under its minimum, not started on zero.
		await expect(settle(2)).rejects.toThrow(/context pool has 0 of 500000 tokens free/);
		releaseShare("c1");
		expect(await settle(3)).toBe(500_000); // and the pool answers again the moment it is given back
	});

	it("refuses a child whose share falls under the minimum, and keeps the pool for the others", async () => {
		const tiny = admitChild({ callId: "tiny", writable: false, modelWindow: 1_000_000 }, { ...POOL_500K, poolTokens: 10_000, minChildTokens: 16_384 });
		await expect(tiny).rejects.toThrow(/context pool has 10000 of 10000 tokens free/);
		// A refusal spends nothing: the next child of the same size asks the same pool and gets the same refusal.
		expect(reservedTokens()).toBe(0);
	});

	it("gives back the reservation on release", async () => {
		const share = await settle(1);
		expect(share).toBe(500_000);
		releaseShare("c1");
		expect(reservedTokens()).toBe(0);
		const next = await settle(2);
		expect(next).toBe(500_000);
		releaseShare("c1"); // twice is a no-op, not a negative
	});
});

describe("the admission rules of a wave", () => {
	it("refuses the call past the cap, and admits the ones inside it", async () => {
		const limits: PoolLimits = { ...POOL_500K, poolTokens: 0, maxConcurrent: 2 };
		const a = admitChild({ callId: "a", writable: false, modelWindow: 1_000_000 }, limits);
		const b = admitChild({ callId: "b", writable: false, modelWindow: 1_000_000 }, limits);
		const c = admitChild({ callId: "c", writable: false, modelWindow: 1_000_000 }, limits);
		await expect(a).resolves.toBeUndefined();
		await expect(b).resolves.toBeUndefined();
		await expect(c).rejects.toThrow(/at most 2 children at a time/);
	});

	it("admits readers beside a writable child, but never a second writable", async () => {
		const limits: PoolLimits = { ...POOL_500K, poolTokens: 0, maxConcurrent: 4 };
		const writer = admitChild({ callId: "w", writable: true, modelWindow: 1_000_000 }, limits);
		const reader = admitChild({ callId: "r", writable: false, modelWindow: 1_000_000 }, limits);
		const second = admitChild({ callId: "w2", writable: true, modelWindow: 1_000_000 }, limits);
		await expect(writer).resolves.toBeUndefined(); // poolTokens 0: admitted, but with the model's own window
		await expect(reader).resolves.toBeUndefined();
		await expect(second).rejects.toThrow(/one writable child at a time/);
	});

	it("refuses a writable child while one is already running", async () => {
		claimGuard({ callId: "running", role: "general-purpose", writable: true, startedAt: Date.now(), abort: () => undefined }, 3);
		const limits: PoolLimits = { ...POOL_500K, poolTokens: 0 };
		await expect(admitChild({ callId: "x", writable: true, modelWindow: 1_000_000 }, limits)).rejects.toThrow(/one writable child at a time/);
		await expect(admitChild({ callId: "y", writable: false, modelWindow: 1_000_000 }, limits)).resolves.toBeUndefined();
		releaseGuard("running");
	});

	it("counts a child already running against the cap", async () => {
		claimGuard({ callId: "running", role: "explore", startedAt: Date.now(), abort: () => undefined }, 2);
		const limits: PoolLimits = { ...POOL_500K, poolTokens: 0, maxConcurrent: 2 };
		const a = admitChild({ callId: "a", writable: false, modelWindow: 1_000_000 }, limits);
		const b = admitChild({ callId: "b", writable: false, modelWindow: 1_000_000 }, limits);
		await expect(a).resolves.toBeUndefined();
		await expect(b).rejects.toThrow(/at most 2 children at a time/);
		releaseGuard("running");
	});

	it("drops a claim whose call aborts before the flush", async () => {
		const controller = new AbortController();
		const aborted = admitChild({ callId: "a", writable: false, modelWindow: 1_000_000, signal: controller.signal }, OFF);
		controller.abort();
		await expect(aborted).rejects.toThrow(/aborted before the child could start/);
		// The aborted claim is gone from the wave: the flush of the next one settles alone.
		await expect(admitChild({ callId: "b", writable: false, modelWindow: 1_000_000 }, OFF)).resolves.toBeUndefined();
	});
});
