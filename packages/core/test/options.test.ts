// Each test expects what the core docs' "Deferred tools" and "Images" say of a runtime's retry and size options.

import { describe, expect, it } from "vite-plus/test";

import { backoffOption, countOption, MAX_TIMEOUT_MS, msOption, REPLY_RETRY, replyRetryOption } from "../src/index.ts";

describe("a runtime's option of milliseconds, counts and backoffs", () => {
  it("takes the default when it is left out, and refuses a value out of range, naming it", () => {
    expect(msOption("waitMs", undefined, 10)).toBe(10);
    expect(msOption("waitMs", 0, 10)).toBe(0);
    expect(() => msOption("waitMs", -1, 10)).toThrow(/`waitMs`/);
    expect(() => msOption("waitMs", MAX_TIMEOUT_MS + 1, 10)).toThrow(/`waitMs`/);
    expect(() => msOption("waitMs", Number.NaN, 10)).toThrow(/`waitMs`/);
    expect(countOption("tries", undefined, 4, 1)).toBe(4);
    expect(() => countOption("tries", 1.5, 4, 1)).toThrow(/`tries`/);
    expect(() => countOption("tries", 0, 4, 1)).toThrow(/`tries`/);
  });

  it("gives each field of a backoff over its default, a maxMs left out at least firstMs", () => {
    const defaults = { firstMs: 200, maxMs: 2_000 };
    expect(backoffOption("retry", undefined, defaults)).toEqual(defaults);
    expect(backoffOption("retry", { maxMs: 500 }, defaults)).toEqual({ firstMs: 200, maxMs: 500 });
    expect(backoffOption("retry", { firstMs: 5_000 }, defaults)).toEqual({ firstMs: 5_000, maxMs: 5_000 });
    expect(() => backoffOption("retry", { firstMs: 500, maxMs: 100 }, defaults)).toThrow(/`retry.maxMs`/);
  });

  it("refuses a firstMs of 0, so a retry never runs in a tight loop", () => {
    expect(backoffOption("retry", { firstMs: 1 }, { firstMs: 200, maxMs: 2_000 })).toEqual({
      firstMs: 1,
      maxMs: 2_000,
    });
    expect(() => backoffOption("retry", { firstMs: 0 }, { firstMs: 200, maxMs: 2_000 })).toThrow(/`retry.firstMs`/);
  });
});

describe("replyRetry", () => {
  it("defaults to 1 s up to 5 min, for a day, and takes Infinity as never giving up", () => {
    expect(replyRetryOption(undefined)).toEqual(REPLY_RETRY);
    expect(REPLY_RETRY).toEqual({ firstMs: 1_000, maxMs: 300_000, giveUpMs: 86_400_000 });
    expect(replyRetryOption({ giveUpMs: Number.POSITIVE_INFINITY }).giveUpMs).toBe(Number.POSITIVE_INFINITY);
    expect(() => replyRetryOption({ giveUpMs: -1 })).toThrow(/`replyRetry.giveUpMs`/);
    expect(() => replyRetryOption({ firstMs: -1 })).toThrow(/`replyRetry.firstMs`/);
    expect(() => replyRetryOption({ firstMs: 0 })).toThrow(/`replyRetry.firstMs`/);
  });
});
