// Each test expects what the core docs' "Deferred tools" and "Images" say of a runtime's retry and size options.

import { describe, expect, it } from "vite-plus/test";

import { assertOneOf, backoffOption, countOption, MAX_TIMEOUT_MS, msOption, replyRetryOption } from "../src/index.ts";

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

  it("gives each field of a backoff over its default, a maxMs left out at least firstMs, and refuses a firstMs of 0", () => {
    const defaults = { firstMs: 200, maxMs: 2_000 };
    expect(backoffOption("retry", undefined, defaults)).toEqual(defaults);
    expect(backoffOption("retry", { maxMs: 500 }, defaults)).toEqual({ firstMs: 200, maxMs: 500 });
    expect(backoffOption("retry", { firstMs: 5_000 }, defaults)).toEqual({ firstMs: 5_000, maxMs: 5_000 });
    expect(() => backoffOption("retry", { firstMs: 500, maxMs: 100 }, defaults)).toThrow(/`retry.maxMs`/);
    expect(() => backoffOption("retry", { firstMs: 0 }, defaults)).toThrow(/`retry.firstMs`/);
  });
});

describe("a static value and its resolver", () => {
  it("takes exactly one of the two, whatever its value", () => {
    interface Options {
      ports?: unknown;
      portsFor?: unknown;
    }
    const check = (options: Options) => () => assertOneOf(options, "ports", "portsFor");
    expect(check({ ports: null })).not.toThrow();
    expect(check({ ports: undefined, portsFor: () => ({}) })).not.toThrow();
    expect(check({})).toThrow(new TypeError("Pass exactly one of `ports` and `portsFor`"));
    expect(check({ ports: {}, portsFor: () => ({}) })).toThrow(TypeError);
  });
});

describe("replyRetry", () => {
  it("defaults to 1 s up to 5 min, for a day, and takes Infinity as never giving up", () => {
    expect(replyRetryOption(undefined)).toEqual({ firstMs: 1_000, maxMs: 300_000, giveUpMs: 86_400_000 });
    expect(replyRetryOption({ giveUpMs: Number.POSITIVE_INFINITY }).giveUpMs).toBe(Number.POSITIVE_INFINITY);
    expect(() => replyRetryOption({ giveUpMs: -1 })).toThrow(/`replyRetry.giveUpMs`/);
    expect(() => replyRetryOption({ firstMs: 0 })).toThrow(/`replyRetry.firstMs`/);
  });
});
