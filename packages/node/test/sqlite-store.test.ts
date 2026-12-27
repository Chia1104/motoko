import { chmod, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import type { ConversationId } from "@earendil-works/pi-durable";
import { openNodeSqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite/node";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";

import { defineAgent } from "@chia1104/motoko-core";
import type { MotokoRuntime, StorageScope } from "@chia1104/motoko-core";
import { createPiRuntime, processHost } from "@chia1104/motoko-pi";
import type { InstanceReport } from "@chia1104/motoko-pi";

import { eraseSqliteConversations, scopeFile, scopeFileSegment, sqliteScopes, sqliteStore } from "../src/index.ts";

import { eventually, fold, follow, runEnds } from "./helpers.ts";

const agent = defineAgent({ kind: "chat", instructions: "Chat.", tools: [] });

let directory: string;
const runtimes: MotokoRuntime[] = [];
beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), "motoko-sqlite-host-"));
});
afterEach(async () => {
  await Promise.all(runtimes.splice(0).map((runtime) => runtime.close()));
  await rm(directory, { recursive: true, force: true });
});

function runtimeOn(reports: InstanceReport[] = []) {
  const faux = fauxProvider();
  const models = createModels();
  models.setProvider(faux.provider);
  const runtime = createPiRuntime({
    agents: [agent],
    host: processHost(sqliteStore({ directory })),
    models,
    ports: {},
    defaultModel: { provider: faux.provider.id, modelId: faux.getModel().id },
    onReport: (report) => reports.push(report),
  });
  runtimes.push(runtime);
  return { runtime, faux };
}

/** Whether `text` is in the SQLite file `file` or its write-ahead log. */
async function stored(file: string, text: string): Promise<boolean> {
  const log = await readFile(`${file}-wal`).catch(() => Buffer.alloc(0));
  return (await readFile(file)).includes(text) || log.includes(text);
}

async function scopesIn(directory: string): Promise<StorageScope[]> {
  const scopes: StorageScope[] = [];
  for await (const scope of sqliteScopes(directory)) scopes.push(scope);
  return scopes.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
}

describe("sqliteScopes", () => {
  it("lists every scope with a file, names with a digest included, and nothing else", async () => {
    const long = "Alice-".repeat(40);
    const { runtime } = runtimeOn();
    for (const name of ["alice", "Bob/2", long]) await runtime.get(agent, name).open();
    await runtime.close();
    await writeFile(join(directory, "chat", "notes.txt"), "");
    await writeFile(join(directory, "stray.sqlite"), "");
    await mkdir(join(directory, "chat", "nested.sqlite"));
    expect((await readdir(join(directory, "chat"))).some((file) => file.endsWith(".scope.json"))).toBe(true);

    expect(await scopesIn(directory)).toEqual([
      { kind: "chat", name: long },
      { kind: "chat", name: "Bob/2" },
      { kind: "chat", name: "alice" },
    ]);
  });

  it("lists a scope whose name starts with a byte order mark", async () => {
    const { runtime } = runtimeOn();
    await runtime.get(agent, "\uFEFFalice").open();
    await runtime.close();
    expect(await scopesIn(directory)).toEqual([{ kind: "chat", name: "\uFEFFalice" }]);
  });

  it("lists a scope again once an open rewrote the side file a crash left empty", async () => {
    const long = "Alice-".repeat(40);
    const side = `${scopeFile(directory, { kind: "chat", name: long }).slice(0, -".sqlite".length)}.scope.json`;
    await mkdir(join(directory, "chat"));
    await writeFile(side, "");
    const { runtime } = runtimeOn();
    await runtime.get(agent, long).open();
    await runtime.close();
    expect(await scopesIn(directory)).toEqual([{ kind: "chat", name: long }]);
  });

  it("lists nothing for a directory that does not exist yet", async () => {
    expect(await scopesIn(join(directory, "missing"))).toEqual([]);
  });

  it("maps every scope to its own file, case and odd characters included", () => {
    expect(scopeFileSegment("alice")).toBe("alice");
    expect(scopeFileSegment("Alice")).toBe("%41lice");
    expect(scopeFileSegment("a/../b")).toBe("a%2F%2E%2E%2Fb");
    expect(scopeFileSegment("日本")).toBe("%E6%97%A5%E6%9C%AC");
    const long = scopeFileSegment("x".repeat(500));
    expect(long.length).toBeLessThanOrEqual(120);
    expect(long).not.toBe(scopeFileSegment(`${"x".repeat(499)}y`));
    expect(scopeFile("/data", { kind: "chat", name: "Bob" })).toBe(join("/data", "chat", "%42ob.sqlite"));
  });
});

describe("deleting a session on sqliteStore", () => {
  it("erases its content from the file before delete resolves, beside another session's run, and keeps the others", async () => {
    const reports: InstanceReport[] = [];
    const { runtime, faux } = runtimeOn(reports);
    const instance = runtime.get(agent, "eraser");
    const kept = await instance.createSession();
    const doomed = await instance.createSession();
    faux.setResponses([fauxAssistantMessage("Kept answer."), fauxAssistantMessage("Secret answer.")]);
    for (const [session, text] of [
      [kept, "Kept question"],
      [doomed, "Secret question 7f3a"],
    ] as const) {
      await instance.session(session.id).submit({ text, requestId: text });
      await eventually(() => faux.state.callCount === (session === kept ? 1 : 2));
    }
    await eventually(() => runtime.inspect().instances.every((held) => held.operations === 0));
    const { promise: released, resolve: release } = Promise.withResolvers<void>();
    faux.setResponses([
      async () => {
        await released;
        return fauxAssistantMessage("Kept again.");
      },
    ]);
    const following = follow(instance.session(kept.id));
    await instance.session(kept.id).submit({ text: "Kept follow-up", requestId: "again" });
    await eventually(() => faux.state.callCount === 3);

    await instance.session(doomed.id).delete();
    const file = scopeFile(directory, instance.scope);
    expect(await stored(file, "Secret question 7f3a")).toBe(false);
    expect(await stored(file, "Kept question")).toBe(true);
    release();
    await eventually(() => runEnds(following.items) === 2);
    await following.stop();
    expect(fold(following.items).items.at(-1)).toMatchObject({ kind: "assistant", text: "Kept again." });
    await instance.close();
    expect(reports).toEqual([]);

    expect(await stored(file, "Secret question 7f3a")).toBe(false);
    const database = await openNodeSqliteDatabase(file);
    try {
      const rows = await database.all<{ id: number }>("SELECT id FROM conversations ORDER BY id");
      expect(rows.map((row) => String(row.id))).toEqual([kept.id]);
      const entries = await database.get<{ count: number }>(
        "SELECT count(*) AS count FROM entries WHERE conversation_id = ?",
        Number(doomed.id),
      );
      expect(entries?.count).toBe(0);
    } finally {
      await database.close();
    }
    expect(await runtime.get(agent, "eraser").listSessions()).toMatchObject([{ id: kept.id, title: "Kept question" }]);
  });

  it("erases nothing from a file that does not exist", async () => {
    await expect(eraseSqliteConversations(join(directory, "none.sqlite"), [])).resolves.toBeUndefined();
    await expect(
      eraseSqliteConversations(join(directory, "none.sqlite"), [2 as ConversationId]),
    ).resolves.toBeUndefined();
  });

  it("rejects for a file it cannot reach, whose content it did not erase", async () => {
    const locked = join(directory, "locked");
    await mkdir(locked);
    await writeFile(join(locked, "a.sqlite"), "");
    await chmod(locked, 0);
    try {
      await expect(eraseSqliteConversations(join(locked, "a.sqlite"), [2 as ConversationId])).rejects.toMatchObject({
        code: "EACCES",
      });
    } finally {
      await chmod(locked, 0o700);
    }
  });
});
