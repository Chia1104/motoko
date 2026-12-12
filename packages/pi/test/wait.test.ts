import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import { MemoryStorage } from "@earendil-works/pi-durable";
import type { Storage } from "@earendil-works/pi-durable";
import { afterEach, describe, expect, it } from "vite-plus/test";

import { defineAgent, InstanceClosedError } from "@chia1104/motoko-core";

import { createPiRuntime, inProcessLeases } from "../src/index.ts";
import type { PiRuntime } from "../src/index.ts";

import { fauxModels } from "./helpers.ts";

let runtime: PiRuntime | undefined;
afterEach(async () => {
  await runtime?.close();
  runtime = undefined;
});

/** A Storage that holds back the first call of `method` after `hold()` until `release()`. */
function holding(method: string) {
  const memory = new MemoryStorage();
  let held = false;
  let reading!: () => void;
  const read = new Promise<void>((resolve) => {
    reading = resolve;
  });
  let release!: () => void;
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  // SAFETY: the proxy forwards every member of the Storage it wraps, and holds back one call.
  const storage = new Proxy(memory, {
    get(target, key) {
      const value: unknown = Reflect.get(target, key, target);
      if (typeof value !== "function") return value;
      const forward = (value as (...args: unknown[]) => unknown).bind(target);
      if (key !== method) return forward;
      return async (...args: unknown[]) => {
        if (held) {
          held = false;
          reading();
          await released;
        }
        return forward(...args);
      };
    },
  }) as Storage;
  return {
    storage,
    hold: () => {
      held = true;
    },
    read,
    release,
  };
}

async function answered(storage: Storage) {
  const { faux, models, model } = fauxModels();
  faux.setResponses([fauxAssistantMessage("Noted.")]);
  const agent = defineAgent({ kind: "notes", instructions: "You take notes.", tools: [], model });
  runtime = createPiRuntime({
    agents: [agent],
    host: { wake: { kind: "process" }, lease: inProcessLeases(), storage: async () => storage },
    models,
    ports: {},
  });
  const instance = runtime.get(agent, "a");
  const session = instance.session((await instance.createSession()).id);
  const { submissionId } = await session.submit({ text: "Note apples", requestId: "m1" });
  expect(await session.wait(submissionId)).toEqual({ status: "answered", text: "Noted." });
  return { runtime, session, submissionId };
}

describe("Waiting for an answer", () => {
  it("ends a wait at its signal while it still reads the answer from the storage", async () => {
    const held = holding("scanEntries");
    const { session, submissionId } = await answered(held.storage);
    held.hold();
    const controller = new AbortController();
    const waiting = session.wait(submissionId, { signal: controller.signal });
    await held.read;
    const reason = new Error("No longer needed");
    controller.abort(reason);
    held.release();
    await expect(waiting).rejects.toBe(reason);
  });

  it("rejects a wait with InstanceClosedError as soon as the runtime closes, while it still reads the answer", async () => {
    const held = holding("scanEntries");
    const { runtime: closing, session, submissionId } = await answered(held.storage);
    held.hold();
    const waiting = session.wait(submissionId).then(
      (outcome) => outcome,
      (error: unknown) => error,
    );
    await held.read;
    const closed = closing.close();
    expect(await waiting).toBeInstanceOf(InstanceClosedError);
    held.release();
    await closed;
  });
});
