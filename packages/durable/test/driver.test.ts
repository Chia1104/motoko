import { describe, expect, it } from "vite-plus/test";

import { memoryDriver } from "../src/index.ts";
import type { AdvanceResult } from "../src/index.ts";

describe("memoryDriver", () => {
  it("runs a start that arrives while the session's loop finishes", async () => {
    const ref = { scope: { kind: "agent", name: "one" }, sessionId: "s-1" };
    // The second start lands that many microtasks after the loop's last step resolved, across the window where the
    // loop has seen `done` and not yet left.
    for (let ticks = 0; ticks <= 8; ticks++) {
      let calls = 0;
      let finish!: (result: AdvanceResult) => void;
      const driver = memoryDriver(async () => {
        calls += 1;
        if (calls === 1) return new Promise<AdvanceResult>((resolve) => (finish = resolve));
        return { kind: "done" };
      });
      driver.start(ref);
      await Promise.resolve();
      finish({ kind: "done" });
      for (let tick = 0; tick < ticks; tick++) await Promise.resolve();
      driver.start(ref);
      await new Promise((resolve) => setTimeout(resolve, 10));
      await driver.close();
      expect({ ticks, calls }).toEqual({ ticks, calls: 2 });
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

  it("steps a session again soon after a start that arrives while a step goes to sleep", async () => {
    const ref = { scope: { kind: "agent", name: "one" }, sessionId: "s-1" };
    // The second start lands that many microtasks after the step that sleeps for an hour resolved, before and after the
    // loop begins its sleep.
    for (let ticks = 0; ticks <= 8; ticks++) {
      let calls = 0;
      let finish!: (result: AdvanceResult) => void;
      const driver = memoryDriver(async () => {
        calls += 1;
        if (calls === 1) return new Promise<AdvanceResult>((resolve) => (finish = resolve));
        return { kind: "done" };
      });
      driver.start(ref);
      await Promise.resolve();
      finish({ kind: "sleep", ms: 60 * 60_000 });
      for (let tick = 0; tick < ticks; tick++) await Promise.resolve();
      driver.start(ref);
      await new Promise((resolve) => setTimeout(resolve, 10));
      await driver.close();
      expect({ ticks, calls }).toEqual({ ticks, calls: 2 });
    }
  });
});
