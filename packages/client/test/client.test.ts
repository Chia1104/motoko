import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { foldEvents } from "@chia1104/motoko-wire";
import type { MotokoEvent, CallMethod, Cursor } from "@chia1104/motoko-wire";

import { motokoClient, MotokoError } from "../src/index.ts";
import type { FollowListener, MotokoSessionState, MotokoTransport } from "../src/index.ts";

async function uncaughtErrors(work: () => unknown): Promise<unknown[]> {
  const errors: unknown[] = [];
  const runners = process.listeners("uncaughtException");
  process.removeAllListeners("uncaughtException");
  process.on("uncaughtException", (error) => errors.push(error));
  try {
    await work();
    await new Promise((resolve) => setTimeout(resolve));
  } finally {
    process.removeAllListeners("uncaughtException");
    for (const runner of runners) process.on("uncaughtException", runner);
  }
  return errors;
}

interface MadeCall {
  readonly method: CallMethod;
  readonly params: unknown;
  readonly resolve: (result: unknown) => void;
  readonly reject: (error: MotokoError) => void;
}

interface MadeFollow {
  readonly sessionId: string;
  readonly from: () => Cursor | undefined;
  readonly listener: FollowListener;
  stopped: boolean;
}

class FakeTransport implements MotokoTransport {
  readonly calls: MadeCall[] = [];
  readonly follows: MadeFollow[] = [];
  readonly #liveAtOnce: boolean;

  constructor({ liveAtOnce = false } = {}) {
    this.#liveAtOnce = liveAtOnce;
  }

  call(method: CallMethod, params: unknown, signal: AbortSignal): Promise<unknown> {
    return new Promise((resolve, reject) => {
      const closed = () => reject(new MotokoError("connection_closed", "Closed"));
      if (signal.aborted) return closed();
      this.calls.push({ method, params, resolve, reject });
      signal.addEventListener("abort", closed);
    });
  }

  follow(sessionId: string, from: () => Cursor | undefined, listener: FollowListener): () => void {
    const follow: MadeFollow = { sessionId, from, listener, stopped: false };
    this.follows.push(follow);
    if (this.#liveAtOnce) listener.live();
    return () => {
      follow.stopped = true;
    };
  }

  last(method: CallMethod): MadeCall {
    const call = this.calls.findLast((made) => made.method === method);
    if (call === undefined) throw new Error(`No ${method} made`);
    return call;
  }
}

const run: readonly (readonly [Cursor, MotokoEvent])[] = [
  ["7.0.*" as Cursor, { type: "run:start" }],
  ["7.1.1" as Cursor, { type: "user", messageId: "1", text: "Hi" }],
  ["7.2.1" as Cursor, { type: "assistant:end", messageId: "2", text: "Hello.", stopReason: "stop" }],
  ["7.2.-" as Cursor, { type: "run:end", reason: "done" }],
];

const deliver = (follow: MadeFollow, events: typeof run) => {
  for (const [cursor, event] of events) follow.listener.event({ cursor, event });
};

describe("motokoClient", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("folds a followed session's events into its view, and tracks the follow's status across a drop", () => {
    const transport = new FakeTransport();
    const client = motokoClient(transport);
    expect(motokoClient(transport)).toBe(client);
    const heard: MotokoSessionState[] = [];
    client.follow("7", (state) => heard.push(state));
    const [follow] = transport.follows;
    expect(follow?.sessionId).toBe("7");
    expect(client.sessionState("7")).toMatchObject({ status: "connecting", view: { items: [] } });

    follow!.listener.live();
    deliver(follow!, run.slice(0, 2));
    follow!.listener.dropped();
    expect(client.sessionState("7").status).toBe("connecting");
    follow!.listener.live();
    deliver(follow!, run.slice(2));

    const state = client.sessionState("7");
    expect(state.view).toEqual(foldEvents(run.map(([, event]) => event)));
    expect(state.cursor).toBe("7.2.-");
    expect(state.status).toBe("live");
    expect(client.sessionState("7")).toBe(state);
    expect(heard.map((heardState) => heardState.status)).toEqual([
      "live",
      "live",
      "live",
      "connecting",
      "live",
      "live",
      "live",
    ]);
    expect(client.sessionState("8")).toMatchObject({ status: "connecting", view: { items: [] } });
  });

  it("hands the transport its own cursor, the one right after the last event it folded, to follow on from", () => {
    const transport = new FakeTransport();
    const client = motokoClient(transport);
    client.follow("7", () => undefined);
    const [follow] = transport.follows;
    expect(follow!.from()).toBeUndefined();

    follow!.listener.live();
    deliver(follow!, run.slice(0, 2));
    follow!.listener.dropped();
    expect(follow!.from()).toBe("7.1.1");
    expect(client.sessionState("7").cursor).toBe("7.1.1");
  });

  it("shares one follow among its followers, and keeps it five seconds after the last one leaves", () => {
    vi.useFakeTimers();
    const transport = new FakeTransport();
    const client = motokoClient(transport);
    const first = client.follow("7", () => undefined);
    const second = client.follow("7", () => undefined);
    expect(transport.follows).toHaveLength(1);
    const [follow] = transport.follows;
    follow!.listener.live();
    deliver(follow!, run.slice(0, 2));

    first();
    second();
    vi.advanceTimersByTime(4_999);
    deliver(follow!, run.slice(2));
    expect(follow!.stopped).toBe(false);
    expect(client.sessionState("7")).toMatchObject({ status: "live", cursor: "7.2.-" });
    const heard: MotokoSessionState[] = [];
    const back = client.follow("7", (state) => heard.push(state));
    expect(transport.follows).toHaveLength(1);
    follow!.listener.dropped();
    expect(heard).toMatchObject([{ status: "connecting", cursor: "7.2.-" }]);

    back();
    vi.advanceTimersByTime(4_999);
    expect(follow!.stopped).toBe(false);
    vi.advanceTimersByTime(1);
    expect(follow!.stopped).toBe(true);
    expect(client.sessionState("7")).toMatchObject({ status: "connecting", view: { items: [] } });
    expect(client.sessionState("7").cursor).toBeUndefined();
    client.follow("7", () => undefined);
    expect(transport.follows).toHaveLength(2);
    expect(transport.follows[1]!.from()).toBeUndefined();
  });

  it("keeps a follow as long as its lingerMs says after the last follower leaves, and refuses one out of range", () => {
    vi.useFakeTimers();
    const transport = new FakeTransport();
    const client = motokoClient(transport, { lingerMs: 100 });
    const leave = client.follow("7", () => undefined);
    leave();
    vi.advanceTimersByTime(99);
    expect(transport.follows[0]!.stopped).toBe(false);
    vi.advanceTimersByTime(1);
    expect(transport.follows[0]!.stopped).toBe(true);
    expect(() => motokoClient(new FakeTransport(), { lingerMs: -1 })).toThrow(/`lingerMs`/);
  });

  it("keeps the images it read last up to imageCacheBytes, and drops them at deleteSession and close", async () => {
    const transport = new FakeTransport();
    const client = motokoClient(transport, { imageCacheBytes: 8 });
    const reads = () => transport.calls.filter((call) => call.method === "image").length;
    const read = async (sessionId: string, ref: string, data: string | null) => {
      const before = reads();
      const image = client.image(sessionId, { mimeType: "image/png", ref });
      if (reads() > before) transport.last("image").resolve(data === null ? null : { data });
      return image;
    };
    expect(await read("7", "a", "AAAA")).toEqual({ mimeType: "image/png", data: "AAAA" });
    await read("7", "b", "BBBB");
    await read("7", "a", "AAAA");
    expect(reads()).toBe(2);
    // Keeping c passes 8 bytes, so b goes, the image read longest ago.
    await read("7", "c", "CCCC");
    await read("7", "a", "AAAA");
    expect(reads()).toBe(3);
    await read("7", "b", "BBBB");
    expect(reads()).toBe(4);
    // An image not found is not kept.
    expect(await read("7", "gone", null)).toBeUndefined();
    await read("7", "gone", null);
    expect(reads()).toBe(6);
    await read("8", "a", "AAAA");
    const deleting = client.deleteSession("7");
    transport.last("deleteSession").resolve(null);
    await deleting;
    await read("7", "a", "AAAA");
    expect(reads()).toBe(8);
    client.close();
    await expect(client.image("8", { mimeType: "image/png", ref: "a" })).rejects.toMatchObject({
      code: "connection_closed",
    });
    expect(() => motokoClient(new FakeTransport(), { imageCacheBytes: -1 })).toThrow(/`imageCacheBytes`/);
  });

  it("counts a follower who leaves twice as leaving once", () => {
    vi.useFakeTimers();
    const transport = new FakeTransport();
    const client = motokoClient(transport);
    const leave = client.follow("7", () => undefined);
    leave();
    leave();
    client.follow("7", () => undefined);

    vi.advanceTimersByTime(5_000);
    expect(transport.follows).toHaveLength(1);
    expect(transport.follows[0]!.stopped).toBe(false);
  });

  it("takes a leave as only its own follow's, though the listener follows the session again", () => {
    vi.useFakeTimers();
    const transport = new FakeTransport();
    const client = motokoClient(transport);
    const heard: MotokoSessionState["status"][] = [];
    const listener = (state: MotokoSessionState) => heard.push(state.status);
    const leave = client.follow("7", listener);
    leave();
    client.follow("7", listener);
    leave();

    transport.follows[0]!.listener.live();
    expect(heard).toEqual(["live"]);
    vi.advanceTimersByTime(5_000);
    expect(transport.follows[0]!.stopped).toBe(false);
  });

  it("follows the session afresh for a later follower when the transport throws as it starts the follow", () => {
    const transport = new FakeTransport();
    const client = motokoClient(transport);
    const refused = new Error("Cannot follow now");
    const follow = transport.follow.bind(transport);
    transport.follow = () => {
      throw refused;
    };
    expect(() => client.follow("7", () => undefined)).toThrow(refused);
    expect(client.sessionState("7")).toMatchObject({ status: "connecting", view: { items: [] } });

    transport.follow = follow;
    const heard: MotokoSessionState["status"][] = [];
    client.follow("7", (state) => heard.push(state.status));
    expect(transport.follows).toHaveLength(1);
    transport.follows[0]!.listener.live();
    expect(heard).toEqual(["live"]);
  });

  it("keeps no follow the server ended once nobody follows it", () => {
    vi.useFakeTimers();
    const transport = new FakeTransport();
    const client = motokoClient(transport);
    const leave = client.follow("7", () => undefined);
    const [endedFirst] = transport.follows;
    endedFirst!.listener.ended(new MotokoError("session_not_found", "Gone"));
    leave();
    expect(endedFirst!.stopped).toBe(true);
    expect(client.sessionState("7").status).toBe("connecting");

    client.follow("8", () => undefined)();
    const [, endedWhileKept] = transport.follows;
    expect(endedWhileKept!.stopped).toBe(false);
    endedWhileKept!.listener.ended(new MotokoError("session_not_found", "Gone"));
    expect(endedWhileKept!.stopped).toBe(true);
    expect(client.sessionState("8").status).toBe("connecting");
    expect(vi.getTimerCount()).toBe(0);
  });

  it("tells every follower each state though one before it throws, and reports what that one threw", async () => {
    const transport = new FakeTransport();
    const client = motokoClient(transport);
    const heard: MotokoSessionState["status"][] = [];

    const thrown = await uncaughtErrors(() => {
      client.follow("7", (state) => {
        throw new Error(`Not ready for ${state.status}`);
      });
      client.follow("7", (state) => heard.push(state.status));
      const [follow] = transport.follows;
      follow!.listener.live();
      deliver(follow!, run.slice(0, 1));
      follow!.listener.dropped();
      follow!.listener.ended(new MotokoError("session_not_found", "Gone"));
    });

    expect(heard).toEqual(["live", "live", "connecting", "ended"]);
    expect(thrown).toEqual([
      new Error("Not ready for live"),
      new Error("Not ready for live"),
      new Error("Not ready for connecting"),
      new Error("Not ready for ended"),
    ]);
  });

  it("tells the first follower of a session what the transport says as it starts the follow", () => {
    const transport = new FakeTransport({ liveAtOnce: true });
    const client = motokoClient(transport);
    const heard: MotokoSessionState["status"][] = [];
    client.follow("7", (state) => heard.push(state.status));

    expect(heard).toEqual(["live"]);
    expect(client.sessionState("7").status).toBe("live");
  });

  it("stops a follow whose first follower closes the client as the transport starts it", () => {
    const transport = new FakeTransport({ liveAtOnce: true });
    const client = motokoClient(transport);
    client.follow("7", () => client.close());

    expect(transport.follows[0]!.stopped).toBe(true);
    expect(client.sessionState("7").status).toBe("connecting");
  });

  it("keeps a follow the server ended ended, with its error, for every follower of it", () => {
    const transport = new FakeTransport();
    const client = motokoClient(transport);
    client.follow("7", () => undefined);
    const [follow] = transport.follows;
    follow!.listener.live();
    follow!.listener.ended(new MotokoError("session_not_found", "Gone"));

    client.follow("7", () => undefined);
    expect(transport.follows).toHaveLength(1);
    expect(client.sessionState("7").status).toBe("ended");
    expect(client.sessionState("7").error).toMatchObject({ code: "session_not_found" });
    expect(client.sessionState("7").error).toBeInstanceOf(MotokoError);
  });

  it("sends each call's params as the protocol's, and answers with its parsed result", async () => {
    const transport = new FakeTransport();
    const client = motokoClient(transport);

    const created = client.createSession();
    transport.last("createSession").resolve({ id: "9", createdAt: 5, updatedAt: 5, status: "idle", extra: true });
    expect(await created).toEqual({ id: "9", createdAt: 5, updatedAt: 5, status: "idle" });

    void client.createSession();
    void client.createSession({ requestId: "c-1" });
    const made = transport.calls.filter((call) => call.method === "createSession");
    const [first, second, named] = made.map(({ params }) => params as { readonly requestId?: unknown });
    expect(first?.requestId).toEqual(expect.any(String));
    expect(second?.requestId).toEqual(expect.any(String));
    expect(second?.requestId).not.toBe(first?.requestId);
    expect(named).toEqual({ requestId: "c-1" });
    for (const call of made.slice(1)) call.resolve({ id: "9", createdAt: 5, updatedAt: 5, status: "idle" });

    const listed = client.listSessions();
    transport.last("listSessions").resolve([{ id: "9", createdAt: 5, updatedAt: 5, status: "idle" }]);
    expect(await listed).toEqual([{ id: "9", createdAt: 5, updatedAt: 5, status: "idle" }]);

    const submitted = client.submit("7", { text: "Go", requestId: "r-1", whenBusy: "reject" });
    expect(transport.last("submit").params).toEqual({
      sessionId: "7",
      text: "Go",
      requestId: "r-1",
      whenBusy: "reject",
    });
    transport.last("submit").resolve({ submissionId: "s-1" });
    expect(await submitted).toEqual({ submissionId: "s-1" });

    const decisions = [{ toolCallId: "t-1", approved: false, comment: "No" }];
    const decided = client.approve("7", decisions);
    expect(transport.last("approve").params).toEqual({ sessionId: "7", decisions });
    transport.last("approve").resolve([{ toolCallId: "t-1", outcome: "applied" }]);
    expect(await decided).toEqual([{ toolCallId: "t-1", outcome: "applied" }]);

    const replyTo = { scope: { kind: "notes", name: "alice" }, sessionId: "3", toolCallId: "q-1", token: "t" };
    const asked = client.submit("7", { text: "Why?", requestId: "r-2", replyTo });
    expect(transport.last("submit").params).toEqual({ sessionId: "7", text: "Why?", requestId: "r-2", replyTo });
    transport.last("submit").resolve({ submissionId: "s-2" });
    expect(await asked).toEqual({ submissionId: "s-2" });

    const replied = client.reply("3", { toolCallId: "q-1", token: "t", text: "Because.", isError: false });
    expect(transport.last("reply").params).toEqual({
      sessionId: "3",
      toolCallId: "q-1",
      token: "t",
      text: "Because.",
      isError: false,
    });
    transport.last("reply").resolve({ outcome: "already_replied" });
    expect(await replied).toEqual({ outcome: "already_replied" });

    const steered = client.submit("7", { text: "This way", requestId: "r-3", whenBusy: "steer" });
    expect(transport.last("submit").params).toEqual({
      sessionId: "7",
      text: "This way",
      requestId: "r-3",
      whenBusy: "steer",
    });
    transport.last("submit").resolve({ submissionId: "s-3" });
    expect(await steered).toEqual({ submissionId: "s-3" });

    const continued = client.continue("7", { requestId: "r-4" });
    expect(transport.last("continue").params).toEqual({ sessionId: "7", requestId: "r-4" });
    transport.last("continue").resolve({ submissionId: "s-4" });
    expect(await continued).toEqual({ submissionId: "s-4" });
    const fresh = client.continue("7");
    expect(transport.last("continue").params).toEqual({ sessionId: "7", requestId: expect.any(String) });
    transport.last("continue").resolve({ submissionId: "s-5" });
    await fresh;

    const withdrawn = client.withdraw("7", "s-3");
    expect(transport.last("withdraw").params).toEqual({ sessionId: "7", submissionId: "s-3" });
    transport.last("withdraw").resolve({ outcome: "already_placed" });
    expect(await withdrawn).toEqual({ outcome: "already_placed" });

    const aborted = client.abort("7");
    expect(transport.last("abort").params).toEqual({ sessionId: "7" });
    transport.last("abort").resolve(null);
    await expect(aborted).resolves.toBeUndefined();

    const compacted = client.compact("7", "Keep the decisions.");
    expect(transport.last("compact").params).toEqual({ sessionId: "7", instructions: "Keep the decisions." });
    transport.last("compact").resolve(null);
    await expect(compacted).resolves.toBeUndefined();
    const bare = client.compact("7");
    expect(transport.last("compact").params).toEqual({ sessionId: "7" });
    transport.last("compact").resolve(null);
    await bare;

    const deleted = client.deleteSession("7");
    expect(transport.last("deleteSession").params).toEqual({ sessionId: "7" });
    transport.last("deleteSession").resolve(null);
    await expect(deleted).resolves.toBeUndefined();
  });

  it("rejects with the transport's refusal, and a result that is not the call's as internal", async () => {
    const transport = new FakeTransport();
    const client = motokoClient(transport);

    const busy = client.submit("7", { text: "Go", requestId: "r-1", whenBusy: "reject" });
    transport.last("submit").reject(new MotokoError("session_busy", "Session 7 is busy"));
    const refusal = await busy.catch((error: unknown) => error);
    expect(refusal).toBeInstanceOf(MotokoError);
    expect(refusal).toMatchObject({ code: "session_busy" });

    const malformed = client.createSession();
    transport.last("createSession").resolve({ id: 9 });
    await expect(malformed).rejects.toMatchObject({ code: "internal" });
  });

  it("rejects what is pending when it is closed, stops its follows, and a later client of the transport starts afresh", async () => {
    vi.useFakeTimers();
    const transport = new FakeTransport();
    const client = motokoClient(transport);
    client.follow("7", () => undefined);
    transport.follows[0]!.listener.live();
    client.follow("8", () => undefined)();
    const pending = client.listSessions();

    client.close();
    await expect(pending).rejects.toMatchObject({ code: "connection_closed" });
    expect(transport.follows.map(({ stopped }) => stopped)).toEqual([true, true]);
    expect(vi.getTimerCount()).toBe(0);
    await expect(client.createSession()).rejects.toMatchObject({ code: "connection_closed" });

    const next = motokoClient(transport);
    expect(next).not.toBe(client);
    expect(next.sessionState("7").status).toBe("connecting");
  });
});

describe("the session list", () => {
  const answersArrive = () => new Promise((resolve) => setTimeout(resolve, 0));
  const session = (id: string, createdAt = Number(id)) => ({ id, createdAt, updatedAt: createdAt, status: "idle" });
  const listings = (transport: FakeTransport) => transport.calls.filter(({ method }) => method === "listSessions");

  it("is listed for its first watcher alone, and again for the first after all left", async () => {
    const transport = new FakeTransport();
    const client = motokoClient(transport);
    const heard: unknown[] = [];

    const leave = client.watchSessions((state) => heard.push(state));
    expect(listings(transport)).toHaveLength(1);
    expect(client.sessionsState()).toEqual({ loading: true });
    transport.last("listSessions").resolve([session("1"), session("2")]);
    await answersArrive();
    const second = client.watchSessions(() => undefined);
    expect(listings(transport)).toHaveLength(1);
    const listed = client.sessionsState();
    expect(listed).toEqual({ sessions: [session("1"), session("2")], loading: false, error: undefined });
    expect(heard.at(-1)).toBe(listed);
    expect(client.sessionsState()).toBe(listed);

    leave();
    second();
    client.watchSessions(() => undefined);
    expect(listings(transport)).toHaveLength(2);
    expect(client.sessionsState()).toEqual({ sessions: [session("1"), session("2")], loading: true, error: undefined });
  });

  it("takes this client's own creates and deletes as they answer, oldest first in whatever order they answer", async () => {
    const transport = new FakeTransport();
    const client = motokoClient(transport);
    client.watchSessions(() => undefined);
    transport.last("listSessions").resolve([session("1"), session("2")]);
    await answersArrive();

    const created = client.createSession();
    transport.last("createSession").resolve(session("3"));
    await created;
    const deleted = client.deleteSession("1");
    expect(client.sessionsState().sessions).toEqual([session("1"), session("2"), session("3")]);
    transport.last("deleteSession").resolve(null);
    await deleted;
    expect(client.sessionsState().sessions).toEqual([session("2"), session("3")]);

    const again = client.createSession({ requestId: "c-1" });
    transport.last("createSession").resolve(session("2"));
    await again;
    expect(client.sessionsState().sessions).toEqual([session("2"), session("3")]);

    const refused = client.deleteSession("2");
    transport.last("deleteSession").reject(new MotokoError("forbidden", "No"));
    await expect(refused).rejects.toMatchObject({ code: "forbidden" });
    expect(client.sessionsState().sessions).toEqual([session("2"), session("3")]);

    const fourth = client.createSession();
    const fourthCall = transport.last("createSession");
    const fifth = client.createSession();
    transport.last("createSession").resolve(session("5"));
    await fifth;
    fourthCall.resolve(session("4"));
    await fourth;
    expect(client.sessionsState().sessions).toEqual([session("2"), session("3"), session("4"), session("5")]);
  });

  it("shows a create or delete that answered while a listing sent before it was under way", async () => {
    const transport = new FakeTransport();
    const client = motokoClient(transport);
    client.watchSessions(() => undefined);
    const first = transport.last("listSessions");

    const created = client.createSession();
    transport.last("createSession").resolve(session("3"));
    await created;
    const deleted = client.deleteSession("1");
    transport.last("deleteSession").resolve(null);
    await deleted;
    expect(client.sessionsState().sessions).toBeUndefined();
    first.resolve([session("1"), session("2")]);
    await answersArrive();
    expect(client.sessionsState().sessions).toEqual([session("2"), session("3")]);

    const next = client.listSessions();
    transport.last("listSessions").resolve([session("2"), session("4")]);
    await next;
    expect(client.sessionsState().sessions).toEqual([session("2"), session("4")]);
  });

  it("shows nothing of a listing that answers after one sent later, nor of its failure", async () => {
    const transport = new FakeTransport();
    const client = motokoClient(transport);
    const older = client.listSessions();
    const created = client.createSession();
    transport.last("createSession").resolve(session("3"));
    await created;
    const newer = client.listSessions();

    transport.last("listSessions").resolve([session("3")]);
    await newer;
    expect(client.sessionsState()).toEqual({ sessions: [session("3")], loading: true, error: undefined });
    listings(transport)[0]!.resolve([session("1")]);
    await older;
    expect(client.sessionsState()).toEqual({ sessions: [session("3")], loading: false, error: undefined });

    const stale = client.listSessions();
    const created2 = client.createSession();
    transport.last("createSession").resolve(session("4"));
    await created2;
    const fresh = client.listSessions();
    transport.last("listSessions").resolve([session("3"), session("4")]);
    await fresh;
    listings(transport)[2]!.reject(new MotokoError("connection_closed", "Closed"));
    await expect(stale).rejects.toMatchObject({ code: "connection_closed" });
    expect(client.sessionsState()).toEqual({
      sessions: [session("3"), session("4")],
      loading: false,
      error: undefined,
    });

    const behind = client.listSessions();
    const ahead = client.listSessions();
    listings(transport)[5]!.resolve([session("3"), session("4"), session("5")]);
    await ahead;
    listings(transport)[4]!.resolve([session("3")]);
    await behind;
    expect(client.sessionsState().sessions).toEqual([session("3"), session("4"), session("5")]);

    const failing = client.listSessions();
    const answering = client.listSessions();
    listings(transport)[7]!.resolve([session("3")]);
    await answering;
    listings(transport)[6]!.reject(new MotokoError("connection_closed", "Closed"));
    await expect(failing).rejects.toMatchObject({ code: "connection_closed" });
    expect(client.sessionsState()).toEqual({ sessions: [session("3")], loading: false, error: undefined });
  });

  it("keeps the sessions it knew when a listing fails, with its error until one answers", async () => {
    const transport = new FakeTransport();
    const client = motokoClient(transport);
    client.watchSessions(() => undefined);
    transport.last("listSessions").resolve([session("1")]);
    await answersArrive();

    const failed = client.listSessions();
    transport.last("listSessions").reject(new MotokoError("forbidden", "Signed out"));
    await expect(failed).rejects.toMatchObject({ code: "forbidden" });
    expect(client.sessionsState()).toMatchObject({ sessions: [session("1")], loading: false });
    expect(client.sessionsState().error).toMatchObject({ code: "forbidden" });

    const listed = client.listSessions();
    transport.last("listSessions").resolve([session("1"), session("2")]);
    await listed;
    expect(client.sessionsState()).toEqual({
      sessions: [session("1"), session("2")],
      loading: false,
      error: undefined,
    });
  });

  it("takes a rename as it answered, and titles an untitled session as the server answered its submit", async () => {
    const transport = new FakeTransport();
    const client = motokoClient(transport);
    client.watchSessions(() => undefined);
    transport.last("listSessions").resolve([session("1"), { ...session("2"), title: "Named" }, session("3")]);
    await answersArrive();

    const renamed = client.renameSession("1", "  Trip ");
    expect(transport.last("renameSession").params).toEqual({ sessionId: "1", title: "  Trip " });
    transport.last("renameSession").resolve({ ...session("1"), title: "Trip", metadata: { pinned: true } });
    expect(await renamed).toEqual({ ...session("1"), title: "Trip", metadata: { pinned: true } });

    for (const [sessionId, text, title] of [
      ["2", "Hello", "Named"],
      ["3", "  Plan\nthe  day ", "Plan the day"],
      ["3", "Later", "Plan the day"],
    ] as const) {
      const submitted = client.submit(sessionId, { text, requestId: `r-${sessionId}` });
      transport.last("submit").resolve({ submissionId: "s", title });
      await submitted;
    }
    const replyTo = { scope: { kind: "notes", name: "bob" }, sessionId: "9", toolCallId: "q", token: "t" };
    const listedAsk = client.createSession();
    transport.last("createSession").resolve(session("4"));
    await listedAsk;
    const asked = client.submit("4", { text: "Why?", requestId: "r-4", replyTo });
    transport.last("submit").resolve({ submissionId: "s" });
    await asked;
    expect(client.sessionsState().sessions?.map(({ id, title }) => [id, title])).toEqual([
      ["1", "Trip"],
      ["2", "Named"],
      ["3", "Plan the day"],
      ["4", undefined],
    ]);

    const reset = client.renameSession("1", null);
    transport.last("renameSession").resolve(session("1"));
    await reset;
    expect(client.sessionsState().sessions?.[0]).toEqual(session("1"));

    const listedFifth = client.createSession();
    transport.last("createSession").resolve(session("5"));
    await listedFifth;
    const first = client.submit("5", { text: "First", requestId: "r-5a" });
    const firstCall = transport.last("submit");
    const second = client.submit("5", { text: "Second", requestId: "r-5b" });
    transport.last("submit").resolve({ submissionId: "s-5b", title: "First" });
    await second;
    firstCall.resolve({ submissionId: "s-5a", title: "First" });
    await first;
    expect(client.sessionsState().sessions?.at(-1)?.title).toBe("First");
  });

  it("starts a session with its first message under one request ID, and lists it once it is made", async () => {
    const transport = new FakeTransport();
    const client = motokoClient(transport);
    client.watchSessions(() => undefined);
    transport.last("listSessions").resolve([]);
    await answersArrive();

    const started = client.startSession({ text: "Hi", requestId: "r-1" });
    expect(transport.last("createSession").params).toEqual({ requestId: "r-1" });
    transport.last("createSession").resolve(session("5"));
    await answersArrive();
    expect(client.sessionsState().sessions).toEqual([session("5")]);
    expect(transport.last("submit").params).toEqual({ sessionId: "5", text: "Hi", requestId: "r-1" });
    transport.last("submit").resolve({ submissionId: "s-1", title: "Hi" });
    expect(await started).toEqual({ session: session("5"), submissionId: "s-1" });
    expect(client.sessionsState().sessions).toEqual([{ ...session("5"), title: "Hi" }]);

    void client.startSession({ text: "Again" });
    const { requestId } = transport.last("createSession").params as { readonly requestId: string };
    expect(requestId).toEqual(expect.any(String));
    expect(requestId).not.toBe("r-1");
    transport.last("createSession").resolve(session("6"));
    await answersArrive();
    expect(transport.last("submit").params).toEqual({ sessionId: "6", text: "Again", requestId });
  });
});
