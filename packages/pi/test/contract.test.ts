import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import { MemoryStorage } from "@earendil-works/pi-durable";
import { describe, expect, it } from "vite-plus/test";

import { defineAgent, LeaseHeldError } from "@chia1104/motoko-core";
import type { StorageScope } from "@chia1104/motoko-core";

import { inProcessLeases, processHost } from "../src/index.ts";
import type { MotokoHost, InstanceReport, Lease, ProcessStore } from "../src/index.ts";

import { eventually, fauxModels, isRunEnd, memoryHost, openRuntime, readUntil } from "./helpers.ts";

describe("scope validation", () => {
  it("holds an instance's name to assertScope", () => {
    const agent = defineAgent({ kind: "chat", instructions: "", tools: [] });
    const { models } = fauxModels();
    const runtime = openRuntime({ agents: [agent], host: memoryHost(), models, ports: {} });
    expect(() => runtime.get(agent, "\uD800")).toThrow(/well-formed/);
  });
});

describe("processHost", () => {
  const memoryStorage = async () => new MemoryStorage();

  interface TokenLease extends Lease {
    readonly token: number;
  }

  it("wakes by the process, and shares one lease table among every host of the process by default", async () => {
    const first = processHost({ storage: memoryStorage });
    const second = processHost({ storage: memoryStorage });
    expect(first.wake).toEqual({ kind: "process" });
    const scope = { kind: "chat", name: "shared" };
    const held = await first.lease(scope);
    await expect(second.lease(scope)).rejects.toBeInstanceOf(LeaseHeldError);
    await held.release();
    await (await second.lease(scope)).release();
  });

  it("hands a storage the lease its own store made, and refuses by type a storage that needs one without it", async () => {
    const leases = inProcessLeases();
    const tokens: number[] = [];
    const storage = async (_scope: StorageScope, held: TokenLease) => {
      tokens.push(held.token);
      return new MemoryStorage();
    };
    const lease = async (scope: StorageScope): Promise<TokenLease> => ({ ...(await leases(scope)), token: 1 });
    // @ts-expect-error Without its `lease`, the storage gets `processLeases`' lease, which has no `token`.
    const _split: ProcessStore<TokenLease> = { storage };
    const host = processHost({ lease, storage: (at, held) => storage(at, held) });
    const scope = { kind: "chat", name: "token" };
    const held = await host.lease(scope);
    await host.storage(scope, held);
    await held.release();
    expect(tokens).toEqual([1]);
  });
});

describe("reports", () => {
  it("hand pi-durable's report through unchanged, beside the scope", async () => {
    const { faux, models, model } = fauxModels();
    const agent = defineAgent({ kind: "r", instructions: "Answer.", tools: [] });
    const reports: InstanceReport[] = [];
    let calls = 0;
    const runtime = openRuntime({
      agents: [agent],
      host: memoryHost(),
      models: () => {
        calls += 1;
        if (calls === 2) throw new Error("models down");
        return models;
      },
      ports: {},
      defaultModel: model,
      onReport: (report) => reports.push(report),
    });
    faux.setResponses([fauxAssistantMessage("Hi.")]);
    const instance = runtime.get(agent, "x");
    const { id } = await instance.createSession();
    await instance.session(id).submit({ text: "Hello", requestId: "h" });
    const items = await readUntil(instance.session(id), isRunEnd);
    expect(items.at(-1)?.event).toMatchObject({ type: "run:end", reason: "error", code: "faulted" });
    expect(reports).toEqual([
      {
        source: "pi",
        scope: { kind: "r", name: "x" },
        report: {
          kind: "task_faulted",
          task: { id: expect.any(Number), kind: "pi.generation", conversationId: Number(id) },
          reason: "threw",
          error: expect.objectContaining({ message: "models down" }),
        },
      },
    ]);
  });

  it("give the runtime's own reports a shape of their own", async () => {
    const { faux, models, model } = fauxModels();
    const agent = defineAgent({ kind: "r", instructions: "Answer.", tools: [] });
    const reports: InstanceReport[] = [];
    let failing = false;
    const host: MotokoHost = {
      ...memoryHost(),
      wake: {
        kind: "alarm",
        async arm(_scope, wake) {
          if (failing && !wake.active) throw new Error("alarm unavailable");
        },
      },
    };
    const runtime = openRuntime({
      agents: [agent],
      host,
      models,
      ports: {},
      defaultModel: model,
      onReport: (r) => reports.push(r),
    });
    faux.setResponses([fauxAssistantMessage("Hi.")]);
    const instance = runtime.get(agent, "x");
    const { id } = await instance.createSession();
    failing = true;
    await instance.session(id).submit({ text: "Hello", requestId: "h" });
    await readUntil(instance.session(id), isRunEnd);
    await eventually(() => reports.length > 0);
    for (const report of reports) {
      expect(report).toEqual({
        source: "runtime",
        scope: { kind: "r", name: "x" },
        kind: "arm_failed",
        error: expect.objectContaining({ message: "alarm unavailable" }),
      });
    }
  });
});
