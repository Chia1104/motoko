// Each test expects what the core docs' "Session state" says.

import { describe, expect, expectTypeOf, it, vi } from "vite-plus/test";
import * as z from "zod";

import { changedState, defineState, toolState } from "../src/index.ts";
import type { StoredState } from "../src/index.ts";
import { readState } from "../src/state.ts";

const pages = defineState({ name: "pages", schema: z.object({ urls: z.array(z.string()) }), initial: { urls: [] } });

describe("defineState", () => {
  it.each(["", "1st", "__proto__", "found pages"])("refuses the name %j", (name) => {
    expect(() => defineState({ ...pages, name })).toThrow(TypeError);
  });

  it("refuses an `initial` that is not JSON or that the schema refuses", () => {
    expect(() => defineState({ name: "at", schema: z.date(), initial: new Date(0) })).toThrow("is not JSON");
    expect(() => defineState({ ...pages, initial: { urls: [1] } as never })).toThrow("its schema refuses: urls.0");
  });

  it("keeps an `initial` of its own that nobody changes", () => {
    const initial = { urls: ["a"] };
    const state = defineState({ ...pages, initial });
    initial.urls.push("b");
    expect(() => state.initial.urls.push("c")).toThrow(TypeError);
    expect(readState(undefined, state)).toEqual({ urls: ["a"] });
  });
});

describe("a state's value", () => {
  it("is what the schema makes of the stored one, and `initial` where none is stored", () => {
    const counted = defineState({
      name: "counted",
      schema: z.object({ from: z.string().transform(Number), step: z.number().default(1) }),
      initial: { from: "0" },
    });
    expect(readState(undefined, counted)).toEqual({ from: 0, step: 1 });
    expect(readState({ counted: { from: "7" } }, counted)).toEqual({ from: 7, step: 1 });
    // A change gives what the schema takes, which is stored as it was given.
    const change = () => ({ from: "8" });
    expect(changedState({}, [{ state: counted, change }])).toEqual({ counted: { from: "8" } });
  });

  it("is `initial` for a stored one the schema refuses, which is reported", () => {
    const refused: string[][] = [];
    const stored: StoredState = { pages: ["a"] };
    expect(readState(stored, pages, (...report) => refused.push(report))).toEqual({ urls: [] });
    expect(refused).toEqual([["pages", expect.stringContaining("expected object")]]);
  });

  it("is the caller's own, so changing it changes neither the stored one nor `initial`", () => {
    const stored: StoredState = { pages: { urls: ["a"] } };
    (readState(stored, pages) as { urls: string[] }).urls.push("b");
    (readState(undefined, pages) as { urls: string[] }).urls.push("b");
    expect(stored).toEqual({ pages: { urls: ["a"] } });
    expect(readState(undefined, pages)).toEqual({ urls: [] });
  });
});

describe("a call's changes", () => {
  it("are read by the call at once, in order, and handed over when it ends", async () => {
    const stored: StoredState = { pages: { urls: ["a"] } };
    const { state, end } = toolState(() => stored);
    state.update(pages, ({ urls }) => ({ urls: [...urls, "b"] }));
    state.update(pages, ({ urls }) => ({ urls: [...urls, "c"] }));
    const value = await state.get(pages);
    expectTypeOf(value).toEqualTypeOf<{ urls: string[] }>();
    expect(value).toEqual({ urls: ["a", "b", "c"] });
    // The newest value when the call ends, which another call may have changed.
    expect(changedState({ pages: { urls: ["z"] } }, end())).toEqual({ pages: { urls: ["z", "b", "c"] } });
    expect(() => state.update(pages, (now) => now)).toThrow("the call ended");
  });

  it.each([
    ["is not JSON", () => ({ urls: undefined })],
    ["its schema refuses", () => ({ urls: [1] })],
  ])("are refused for a value that %s", (reason, change) => {
    expect(() => changedState({}, [{ state: pages, change }])).toThrow(reason);
  });

  it("are refused for a `change` that is async, whose rejection nobody has to handle", async () => {
    const unhandled = vi.fn<(reason: unknown) => void>();
    process.on("unhandledRejection", unhandled);
    try {
      const change = async () => {
        throw new Error("late");
      };
      expect(() => changedState({}, [{ state: pages, change }])).toThrow("a change returned a promise");
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.off("unhandledRejection", unhandled);
    }
  });
});
