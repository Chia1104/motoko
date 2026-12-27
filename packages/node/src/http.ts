import * as z from "zod";

import {
  callErrorOf,
  countOption,
  InstanceClosedError,
  InvalidCursorError,
  msOption,
  runCall,
} from "@chia1104/motoko-core";
import type {
  AgentDefinition,
  MotokoInstance,
  MotokoRuntime,
  RunCallOptions,
  SessionOptions,
  StorageScope,
} from "@chia1104/motoko-core";
import { LeaseHeldError } from "@chia1104/motoko-pi/store";
import { callSchemas, cursorSchema, decodeCursor, publicEvent, sessionIdSchema } from "@chia1104/motoko-wire";
import type {
  Call,
  CallError,
  CallErrorCode,
  CallMethod,
  CallResult,
  Cursor,
  PresentEvent,
} from "@chia1104/motoko-wire";

/** The instance a request is for, as `resolve` answers it. Any other field the app puts on it reaches `authorize`. */
export interface MotokoTarget {
  readonly agent: AgentDefinition | string;
  readonly name: string;
}

/** A request to follow a session's events after `from`, or from the session's start without `from`. */
export interface FollowCall {
  readonly method: "follow";
  readonly params: { readonly sessionId: string; readonly from?: Cursor };
}

/** What a request asks of its instance, as `authorize` decides on it. It is one of the protocol's calls or a follow. */
export type HttpCall = Call | FollowCall;

/**
 * The app's own handling of some calls, by method. Each override answers its call in place of the handler, with the
 * call's params as the handler parsed them, once `authorize` let the call through. `run` runs the call on the instance
 * as the handler would have, with other `params` when it is given them. An override that calls it adds the app's work
 * before or after the call, and one that does not answers by itself. A rejection is answered as the handler answers one
 * of the call's, by `callErrorOf`, or else `internal` with `onError`.
 */
export type CallOverrides<T> = {
  readonly [M in CallMethod]?: (
    params: Call<M>["params"],
    context: {
      readonly target: T;
      readonly request: Request;
      readonly run: (params?: Call<M>["params"]) => Promise<CallResult<M>>;
    },
  ) => CallResult<M> | Promise<CallResult<M>>;
};

/**
 * Experimental. This node's place in a cluster of nodes on one shared-database store, such as `nodeCluster` of
 * `@chia1104/motoko-node` makes. When a peer holds the lease, the instance's open fails with `error`, and this sends the
 * request to that peer, the instance's home. `path` is the request's path below the base, with its query, and `body` is
 * the call's body as the handler read it. It resolves the home's answer, or `undefined` when the request is not
 * forwarded or the home cannot be reached. The handler then answers 503 `lease_held`.
 */
export type MotokoCluster = (
  error: LeaseHeldError,
  request: Request,
  path: string,
  body: string | undefined,
) => Promise<Response | undefined>;

/**
 * Motoko's routes as a Fetch handler. `context` is what the app's own middleware already knows of the request, such as
 * the signed-in user, handed to `resolve` as it is.
 */
export type MotokoHandler<C = void> = (request: Request, context: C) => Promise<Response>;

export interface MotokoHandlerOptions<T extends MotokoTarget, C = void> {
  /** The path the routes are under, such as `/motoko`. Default: the root. */
  readonly basePath?: string;
  /**
   * The instance `request` is for, from the request and the `context` the app called the handler with. The app
   * authenticates here. A `Response` it returns, such as a 401, is sent as is, and nothing runs.
   */
  readonly resolve: (request: Request, context: C) => T | Response | Promise<T | Response>;
  /** Decides whether `request` may make `call`. A call it refuses is answered `forbidden` and runs nothing. */
  readonly authorize?: (request: Request, call: HttpCall, target: T) => boolean | Promise<boolean>;
  /**
   * What a session `createSession` makes for `target` runs with, as the server chooses it: core's `runCall`
   * `sessionOptions`. Default: the agent's and the runtime's defaults.
   */
  readonly sessionOptions?: (
    target: T,
  ) => Omit<SessionOptions, "requestId"> | Promise<Omit<SessionOptions, "requestId">>;
  /**
   * The app's own handling of some calls, such as a `createSession` that also files the session in the app's tables.
   * In a cluster, a call whose `run` finds the instance held by another node is forwarded there, and the override runs
   * again on that node. So what it does before `run` must be safe to do twice.
   */
  readonly calls?: CallOverrides<T>;
  /**
   * What a client reads of an event, for each event of a follow. Default: wire's `publicEvent`, which tells an error that
   * quotes a provider, a tool or the server in Motoko's own words. One that throws ends the follow with `internal`.
   */
  readonly present?: PresentEvent;
  /** Receives an error that is not the runtime's, such as one `resolve` throws. Its request is answered `internal`. */
  readonly onError?: (error: unknown) => void;
  /**
   * How often a follow sends a comment line, in ms, so proxies keep a quiet stream open: from 1 to 2 147 483 647, or
   * `motokoHandler` throws a `TypeError`. Default: 15 000.
   */
  readonly heartbeatMs?: number;
  /**
   * The most bytes of a call's body the handler reads, a whole number of 1 or more, or `motokoHandler` throws a
   * `TypeError`. A longer body is answered 413. Default: 1 MiB.
   */
  readonly maxBodyBytes?: number;
  /** Experimental. This node's place in a cluster, such as `nodeCluster({ self, peers })`: see `MotokoCluster`. */
  readonly cluster?: MotokoCluster;
}

const STATUS = {
  invalid_request: 400,
  invalid_cursor: 400,
  forbidden: 403,
  session_not_found: 404,
  session_busy: 409,
  session_owned: 409,
  approval_not_pending: 409,
  reply_not_pending: 409,
  budget_exceeded: 402,
  internal: 500,
  instance_closed: 503,
  lease_held: 503,
} as const satisfies Record<CallErrorCode, number>;

/**
 * The HTTP status `motokoHandler` answers a call error with. An app's own route that answers `{ error }` uses it, as
 * `httpTransport` reads it.
 */
export function statusOf(code: CallErrorCode): number {
  return STATUS[code];
}

type Route = { readonly kind: "call" } | { readonly kind: "follow"; readonly segment: string };

const ROUTE_METHODS = { call: "POST", follow: "GET" } as const;

const FOLLOW_PATH = /^\/sessions\/([^/]+)\/events$/;

const METHODS = Object.keys(callSchemas) as [CallMethod, ...CallMethod[]];
const callBodySchema = z.object({ method: z.enum(METHODS), params: z.unknown() });

const INTERNAL: CallError = { code: "internal", message: "Internal error" };

const EVENT_STREAM_HEADERS = {
  "content-type": "text/event-stream",
  "cache-control": "no-cache",
  // nginx buffers a response unless told not to, which holds events back.
  "x-accel-buffering": "no",
};

const encoder = new TextEncoder();
const HEARTBEAT = ": heartbeat\n\n";
const HEARTBEAT_MS = 15_000;

const heartbeatOf = (heartbeatMs: number | undefined) => msOption("heartbeatMs", heartbeatMs, HEARTBEAT_MS, 1);

const errorWith =
  (onError: ((error: unknown) => void) | undefined) =>
  (error: unknown): CallError => {
    const known = callErrorOf(error);
    if (known !== undefined) return known;
    onError?.(error);
    return INTERNAL;
  };

export interface SessionEventStreamOptions {
  /**
   * The cursor the client resumes after, as it sent it. That is the `Last-Event-ID` header, which a client sends when it
   * reconnects, or else a query parameter of the app's, because EventSource cannot set headers on its first connection.
   * None or empty means the session's start.
   */
  readonly from?: string | null | undefined;
  /** Stops the stream and the session's reader, such as the request's `signal`. */
  readonly signal?: AbortSignal;
  /**
   * How often a comment line goes out, in ms, so proxies keep a quiet stream open: from 1 to 2 147 483 647, or the
   * stream rejects with a `TypeError`. Default: 15 000.
   */
  readonly heartbeatMs?: number;
  /** What a client reads of an event, as `motokoHandler`'s `present`. Default: wire's `publicEvent`. */
  readonly present?: PresentEvent;
  /** Receives an error that is not the runtime's, which ends the follow with `internal`. */
  readonly onError?: (error: unknown) => void;
}

/**
 * Session `sessionId`'s wire events after `from`, then each new one as it comes, as the `text/event-stream` response
 * that `GET .../events` answers, for a route of the app's own such as a controller's. Before the stream starts, it
 * rejects with a `TypeError` for a `heartbeatMs` outside 1 to 2 147 483 647, core's `InvalidCursorError` for a cursor
 * that is not one of the session's, `SessionNotFoundError` for a session the instance does not hold, and what opening
 * the instance rejects with, such as `LeaseHeldError`. `callErrorOf` and `statusOf` answer each. A delegate's child
 * session is followed as any session is.
 */
export async function sessionEventStream(
  instance: MotokoInstance,
  sessionId: string,
  options: SessionEventStreamOptions = {},
): Promise<Response> {
  const heartbeatMs = msOption("heartbeatMs", options.heartbeatMs, HEARTBEAT_MS, 1);
  const from = cursorFor(sessionId, options.from);
  await assertFollowable(instance, sessionId);
  const stop = new AbortController();
  const signal = options.signal === undefined ? stop.signal : AbortSignal.any([options.signal, stop.signal]);
  const present = options.present ?? publicEvent;
  const frames = framesOf(instance, sessionId, from, signal, present, errorWith(options.onError));
  return new Response(eventStream(frames, signal, stop, heartbeatMs), {
    headers: EVENT_STREAM_HEADERS,
  });
}

/**
 * Motoko's routes under `basePath` as a Fetch handler, for any framework that uses `Request` and `Response`, or for
 * Node's `http` through `nodeListener` of `@chia1104/motoko-node`:
 *
 * - `POST {basePath}/call`, a JSON `{ method, params }` of `callSchemas`, answered `{ result }` or `{ error }`;
 * - `GET {basePath}/sessions/:sessionId/events`, answered with the session's wire events as server-sent events, after
 *   the cursor in `Last-Event-ID` or, without one, the `from` query parameter.
 */
export function motokoHandler<T extends MotokoTarget, C = void>(
  runtime: MotokoRuntime,
  options: MotokoHandlerOptions<T, C>,
): MotokoHandler<C> {
  const basePath = options.basePath?.replace(/\/+$/, "") ?? "";
  if (basePath !== "" && !basePath.startsWith("/")) throw new TypeError("`basePath` starts with a `/`");
  const heartbeatMs = heartbeatOf(options.heartbeatMs);
  const maxBodyBytes = countOption("maxBodyBytes", options.maxBodyBytes, 1024 * 1024, 1);
  const forward = options.cluster;

  const errorOf = errorWith(options.onError);

  const allowed = async (request: Request, call: HttpCall, target: T) =>
    options.authorize === undefined || (await options.authorize(request, call, target)) === true;

  const instanceOf = (target: T) => runtime.get(target.agent, target.name);

  const callOptionsOf = (target: T): RunCallOptions => {
    const { sessionOptions } = options;
    return sessionOptions === undefined ? {} : { sessionOptions: () => sessionOptions(target) };
  };

  async function serveOrForward(request: Request, body: string | undefined, serve: () => Promise<Response>) {
    try {
      return await serve();
    } catch (error) {
      if (forward === undefined || !(error instanceof LeaseHeldError)) throw error;
      const { pathname, search } = new URL(request.url);
      return (await forward(error, request, pathname.slice(basePath.length) + search, body)) ?? leaseHeld(error);
    }
  }

  async function answer(request: Request, target: T): Promise<Response> {
    const read = await callOf(request, maxBodyBytes);
    if (read instanceof Response) return read;
    const { call, body } = read;
    if (!(await allowed(request, call, target))) return forbidden(call.method);
    return serveOrForward(request, body, async () => Response.json({ result: await resultOf(request, call, target) }));
  }

  function resultOf<M extends CallMethod>(request: Request, call: Call<M>, target: T): Promise<CallResult<M>> {
    const run = (params: Call<M>["params"] = call.params) => {
      const next: Call<M> = { method: call.method, params };
      return runCall(instanceOf(target), next, callOptionsOf(target));
    };
    const override = options.calls?.[call.method];
    return override === undefined ? run() : Promise.resolve(override(call.params, { target, request, run }));
  }

  async function follow(request: Request, url: URL, target: T, segment: string): Promise<Response> {
    const sessionId = sessionIdOf(segment);
    if (sessionId === undefined) return failure({ code: "invalid_request", message: "Not a session id" });
    // `Last-Event-ID` wins, because EventSource reconnects to the URL it opened, so its `from` is older.
    const from = cursorFor(sessionId, request.headers.get("last-event-id") || url.searchParams.get("from"));
    const call: FollowCall = { method: "follow", params: { sessionId, ...(from !== undefined && { from }) } };
    if (!(await allowed(request, call, target))) return forbidden(call.method);
    return serveOrForward(request, undefined, () =>
      sessionEventStream(instanceOf(target), sessionId, {
        from,
        signal: request.signal,
        heartbeatMs,
        ...(options.present !== undefined && { present: options.present }),
        ...(options.onError !== undefined && { onError: options.onError }),
      }),
    );
  }

  return async (request, context) => {
    try {
      const url = new URL(request.url);
      const route = routeOf(url.pathname, basePath);
      if (route === undefined) return failure({ code: "invalid_request", message: "No such route" }, 404);
      const method = ROUTE_METHODS[route.kind];
      if (request.method !== method) {
        return failure({ code: "invalid_request", message: `This route takes ${method}` }, 405, { allow: method });
      }
      const target = await options.resolve(request, context);
      if (target instanceof Response) return target;
      return route.kind === "call" ? await answer(request, target) : await follow(request, url, target, route.segment);
    } catch (error) {
      return failure(errorOf(error));
    }
  };
}

function routeOf(pathname: string, basePath: string): Route | undefined {
  if (!pathname.startsWith(basePath)) return undefined;
  const path = pathname.slice(basePath.length);
  if (path === "/call") return { kind: "call" };
  const segment = FOLLOW_PATH.exec(path)?.[1];
  return segment === undefined ? undefined : { kind: "follow", segment };
}

function failure(error: CallError, status: number = STATUS[error.code], headers?: Record<string, string>): Response {
  return Response.json({ error }, { status, ...(headers !== undefined && { headers }) });
}

const forbidden = (method: HttpCall["method"]) =>
  failure({ code: "forbidden", message: `This request may not ${method}` });

function leaseHeld(error: LeaseHeldError): Response {
  const { expiresAt } = error;
  const seconds =
    expiresAt === undefined ? undefined : Math.max(0, Math.ceil((expiresAt.getTime() - Date.now()) / 1000));
  return failure(
    { code: "lease_held", message: error.message },
    503,
    seconds === undefined ? undefined : { "retry-after": String(seconds) },
  );
}

function invalid(error: z.ZodError): Response {
  return failure({ code: "invalid_request", message: z.prettifyError(error) });
}

async function callOf(request: Request, maxBytes: number): Promise<{ call: Call; body: string } | Response> {
  // Only JSON is accepted. A cross-site form cannot send JSON unless the browser first asks the server, through CORS.
  const type = request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
  if (type !== "application/json") {
    return failure({ code: "invalid_request", message: "A call's body is application/json" }, 415);
  }
  let text: string | undefined;
  let json: unknown;
  try {
    text = await textOf(request, maxBytes);
    if (text === undefined) {
      return failure({ code: "invalid_request", message: `A call's body is at most ${maxBytes} bytes` }, 413);
    }
    json = JSON.parse(text);
  } catch {
    return failure({ code: "invalid_request", message: "The body is not JSON" });
  }
  const parsed = callBodySchema.safeParse(json);
  if (!parsed.success) return invalid(parsed.error);
  const call = parsedCall(parsed.data.method, parsed.data.params);
  if (call instanceof z.ZodError) return invalid(call);
  return { call, body: text };
}

function parsedCall<M extends CallMethod>(method: M, raw: unknown): Call<M> | z.ZodError {
  const params = callSchemas[method].params.safeParse(raw);
  if (!params.success) return params.error;
  const call: Call<M> = { method, params: params.data };
  return call;
}

async function textOf(request: Request, maxBytes: number): Promise<string | undefined> {
  const reader = request.body?.getReader();
  if (reader === undefined) return "";
  const tooLong = () => {
    void reader.cancel().catch(() => undefined);
    return undefined;
  };
  if (Number(request.headers.get("content-length")) > maxBytes) return tooLong();
  const decoder = new TextDecoder();
  let text = "";
  for (let size = 0; ;) {
    const { done, value } = await reader.read();
    if (done) return text + decoder.decode();
    size += value.byteLength;
    if (size > maxBytes) return tooLong();
    text += decoder.decode(value, { stream: true });
  }
}

async function assertFollowable(instance: MotokoInstance, sessionId: string): Promise<void> {
  await instance.session(sessionId).settings();
}

function sessionIdOf(segment: string): string | undefined {
  try {
    const parsed = sessionIdSchema.safeParse(decodeURIComponent(segment));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

function cursorFor(sessionId: string, raw: string | null | undefined): Cursor | undefined {
  if (raw === undefined || raw === null || raw === "") return undefined;
  const cursor = cursorSchema.safeParse(raw);
  if (cursor.success && decodeCursor(cursor.data)?.session === sessionId) return cursor.data;
  throw new InvalidCursorError(raw);
}

async function* framesOf(
  instance: MotokoInstance,
  sessionId: string,
  from: Cursor | undefined,
  signal: AbortSignal,
  present: PresentEvent,
  errorOf: (error: unknown) => CallError,
): AsyncGenerator<string, void, undefined> {
  let cursor = from;
  const endRead = closeAfterTwoEmptyReads(instance.scope);
  try {
    for (;;) {
      const events = instance.session(sessionId).events({ ...(cursor !== undefined && { from: cursor }), signal });
      let sent = false;
      for await (const item of events) {
        if (signal.aborted) return;
        const event = present(item.event);
        yield `id: ${item.cursor}\ndata: ${JSON.stringify({ sessionId, cursor: item.cursor, event })}\n\n`;
        sent = true;
        cursor = item.cursor;
      }
      if (signal.aborted) return;
      endRead(sent);
    }
  } catch (error) {
    if (signal.aborted || error instanceof InstanceClosedError) return;
    yield `event: ended\ndata: ${JSON.stringify({ sessionId, error: errorOf(error) })}\n\n`;
  }
}

function closeAfterTwoEmptyReads(scope: StorageScope): (sent: boolean) => void {
  let lastWasEmpty = false;
  return (sent) => {
    if (!sent && lastWasEmpty) throw new InstanceClosedError(scope, "closed");
    lastWasEmpty = !sent;
  };
}

function eventStream(
  frames: AsyncGenerator<string, void, undefined>,
  signal: AbortSignal,
  stop: AbortController,
  heartbeatMs: number,
): ReadableStream<Uint8Array> {
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  let cancelled = false;
  signal.addEventListener(
    "abort",
    () => {
      clearInterval(heartbeat);
      void frames.return(undefined);
    },
    { once: true },
  );
  return new ReadableStream<Uint8Array>({
    start(controller) {
      heartbeat = setInterval(() => {
        if ((controller.desiredSize ?? 0) > 0) controller.enqueue(encoder.encode(HEARTBEAT));
      }, heartbeatMs);
    },
    async pull(controller) {
      const next = await frames.next();
      if (cancelled) return;
      if (next.done === true) {
        clearInterval(heartbeat);
        controller.close();
      } else {
        controller.enqueue(encoder.encode(next.value));
      }
    },
    cancel() {
      cancelled = true;
      // A signal that aborted before this stream sends no `abort` to clear it.
      clearInterval(heartbeat);
      stop.abort();
    },
  });
}
