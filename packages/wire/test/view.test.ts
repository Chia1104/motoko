import { describe, expect, it } from "vite-plus/test";

import {
  agentWireEventSchema,
  applyEvent,
  canContinue,
  cursorSchema,
  decodeCursor,
  delegateOf,
  emptySessionView,
  encodeCursor,
  foldEvents,
  isBusy,
} from "../src/index.ts";
import type { AgentSessionView, AgentWireEvent, ToolItem } from "../src/index.ts";

const live: AgentWireEvent[] = [
  { type: "run:start" },
  { type: "user", messageId: "1", text: "hi", at: 1 },
  { type: "assistant:start", messageId: "stream:2:1" },
  { type: "assistant:delta", messageId: "stream:2:1", channel: "text", delta: "Let me " },
  { type: "tool:draft", toolCallId: "c1", toolName: "rm" },
  { type: "assistant:delta", messageId: "stream:2:1", channel: "text", delta: "check." },
  { type: "assistant:end", messageId: "4", text: "Let me check.", stopReason: "toolUse", at: 2 },
  { type: "tool:start", toolCallId: "c1", toolName: "rm", label: "Remove", tier: "write", args: { path: "/x" } },
  { type: "approval:request", toolCallId: "c1", toolName: "rm", tier: "write", args: { path: "/x" } },
  { type: "approval:resolved", toolCallId: "c1", approved: false, comment: "no" },
  { type: "tool:end", toolCallId: "c1", toolName: "rm", status: "error", error: "declined: no" },
  { type: "assistant:start", messageId: "stream:6:1" },
  { type: "assistant:delta", messageId: "stream:6:1", channel: "text", delta: "OK" },
  { type: "assistant:end", messageId: "7", text: "OK.", stopReason: "stop", at: 3 },
  { type: "run:end", reason: "done" },
];

const replayed: AgentWireEvent[] = [
  { type: "run:start" },
  { type: "user", messageId: "1", text: "hi", at: 1 },
  { type: "assistant:end", messageId: "4", text: "Let me check.", stopReason: "toolUse", at: 2 },
  { type: "tool:start", toolCallId: "c1", toolName: "rm", label: "Remove", tier: "write", args: { path: "/x" } },
  { type: "approval:request", toolCallId: "c1", toolName: "rm", tier: "write", args: { path: "/x" } },
  { type: "approval:resolved", toolCallId: "c1", approved: false, comment: "no" },
  { type: "tool:end", toolCallId: "c1", toolName: "rm", status: "error", error: "declined: no" },
  { type: "assistant:end", messageId: "7", text: "OK.", stopReason: "stop", at: 3 },
  { type: "run:end", reason: "done" },
];

describe("applyEvent", () => {
  it("folds live events and replayed history into the same view", () => {
    const view = foldEvents(live);
    expect(view).toEqual(foldEvents(replayed));
    expect(view.status).toBe("idle");
    expect(view.items.map((item) => item.kind)).toEqual(["user", "assistant", "tool", "assistant"]);
    expect(view.items[2]).toMatchObject({
      status: "error",
      approval: { approved: false, comment: "no" },
    });
  });

  it("tracks pending approvals and the run status", () => {
    const view = foldEvents(live.slice(0, 9));
    expect(view.status).toBe("awaiting_approval");
    expect(view.pendingApprovals).toEqual(["c1"]);
    const resolved = applyEvent(view, live[9]!);
    expect(resolved.status).toBe("running");
    expect(resolved.pendingApprovals).toEqual([]);
  });

  it("shows a call with the arguments its question carries, which the call runs with", () => {
    const rewritten = { path: "/x", at: "noon" };
    const question: AgentWireEvent = {
      type: "approval:request",
      toolCallId: "c1",
      toolName: "rm",
      tier: "write",
      args: rewritten,
    };
    const asked = foldEvents([...live.slice(0, 8), question]);
    expect(asked.items.find((item) => item.kind === "tool")).toMatchObject({
      args: rewritten,
      status: "awaiting_approval",
    });
    expect(applyEvent(asked, question)).toEqual(asked);
  });

  it("ends what a run left open, and notes a run that did not finish", () => {
    const view = foldEvents([...live.slice(0, 6), { type: "run:end", reason: "aborted", code: "aborted" }]);
    expect(view.items).toEqual([
      { kind: "user", messageId: "1", text: "hi", streaming: false, at: 1 },
      { kind: "notice", reason: "aborted", code: "aborted" },
    ]);
    expect(view.status).toBe("idle");
  });

  it("does not duplicate items a replay sends again, and resets on stream:reset", () => {
    const twice = foldEvents([...replayed, ...replayed]);
    expect(twice.items).toEqual(foldEvents(replayed).items);
    expect(applyEvent(twice, { type: "stream:reset" })).toEqual(emptySessionView());
  });

  it("validates every event with the zod schema", () => {
    for (const event of [...live, ...replayed]) {
      expect(agentWireEventSchema.parse(event)).toEqual(event);
    }
    expect(agentWireEventSchema.safeParse({ type: "tool:end", toolCallId: "x" }).success).toBe(false);
  });
});

describe("resent state", () => {
  it("changes nothing when a pending question comes again", () => {
    const asked = foldEvents(live.slice(0, 9));
    expect(applyEvent(asked, live[8]!)).toEqual(asked);
  });

  it("does not fold a run's end twice", () => {
    const done = foldEvents(live);
    expect(applyEvent(done, { type: "run:end", reason: "aborted", code: "aborted" })).toEqual(done);
  });

  it("changes nothing for a question or progress of a call that ended, or a question already decided", () => {
    const ended = foldEvents(live.slice(0, 11));
    expect(applyEvent(ended, live[8]!)).toEqual(ended);
    expect(applyEvent(ended, { type: "tool:update", toolCallId: "c1", output: "late" })).toEqual(ended);
    const decided = foldEvents(live.slice(0, 10));
    expect(applyEvent(decided, live[8]!)).toEqual(decided);
  });

  it("replaces the partial reply with the reply streamed so far, sent again as one delta under its stream id", () => {
    const streaming = foldEvents(live.slice(0, 4));
    const resent = foldEvents(
      [
        { type: "assistant:start", messageId: "stream:2:1" },
        { type: "assistant:delta", messageId: "stream:2:1", channel: "text", delta: "Let me " },
      ],
      streaming,
    );
    expect(resent).toEqual(streaming);
  });
});

describe("the queue", () => {
  const waiting = [
    { submissionId: "5", text: "Then this", whenBusy: "queue" as const },
    { submissionId: "6", text: "This way", whenBusy: "steer" as const },
  ];

  it("holds what the newest queue event lists, across runs, and nothing once it lists none", () => {
    const queued = foldEvents([...live.slice(0, 3), { type: "queue", items: waiting }]);
    expect(queued.queued).toEqual(waiting);
    expect(applyEvent(queued, { type: "run:end", reason: "done" }).queued).toEqual(waiting);
    expect(applyEvent(queued, { type: "queue", items: waiting })).toEqual(queued);
    const emptied = applyEvent(queued, { type: "queue", items: [] });
    expect(emptied).not.toHaveProperty("queued");
    expect(emptied).toEqual(foldEvents(live.slice(0, 3)));
    expect(applyEvent(queued, { type: "stream:reset" })).toEqual(emptySessionView());
  });

  it("marks a user message that steered the run going on", () => {
    const view = foldEvents([
      ...live.slice(0, 2),
      { type: "user", messageId: "9", text: "This way", at: 4, steer: true },
    ]);
    expect(view.items.at(-1)).toEqual({
      kind: "user",
      messageId: "9",
      text: "This way",
      streaming: false,
      at: 4,
      steer: true,
    });
    expect(view.items[0]).not.toHaveProperty("steer");
  });

  it("validates the queue and a steer with the zod schema", () => {
    const events: AgentWireEvent[] = [
      { type: "queue", items: waiting },
      { type: "user", messageId: "9", text: "This way", steer: true },
    ];
    for (const event of events) expect(agentWireEventSchema.parse(event)).toEqual(event);
    const unknown = { type: "queue", items: [{ submissionId: "5", text: "x", whenBusy: "reject" }] };
    expect(agentWireEventSchema.safeParse(unknown).success).toBe(false);
  });
});

describe("a deferred call", () => {
  const start: AgentWireEvent = {
    type: "tool:start",
    toolCallId: "a1",
    toolName: "ask",
    label: "Ask",
    tier: "ask",
    args: { question: "Why?" },
  };
  const wait: AgentWireEvent = { type: "reply:wait", toolCallId: "a1", until: 5_000 };
  const tool = (view: AgentSessionView) => view.items.find((item): item is ToolItem => item.kind === "tool")!;

  it("awaits its reply until its deadline, runs again once the reply resumes it, then ends", () => {
    const waiting = foldEvents([{ type: "run:start" }, start, wait]);
    expect(tool(waiting)).toMatchObject({ status: "awaiting_reply", replyBy: 5_000 });
    expect(waiting).toMatchObject({ status: "running", pendingApprovals: [] });
    expect(applyEvent(waiting, wait)).toEqual(waiting);

    const resumed = applyEvent(waiting, { type: "tool:update", toolCallId: "a1" });
    expect(tool(resumed)).toEqual({ ...tool(foldEvents([start])), status: "running" });
    expect(applyEvent(foldEvents([{ type: "run:start" }, start]), { type: "tool:update", toolCallId: "a1" })).toEqual(
      resumed,
    );
    const ended = applyEvent(resumed, { type: "tool:end", toolCallId: "a1", toolName: "ask", status: "ok" });
    expect(tool(ended)).toEqual({ ...tool(foldEvents([start])), status: "ok" });
    const direct = applyEvent(waiting, { type: "tool:end", toolCallId: "a1", toolName: "ask", status: "ok" });
    expect(direct).toEqual(ended);
    expect(applyEvent(ended, wait)).toEqual(ended);
    expect(agentWireEventSchema.parse(wait)).toEqual(wait);
  });

  it("ends aborted with a run that ends while it waits", () => {
    const view = foldEvents([{ type: "run:start" }, start, wait, { type: "run:end", reason: "aborted" }]);
    expect(tool(view)).toEqual({ ...tool(foldEvents([start])), status: "aborted" });
  });

  it("ignores a wait for a call the view does not hold", () => {
    const view = foldEvents([{ type: "run:start" }]);
    expect(applyEvent(view, wait)).toEqual(view);
  });
});

describe("a nested call's question", () => {
  const start: AgentWireEvent = {
    type: "tool:start",
    toolCallId: "cm-1",
    toolName: "codemode",
    label: "Code mode",
    tier: "exec",
    args: { code: "..." },
  };
  const question: AgentWireEvent = {
    type: "approval:request",
    toolCallId: "cm-1/c1",
    toolName: "remove",
    tier: "write",
    args: { key: "a" },
    parentToolCallId: "cm-1",
  };
  const decision: AgentWireEvent = { type: "approval:resolved", toolCallId: "cm-1/c1", approved: false, comment: "no" };
  const end = (status: "ok" | "aborted"): AgentWireEvent => ({
    type: "tool:end",
    toolCallId: "cm-1",
    toolName: "codemode",
    status,
  });
  const script = (view: AgentSessionView) => view.items.find((item): item is ToolItem => item.kind === "tool")!;
  const asked = foldEvents([{ type: "run:start" }, start, question]);

  it("waits under the call it was made under, which runs on, until it is decided", () => {
    expect(asked.items).toHaveLength(1);
    expect(script(asked)).toMatchObject({
      status: "running",
      nestedApprovals: [{ toolCallId: "cm-1/c1", toolName: "remove", tier: "write", args: { key: "a" } }],
    });
    expect(asked).toMatchObject({ status: "awaiting_approval", pendingApprovals: ["cm-1/c1"] });

    const decided = applyEvent(asked, decision);
    expect(script(decided)).toMatchObject({
      status: "running",
      nestedApprovals: [{ toolCallId: "cm-1/c1", approval: { approved: false, comment: "no" } }],
    });
    expect(decided).toMatchObject({ status: "running", pendingApprovals: [] });
    expect(applyEvent(asked, question)).toEqual(asked);
    expect(applyEvent(decided, question)).toEqual(decided);
    expect(applyEvent(decided, decision)).toEqual(decided);
  });

  it("ends with the call it was made under, decided or not, and with the run", () => {
    const ended = foldEvents([end("ok")], asked);
    expect(script(ended)).toEqual({ ...script(foldEvents([start])), status: "ok" });
    expect(ended).toMatchObject({ status: "running", pendingApprovals: [] });
    expect(foldEvents([decision, end("ok")], asked)).toEqual(ended);
    expect(foldEvents([question, decision], ended)).toEqual(ended);

    const aborted = applyEvent(asked, { type: "run:end", reason: "aborted" });
    expect(script(aborted)).toEqual({ ...script(foldEvents([start])), status: "aborted" });
    expect(aborted).toMatchObject({ status: "idle", pendingApprovals: [] });
  });

  it("is dropped when the view does not hold the call it was made under", () => {
    const view = foldEvents([{ type: "run:start" }]);
    expect(applyEvent(view, question)).toEqual(view);
    expect(agentWireEventSchema.parse(question)).toEqual(question);
  });
});

describe("a compaction", () => {
  it("shows while it goes on, then nothing, or why it failed until one succeeds; whatever it ran alongside", () => {
    const start: AgentWireEvent = { type: "compaction:start", reason: "manual" };
    const compacted: AgentWireEvent = { type: "session:compacted", messageId: "5", summary: "Earlier.", at: 4 };
    const failed: AgentWireEvent = { type: "compaction:end", error: "Summarization failed: overloaded" };
    expect(foldEvents([start]).compaction).toEqual({ status: "running", reason: "manual" });
    expect(foldEvents([start, compacted, { type: "compaction:end" }]).compaction).toBeUndefined();
    const view = foldEvents([start, failed]);
    expect(view.compaction).toEqual({ status: "failed", error: "Summarization failed: overloaded" });
    expect(foldEvents([...live, failed], view)).toEqual(foldEvents(live, view));
    expect(foldEvents([start, compacted, { type: "compaction:end" }], view).compaction).toBeUndefined();
    expect(() => agentWireEventSchema.parse({ type: "compaction:start", reason: "bored" })).toThrow();
  });
});

describe("a wrap-up", () => {
  it("shows from its start after the run's end until its end, which a next run's start does not stand for", () => {
    const start: AgentWireEvent = { type: "wrapup:start" };
    const end: AgentWireEvent = { type: "wrapup:end" };
    const wrapping = foldEvents([...live, start]);
    expect(wrapping).toEqual({ ...foldEvents(live), wrappingUp: true });
    expect(applyEvent(wrapping, end)).toEqual(foldEvents(live));
    expect(foldEvents([start, end, end], wrapping)).toEqual(applyEvent(wrapping, end));
    expect(applyEvent(wrapping, start)).toEqual(wrapping);
    expect(applyEvent(wrapping, { type: "run:start" })).toMatchObject({ status: "running", wrappingUp: true });
    expect(foldEvents([end, { type: "run:start" }], wrapping)).not.toHaveProperty("wrappingUp");
    expect(applyEvent(wrapping, { type: "stream:reset" })).toEqual(emptySessionView());
    expect(agentWireEventSchema.parse(start)).toEqual(start);
    expect(agentWireEventSchema.parse(end)).toEqual(end);
  });
});

describe("isBusy and canContinue", () => {
  const unanswered: AgentWireEvent[] = [
    { type: "run:start" },
    { type: "user", messageId: "1", text: "Count to a hundred", at: 1 },
    { type: "run:end", reason: "error", code: "turn_limit" },
  ];
  const answered = live;
  const running = answered.slice(0, 3);
  const awaitingApproval = answered.slice(0, 9);

  it("call a session busy while a run goes, waits for a decision, or wraps up, and not for a compaction", () => {
    expect(isBusy(emptySessionView())).toBe(false);
    expect(isBusy(foldEvents(running))).toBe(true);
    expect(isBusy(foldEvents(awaitingApproval))).toBe(true);
    expect(isBusy(foldEvents(answered))).toBe(false);
    const wrapping = foldEvents([...answered, { type: "wrapup:start" }]);
    expect(wrapping.status).toBe("idle");
    expect(isBusy(wrapping)).toBe(true);
    expect(isBusy(applyEvent(wrapping, { type: "wrapup:end" }))).toBe(false);
    expect(isBusy(foldEvents([...answered, { type: "compaction:start", reason: "manual" }]))).toBe(false);
  });

  it("offer to carry on a run that ended unanswered once the session is not busy, past compaction notes", () => {
    expect(canContinue(foldEvents(unanswered))).toBe(true);
    expect(canContinue(foldEvents(answered))).toBe(false);
    expect(canContinue(emptySessionView())).toBe(false);
    const compacted = foldEvents([...unanswered, { type: "session:compacted", messageId: "2", summary: "Counting." }]);
    expect(canContinue(compacted)).toBe(true);
    expect(canContinue(foldEvents([...unanswered, { type: "run:start" }]))).toBe(false);
    expect(canContinue(foldEvents([...unanswered, { type: "wrapup:start" }]))).toBe(false);
    const nothing: AgentWireEvent = { type: "run:end", reason: "error", code: "nothing_to_answer" };
    expect(canContinue(foldEvents([...unanswered, { type: "run:start" }, nothing]))).toBe(false);
    const aborted: AgentWireEvent = { type: "run:end", reason: "aborted", code: "aborted" };
    expect(canContinue(foldEvents([...unanswered.slice(0, 2), aborted]))).toBe(true);
  });
});

describe("delegateOf", () => {
  it("names the child session a delegate's call runs, from its start through its end", () => {
    const start: AgentWireEvent = {
      type: "tool:start",
      toolCallId: "d1",
      toolName: "research",
      label: "Research",
      tier: "delegate",
      args: { task: "Find a" },
    };
    const details = { sessionId: "12", agent: "researcher" };
    const running = foldEvents([{ type: "run:start" }, start, { type: "tool:update", toolCallId: "d1", details }]);
    const tool = (view: AgentSessionView) => view.items.find((item): item is ToolItem => item.kind === "tool")!;
    expect(delegateOf(tool(running))).toEqual(details);
    const ended = applyEvent(running, {
      type: "tool:end",
      toolCallId: "d1",
      toolName: "research",
      status: "ok",
      details,
    });
    expect(delegateOf(tool(ended))).toEqual(details);
    const other = foldEvents([{ type: "run:start" }, { ...start, toolCallId: "c1", toolName: "rm" }]);
    expect(delegateOf(tool(other))).toBeUndefined();
    const noted = applyEvent(other, { type: "tool:update", toolCallId: "c1", details: { sessionId: 12 } });
    expect(delegateOf(tool(noted))).toBeUndefined();
  });
});

describe("cursor", () => {
  it("round-trips its committed position and log place, and rejects foreign strings", () => {
    const positions = [
      { session: "7", entry: 0 },
      { session: "7", entry: 42, run: 40 },
      { session: "7", entry: 42, run: "*" as const },
      { session: "7", entry: 42, run: 40, log: { epoch: "0b6c7a8e1f", seq: 17 } },
      { session: "7", entry: 43, log: { epoch: "0b6c7a8e1f", seq: 0 } },
    ];
    for (const position of positions) {
      const cursor = encodeCursor(position);
      expect(decodeCursor(cursor)).toEqual(position);
      expect(cursorSchema.parse(cursor)).toBe(cursor);
    }
    expect(encodeCursor({ session: "7", entry: 42, run: 40, log: { epoch: "ab", seq: 3 } })).toBe("7.42.40.ab.3");
    for (const foreign of ["nope", "7.01.-", "7.1", "7.1.0", "a:1", "7.1.-.AB.1", "7.1.-.ab"]) {
      expect(decodeCursor(foreign), foreign).toBeUndefined();
    }
    expect(() => encodeCursor({ session: "has space", entry: 1 })).toThrow("Invalid cursor position");
  });
});
