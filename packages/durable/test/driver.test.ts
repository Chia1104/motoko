import { describe, expect, it } from "vite-plus/test";

import { memoryDriver } from "../src/index.ts";
import type { AdvanceResult } from "../src/index.ts";

describe("memoryDriver", () => {
  it.each<{ what: string; first: AdvanceResult }>([
    { what: "finishes", first: { kind: "done" } },
    { what: "goes to sleep", first: { kind: "sleep", ms: 60 * 60_000 } },
  ])("runs a start that arrives while the session's step $what", async ({ first }) => {
    const ref = { scope: { kind: "agent", name: "one" }, sessionId: "s-1" };
    for (let microtasksBeforeSecondStart = 0; microtasksBeforeSecondStart <= 8; microtasksBeforeSecondStart++) {
      let calls = 0;
      let finish!: (result: AdvanceResult) => void;
      const driver = memoryDriver(async () => {
        calls += 1;
        if (calls === 1) return new Promise<AdvanceResult>((resolve) => (finish = resolve));
        return { kind: "done" };
      });
      driver.start(ref);
      await Promise.resolve();
      finish(first);
      for (let tick = 0; tick < microtasksBeforeSecondStart; tick++) await Promise.resolve();
      driver.start(ref);
      await new Promise((resolve) => setTimeout(resolve, 10));
      await driver.close();
      expect({ microtasksBeforeSecondStart, calls }).toEqual({ microtasksBeforeSecondStart, calls: 2 });
    }
  });

  it("does not step a session again early when it sleeps past setTimeout's longest delay", async () => {
    const ref = { scope: { kind: "agent", name: "one" }, sessionId: "s-1" };
    let calls = 0;
    const driver = memoryDriver(async () => {
      calls += 1;
      return { kind: "sleep", ms: 30 * 24 * 60 * 60_000 };
    });
    driver.start(ref);
    await new Promise((resolve) => setTimeout(resolve, 50));
    await driver.close();
    expect(calls).toBe(1);
  });
});
