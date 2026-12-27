import type { Connection, WSMessage } from "agents/lifecycle";
import * as z from "zod";

import { callErrorOf, InstanceClosedError, InvalidCursorError, runCall } from "@chia1104/motoko-core";
import type { MotokoInstance, SessionOptions, StorageScope } from "@chia1104/motoko-core";
import { cursorSchema, decodeCursor, publicEvent } from "@chia1104/motoko-wire";
import type { CallError, Cursor, PresentEvent } from "@chia1104/motoko-wire";
import { callFrameSchema, motokoCalls, motokoFrame } from "@chia1104/motoko-wire/socket";
import type {
  MotokoCall,
  MotokoErrorBody,
  MotokoErrorCode,
  MotokoMethod,
  ServerFrame,
} from "@chia1104/motoko-wire/socket";

/**
 * The connections Motoko serves, either the `Agent` itself or the `WebSockets` capability of a plain Durable Object.
 * Motoko reads the connections, their state and the SDK's readonly mark by the name each one gives it. The app's own
 * frames on them stay the app's.
 */
export type MotokoConnections = { getConnections(): Iterable<Connection> } & (
  | { isConnectionReadonly(connection: Connection): boolean }
  | { isReadonly(connection: Connection): boolean }
);

/** Decides whether `connection` may make `call`. A call it refuses is answered `forbidden` and runs nothing. */
export type MotokoAuthorize = (connection: Connection, call: MotokoCall) => boolean | Promise<boolean>;

/** What a session `createSession` on `connection` makes runs with, as the object chooses it: core's `runCall`'s. */
export type MotokoSessionOptions = (
  connection: Connection,
) => Omit<SessionOptions, "requestId"> | Promise<Omit<SessionOptions, "requestId">>;

/** The app's decisions on the calls of a connection, and on what its clients read of the events. */
export interface MotokoSocketOptions {
  readonly authorize?: MotokoAuthorize | undefined;
  readonly sessionOptions?: MotokoSessionOptions | undefined;
  readonly present?: PresentEvent | undefined;
}

const STATE_KEY = "motoko";

/** The most sessions one connection may follow. This keeps its state well inside the attachment's 16 KiB. */
export const MAX_SUBSCRIPTIONS = 8;

const followedSchema = z.record(z.string(), cursorSchema.nullable());

class RequestError extends Error {
  readonly code: MotokoErrorCode;
  constructor(code: MotokoErrorCode, message: string) {
    super(message);
    this.code = code;
  }
}

function send(connection: Connection, frame: ServerFrame): boolean {
  if (connection.readyState !== WebSocket.OPEN) return false;
  try {
    connection.send(JSON.stringify(frame));
    return true;
  } catch {
    return false;
  }
}

function followedOf(connection: Connection): Record<string, Cursor | null> {
  const state: unknown = connection.state;
  if (typeof state !== "object" || state === null || !(STATE_KEY in state)) return {};
  const parsed = followedSchema.safeParse((state as Record<string, unknown>)[STATE_KEY]);
  return parsed.success ? parsed.data : {};
}

interface Reader {
  readonly stop: AbortController;
  cursor: Cursor | null;
}

export class MotokoSockets {
  readonly #connections: MotokoConnections;
  readonly #instance: () => MotokoInstance;
  readonly #report: (error: unknown) => void;
  readonly #authorize: MotokoAuthorize | undefined;
  readonly #sessionOptions: MotokoSessionOptions | undefined;
  readonly #present: PresentEvent;
  readonly #readers = new Map<Connection, Map<string, Reader>>();

  constructor(
    connections: MotokoConnections,
    instance: () => MotokoInstance,
    report: (error: unknown) => void,
    { authorize, sessionOptions, present = publicEvent }: MotokoSocketOptions = {},
  ) {
    this.#connections = connections;
    this.#instance = instance;
    this.#report = report;
    this.#authorize = authorize;
    this.#sessionOptions = sessionOptions;
    this.#present = present;
  }

  reattach(): void {
    for (const connection of this.#connections.getConnections()) {
      for (const [sessionId, cursor] of Object.entries(followedOf(connection))) {
        if (!this.#readersOf(connection).has(sessionId)) this.#follow(connection, sessionId, cursor);
      }
    }
  }

  message(ws: WebSocket, message: WSMessage): boolean {
    const raw = motokoFrame(message);
    if (raw === undefined) return false;
    const connection = this.#connectionOf(ws);
    if (connection === undefined) return false;
    const call = callFrameSchema.safeParse(raw);
    if (!call.success) {
      const id = typeof raw.id === "string" ? raw.id : undefined;
      const error: MotokoErrorBody = { code: "invalid_request", message: z.prettifyError(call.error) };
      if (id !== undefined) send(connection, { type: "motoko:error", id, error });
      return true;
    }
    void this.#answer(connection, call.data.id, call.data.method, call.data.params);
    return true;
  }

  closed(ws: WebSocket): void {
    // SAFETY: a connection is its WebSocket with the SDK's fields added, and the map is keyed by that one object.
    const connection = ws as Connection;
    for (const reader of this.#readers.get(connection)?.values() ?? []) reader.stop.abort();
    this.#readers.delete(connection);
  }

  dispose(): void {
    for (const readers of this.#readers.values()) for (const reader of readers.values()) reader.stop.abort();
    this.#readers.clear();
  }

  #connectionOf(ws: WebSocket): Connection | undefined {
    for (const connection of this.#connections.getConnections()) if (connection === ws) return connection;
    return undefined;
  }

  #readersOf(connection: Connection): Map<string, Reader> {
    let readers = this.#readers.get(connection);
    if (readers === undefined) {
      readers = new Map();
      this.#readers.set(connection, readers);
    }
    return readers;
  }

  async #answer(connection: Connection, id: string, method: MotokoMethod, params: unknown): Promise<void> {
    try {
      const call = parsedCall(method, params);
      if (call instanceof z.ZodError) throw new RequestError("invalid_request", z.prettifyError(call));
      if (motokoCalls[method].writes && this.#isReadonly(connection)) {
        throw new RequestError("forbidden", "A readonly connection only follows sessions");
      }
      const allowed = this.#authorize === undefined || (await this.#authorize(connection, call)) === true;
      if (connection.readyState !== WebSocket.OPEN) return;
      if (!allowed) throw new RequestError("forbidden", `This connection may not ${method}`);
      const outcome = this.#run(connection, call);
      // `subscribe`'s result is no promise, and goes out in this turn, before the first event of the reader it started.
      const result = outcome instanceof Promise ? await outcome : outcome;
      send(connection, { type: "motoko:result", id, result });
    } catch (error) {
      send(connection, { type: "motoko:error", id, error: this.#errorOf(error) });
    }
  }

  #isReadonly(connection: Connection): boolean {
    const connections = this.#connections;
    return "isConnectionReadonly" in connections
      ? connections.isConnectionReadonly(connection)
      : connections.isReadonly(connection);
  }

  #run(connection: Connection, call: MotokoCall): unknown {
    switch (call.method) {
      case "subscribe":
        this.#subscribe(connection, call.params);
        return null;
      case "unsubscribe":
        this.#unfollow(connection, call.params.sessionId);
        return null;
      default: {
        const sessionOptions = this.#sessionOptions;
        return runCall(
          this.#instance(),
          call,
          sessionOptions === undefined ? {} : { sessionOptions: () => sessionOptions(connection) },
        );
      }
    }
  }

  #subscribe(connection: Connection, { sessionId, from }: MotokoCall<"subscribe">["params"]) {
    if (from !== undefined && decodeCursor(from)?.session !== sessionId) throw new InvalidCursorError(from);
    const readers = this.#readersOf(connection);
    if (!readers.has(sessionId) && readers.size >= MAX_SUBSCRIPTIONS) {
      throw new RequestError("too_many_subscriptions", `A connection follows at most ${MAX_SUBSCRIPTIONS} sessions`);
    }
    readers.get(sessionId)?.stop.abort();
    this.#follow(connection, sessionId, from ?? null);
  }

  #errorOf(error: unknown): MotokoErrorBody {
    if (error instanceof RequestError) return { code: error.code, message: error.message };
    return this.#callErrorOf(error);
  }

  #callErrorOf(error: unknown): CallError {
    const known = callErrorOf(error);
    if (known !== undefined) return known;
    this.#report(error);
    return { code: "internal", message: "Internal error" };
  }

  #follow(connection: Connection, sessionId: string, from: Cursor | null) {
    const reader: Reader = { stop: new AbortController(), cursor: from };
    this.#readersOf(connection).set(sessionId, reader);
    this.#store(connection);
    void this.#read(connection, sessionId, reader);
  }

  #unfollow(connection: Connection, sessionId: string) {
    const readers = this.#readers.get(connection);
    const reader = readers?.get(sessionId);
    if (readers === undefined || reader === undefined) return;
    reader.stop.abort();
    readers.delete(sessionId);
    this.#store(connection);
  }

  async #read(connection: Connection, sessionId: string, reader: Reader): Promise<void> {
    const { signal } = reader.stop;
    try {
      const endRead = closeAfterTwoEmptyReads(this.#instance().scope);
      for (;;) {
        const from = reader.cursor ?? undefined;
        const events = this.#instance()
          .session(sessionId)
          .events({ ...(from !== undefined && { from }), signal });
        let sent = false;
        for await (const { cursor, event } of events) {
          if (signal.aborted) return;
          const shown = this.#present(event);
          if (!send(connection, { type: "motoko:event", sessionId, cursor, event: shown })) return;
          sent = true;
          reader.cursor = cursor;
          this.#store(connection);
        }
        if (signal.aborted) return;
        endRead(sent);
      }
    } catch (error) {
      if (signal.aborted) return;
      this.#unfollow(connection, sessionId);
      send(connection, { type: "motoko:ended", sessionId, error: this.#callErrorOf(error) });
    }
  }

  #store(connection: Connection) {
    const followed = Object.fromEntries(
      [...(this.#readers.get(connection) ?? [])].map(([sessionId, reader]) => [sessionId, reader.cursor]),
    );
    try {
      connection.setState((state: unknown) => {
        if (state !== null && (typeof state !== "object" || Array.isArray(state))) return state;
        const { [STATE_KEY]: _previous, ...rest } = (state ?? {}) as Record<string, unknown>;
        if (Object.keys(followed).length > 0) return { ...rest, [STATE_KEY]: followed };
        return Object.keys(rest).length > 0 ? rest : null;
      });
    } catch (error) {
      // The attachment refused the state as too large together with the app's state. The follows then last only as
      // long as this isolate.
      this.#report(error);
    }
  }
}

function parsedCall<M extends MotokoMethod>(method: M, raw: unknown): MotokoCall<M> | z.ZodError {
  const params = motokoCalls[method].params.safeParse(raw);
  if (!params.success) return params.error;
  const call: MotokoCall<M> = { method, params: params.data };
  return call;
}

function closeAfterTwoEmptyReads(scope: StorageScope): (sent: boolean) => void {
  let lastWasEmpty = false;
  return (sent) => {
    if (!sent && lastWasEmpty) throw new InstanceClosedError(scope, "closed");
    lastWasEmpty = !sent;
  };
}
