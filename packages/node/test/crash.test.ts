import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import { modelCallId } from "@chia1104/motoko-core";
import type { MotokoRuntime } from "@chia1104/motoko-core";
import { createPiRuntime, processHost } from "@chia1104/motoko-pi";
import type { StreamItem } from "@chia1104/motoko-wire";

import { sqliteStorage } from "../src/index.ts";

import { crashAgent, indexEnd, indexStarted } from "./fixtures/crash-agent.ts";
import type { CrashPorts } from "./fixtures/crash-agent.ts";
import { eventually, fold, follow, has, runEnds, settle } from "./helpers.ts";

const CHILD = fileURLToPath(new URL("./fixtures/crash-child.ts", import.meta.url));

async function crashAfterReady(
  directory: string,
  scenario: "tool" | "approval",
): Promise<{ sessionId: string; items: StreamItem[] }> {
  const child = spawn(process.execPath, ["--conditions=@chia1104/motoko-source", CHILD, directory, scenario], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr.on("data", (chunk: Buffer) => {
    stderr += chunk.toString();
  });
  const ready = new Promise<{ sessionId: string; items: StreamItem[] }>((resolve, reject) => {
    let stdout = "";
    const timer = setTimeout(() => reject(new Error(`child never got ready: ${stderr}`)), 15_000);
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString();
      const items = /^ITEMS (.*)$/m.exec(stdout);
      const match = /^READY (\d+)$/m.exec(stdout);
      if (match && items) {
        clearTimeout(timer);
        resolve({ sessionId: match[1]!, items: JSON.parse(items[1]!) as StreamItem[] });
      }
    });
    child.on("exit", (code) => reject(new Error(`child exited ${code}: ${stderr}`)));
  });
  const result = await ready;
  const exited = new Promise((resolve) => child.on("exit", resolve));
  child.kill("SIGKILL");
  await exited;
  return result;
}

let directory: string;
let runtime: MotokoRuntime | undefined;
const ports: CrashPorts = { log: [] };
const faux = fauxProvider();
const models = createModels();
models.setProvider(faux.provider);

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "motoko-crash-"));
  ports.log.length = 0;
  delete indexEnd.release;
  indexStarted.notify = () => undefined;
});
afterEach(async () => {
  await runtime?.close();
  runtime = undefined;
  await rm(directory, { recursive: true, force: true });
});

function reopen() {
  runtime = createPiRuntime({
    agents: [crashAgent],
    host: processHost({ storage: sqliteStorage({ directory }) }),
    models,
    ports,
    defaultModel: { provider: faux.provider.id, modelId: faux.getModel().id },
  });
  return runtime.get(crashAgent, "c1");
}

describe("a cursor from the killed process", () => {
  it("reruns a replay-safe call and resumes without a full replay into the same view", async () => {
    const { sessionId, items: before } = await crashAfterReady(directory, "tool");
    const { promise: released, resolve: release } = Promise.withResolvers<void>();
    indexEnd.release = released;
    const { promise: started, resolve: notify } = Promise.withResolvers<void>();
    indexStarted.notify = notify;
    let sawResult: unknown;
    faux.setResponses([
      (request) => {
        sawResult = request.messages.at(-1);
        return fauxAssistantMessage("Indexed.");
      },
    ]);
    const session = reopen().session(sessionId);
    const reference = follow(session);
    await started;
    const back = follow(session, before.at(-1)!.cursor);
    await eventually(() => back.items.length > 0 && has(reference.items, "tool:start"));
    await settle();

    expect(has(back.items, "stream:reset") || has(back.items, "user") || has(back.items, "tool:start")).toBe(false);
    const view = fold(before, back.items);
    expect(view).toEqual(fold(reference.items));
    const cutOff = view.items.find((item) => item.kind === "tool")!;
    expect(cutOff.status).toBe("running");
    expect(modelCallId(cutOff.toolCallId)).toBe("idx-1");

    release();
    await eventually(() => runEnds(reference.items) === 1 && runEnds(back.items) === 1);
    await Promise.all([reference.stop(), back.stop()]);
    const final = fold(before, back.items);
    expect(final).toEqual(fold(reference.items));
    expect(sawResult).toMatchObject({ role: "toolResult", toolCallId: "idx-1", isError: false });
    expect(final.items).toMatchObject([
      { kind: "user", text: "Index /srv" },
      { kind: "assistant", stopReason: "toolUse" },
      { kind: "tool", toolCallId: cutOff.toolCallId, status: "ok" },
      { kind: "assistant", text: "Indexed." },
    ]);
    expect(ports.log).toEqual(["indexed /srv"]);
  }, 30_000);

  it("keeps a pending approval decidable and resumes asking again", async () => {
    const { sessionId, items: before } = await crashAfterReady(directory, "approval");
    faux.setResponses([fauxAssistantMessage("Published.")]);
    const session = reopen().session(sessionId);
    const reference = follow(session);
    const back = follow(session, before.at(-1)!.cursor);
    await eventually(() => has(back.items, "approval:request") && has(reference.items, "approval:request"));
    await settle();
    expect(has(back.items, "stream:reset") || has(back.items, "user")).toBe(false);
    expect(fold(before, back.items)).toEqual(fold(reference.items));
    const { pendingApprovals } = fold(before, back.items);
    expect(pendingApprovals.map(modelCallId)).toEqual(["pub-1"]);
    expect(ports.log).toEqual([]);

    await session.approve([{ toolCallId: pendingApprovals[0]!, approved: true }]);
    await eventually(() => runEnds(reference.items) === 1 && runEnds(back.items) === 1);
    await Promise.all([reference.stop(), back.stop()]);
    expect(fold(before, back.items)).toEqual(fold(reference.items));
    expect(ports.log).toEqual(["published launch"]);
  }, 30_000);
});
