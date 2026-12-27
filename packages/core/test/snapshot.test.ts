// Each test expects what the core docs' "Moving an instance" says of a snapshot an import takes.

import { describe, expect, it } from "vite-plus/test";

import {
  carriedRules,
  defineAgent,
  InvalidRequestError,
  nothingSpent,
  parseSnapshot,
  prepareSnapshot,
} from "../src/index.ts";
import type { HistoryEntry, InstanceSnapshot, JsonObject } from "../src/index.ts";

const PIXEL = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
const agent = defineAgent({ kind: "desk", instructions: "", tools: [] });

const turn = (text: string, at: number): HistoryEntry[] => [
  { type: "user", text, images: [{ mimeType: "image/png", data: PIXEL }], at },
  { type: "result", toolCallId: "c1", toolName: "look", status: "ok", content: [], details: { seen: [text] }, at },
  { type: "end", reason: "done", at },
];

function snapshotOf(history: readonly HistoryEntry[], metadata: JsonObject = { project: "p" }): InstanceSnapshot {
  return {
    format: "motoko.instance",
    version: 1,
    scope: { kind: "desk", name: "alice" },
    exportedAt: 1,
    sessions: [
      {
        id: "s1",
        createdAt: 1,
        updatedAt: 2,
        metadata,
        settings: { model: { provider: "p", modelId: "m" } },
        history,
        submissions: [],
        ownUsage: nothingSpent(),
      },
    ],
  };
}

const digestOf = async (value: unknown) => (await prepareSnapshot(value, agent)).digest;

describe("a snapshot an import takes", () => {
  it("is a copy of the value, which nothing that changes the value afterwards changes", () => {
    const metadata = JSON.parse('{"nested":{"__proto__":"x","keep":[1]}}') as JsonObject;
    const value = snapshotOf(turn("Hi", 1), metadata);
    const taken = parseSnapshot(value);
    expect(taken).toEqual(value);
    const before = JSON.stringify(taken);
    // What the schema keeps as it is: metadata, and a call's details.
    (metadata.nested as { keep: number[] }).keep.push(2);
    const [, result] = value.sessions[0]!.history;
    if (result?.type !== "result") throw new Error("The fixture's second entry is not a result");
    (result.details as { seen: string[] }).seen.push("more");
    (value.sessions[0]!.history as HistoryEntry[]).push({ type: "continue", at: 3 });
    expect(JSON.stringify(taken)).toBe(before);
    // An own key `__proto__` stays a key, and sets no prototype.
    const nested = (taken.sessions[0]!.metadata as { nested: object }).nested;
    expect(Object.keys(nested)).toEqual(["__proto__", "keep"]);
    expect(Object.getPrototypeOf(nested)).toBe(Object.prototype);
  });

  it("takes a delegate's call as a snapshot held it before a call could make several child sessions", () => {
    const details = { sessionId: "s2", agent: "helper" };
    const value = snapshotOf([
      { type: "user", text: "Look", at: 1 },
      { type: "delegate", toolCallId: "d1", ...details } as unknown as HistoryEntry,
      { type: "result", toolCallId: "d1", toolName: "help", status: "ok", content: [], details, at: 1 },
      { type: "end", reason: "done", at: 2 },
    ]);
    const [root] = value.sessions;
    const child = {
      ...root!,
      id: "s2",
      parent: { sessionId: "s1", toolCallId: "d1" },
      agent: "helper",
      history: turn("Look", 1),
    };
    const taken = parseSnapshot({ ...value, sessions: [root, child] });
    // The call's details are its tool's, and stay as they are even when they name the child.
    expect(taken.sessions[0]!.history.slice(1, 3)).toEqual([
      { type: "delegate", toolCallId: "d1", children: [{ key: "helper", ...details }] },
      value.sessions[0]!.history[2],
    ]);
  });

  it("leaves out a key whose value is undefined, and takes a -0 as 0, as JSON does", () => {
    const value = snapshotOf(turn("Hi", 1));
    const [session] = value.sessions;
    const metadata = { a: undefined, zero: -0 };
    const taken = parseSnapshot({ ...value, sessions: [{ ...session, title: undefined, metadata }] });
    expect("title" in taken.sessions[0]!).toBe(false);
    expect(Object.keys(taken.sessions[0]!.metadata ?? {})).toEqual(["zero"]);
    expect(Object.is(taken.sessions[0]!.metadata?.zero, 0)).toBe(true);
  });

  it("refuses states by a name that no state has", () => {
    const value = snapshotOf(turn("Hi", 1));
    const holding = (state: string) => ({
      ...value,
      sessions: [{ ...value.sessions[0], state: JSON.parse(state) as JsonObject }],
    });
    expect(parseSnapshot(holding('{"pages":["a"]}')).sessions[0]!.state).toEqual({ pages: ["a"] });
    expect(() => parseSnapshot(holding('{"__proto__":["a"]}'))).toThrow("Not the states of a session");
  });

  it("refuses sessions that do not fit together, and a compaction that keeps an entry after itself", () => {
    const value = snapshotOf(turn("Hi", 1));
    const root = value.sessions[0]!;
    const child = { ...root, id: "s2", parent: { sessionId: "s1", toolCallId: "d1" }, agent: "helper" };
    const children = [{ key: "helper", sessionId: "s2", agent: "helper" }];
    const owner = {
      ...root,
      history: [{ type: "delegate", toolCallId: "d1", children }, ...root.history] as HistoryEntry[],
    };
    const compaction: HistoryEntry = { type: "compaction", summary: "Hi", firstKept: 1, reason: "manual", at: 1 };
    const importing =
      (...sessions: unknown[]) =>
      () =>
        parseSnapshot({ ...value, sessions });
    expect(importing(owner, child)).not.toThrow();
    expect(importing(root, root)).toThrow("The snapshot holds session s1 twice");
    expect(importing(root, { ...child, agent: undefined })).toThrow("Child session s2 names no agent");
    expect(importing(owner)).toThrow("Session s1 names child session s2, which it lacks");
    const another = { ...child, parent: { sessionId: "s1", toolCallId: "d2" } };
    expect(importing(owner, another)).toThrow("Child session s2 is not one its delegate's call made");
    expect(importing({ ...root, history: [compaction] })).toThrow("A compaction of session s1 keeps an entry after");
  });

  it("refuses a value that JSON does not hold", () => {
    const value = snapshotOf(turn("Hi", 1));
    const holdingItself: Record<string, unknown> = {};
    holdingItself.self = holdingItself;
    const sparse: unknown[] = [];
    sparse[1] = 1;
    for (const [what, held] of [
      ["a number that is not finite", Number.NaN],
      ["a date", new Date(0)],
      ["a function", () => 1],
      ["a bigint", 1n],
      ["an array with a hole", sparse],
      ["a map", new Map()],
      ["a value that holds itself", holdingItself],
    ] as const) {
      expect(() => parseSnapshot(snapshotOf(value.sessions[0]!.history, { held } as never)), what).toThrow(
        InvalidRequestError,
      );
    }
    expect(() => parseSnapshot(undefined)).toThrow(InvalidRequestError);
  });

  it("has one digest whenever it was exported and whatever order its keys are in", async () => {
    const value = snapshotOf(turn("Hi", 1));
    const reordered = JSON.parse(
      JSON.stringify(value, (_key, each: unknown) =>
        typeof each === "object" && each !== null && !Array.isArray(each)
          ? Object.fromEntries(Object.entries(each).reverse())
          : each,
      ),
    ) as InstanceSnapshot;
    expect(Object.keys(reordered)).toEqual(Object.keys(value).reverse());
    const digest = await digestOf(value);
    expect(digest).toMatch(/^[0-9a-f]{64}$/);
    expect(await digestOf({ ...reordered, exportedAt: 9 })).toBe(digest);
  });

  it("has another digest once an entry, an image, the order of its entries or a session's own fields differ", async () => {
    const history = [...turn("Hi", 1), ...turn("Again", 2)];
    const value = snapshotOf(history);
    const [session] = value.sessions;
    const withImage = (data: string) =>
      history.map((entry): HistoryEntry =>
        entry.type === "user" ? { ...entry, images: [{ mimeType: "image/png", data }] } : entry,
      );
    const digests = await Promise.all(
      [
        value,
        snapshotOf([...turn("Hi", 1), ...turn("Again!", 2)]),
        snapshotOf(withImage(`${PIXEL.slice(0, -4)}AAA=`)),
        snapshotOf([...turn("Again", 2), ...turn("Hi", 1)]),
        snapshotOf(history.slice(0, 3)),
        { ...value, sessions: [{ ...session, updatedAt: 3 }] },
        { ...value, scope: { kind: "desk", name: "bob" } },
        // The same entries, split between two sessions.
        {
          ...value,
          sessions: [
            { ...session, history: history.slice(0, 3) },
            { ...session, id: "s2", history: history.slice(3) },
          ],
        },
      ].map(digestOf),
    );
    expect(new Set(digests).size).toBe(digests.length);
  });
});

describe("the rules a history's continues carried on", () => {
  it("are, at each place, the tiers of the run before it, which a continue keeps and adds to, and a message drops", () => {
    const end: HistoryEntry = { type: "end", reason: "error", code: "turn_limit", at: 1 };
    const history: HistoryEntry[] = [
      { type: "user", text: "a", at: 1, requiresApproval: { add: ["read"] } },
      { type: "user", text: "b", at: 1, joined: "round", requiresApproval: { add: ["write"] } },
      end,
      { type: "continue", at: 1, requiresApproval: { add: ["trade"] } },
      end,
      { type: "continue", at: 1 },
      end,
      { type: "user", text: "c", at: 1 },
      { type: "user", text: "d", at: 1, joined: "start" },
      end,
      { type: "continue", at: 1 },
    ];
    const both = { add: ["read", "write"] };
    const all = { add: ["read", "write", "trade"] };
    expect(carriedRules(history)).toEqual([
      undefined,
      { add: ["read"] },
      both,
      both,
      all,
      all,
      all,
      all,
      undefined,
      undefined,
      undefined,
      undefined,
    ]);
    expect(carriedRules([])).toEqual([undefined]);
  });
});
