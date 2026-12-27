import { callErrorSchema, followedEventSchema, followEndedSchema } from "@chia1104/motoko-wire";
import type { CallMethod, CallParams, Cursor } from "@chia1104/motoko-wire";

import { MotokoError, msOf } from "./client.ts";
import type { FollowListener, MotokoTransport } from "./client.ts";

export interface HttpTransportOptions {
  /** Where `motokoHandler`'s routes are, its `basePath` on the server: `/motoko`, or `https://api.example.com/motoko`. */
  readonly baseUrl: string;
  /** Defaults to the global `fetch`. */
  readonly fetch?: (input: string, init: RequestInit) => Promise<Response>;
  /**
   * Sent with every request, such as `Authorization`; a function is asked again for each, so a token can change. What
   * it throws rejects a call before anything is sent, and a follow tries again after a backoff.
   */
  readonly headers?: HttpHeaders | (() => HttpHeaders | Promise<HttpHeaders>);
  /**
   * Where each request goes below `baseUrl`, for routes of the app's own. `call` gives each call's path from the call,
   * and `events` each session's events' path. Each path starts with `/`, with what it takes from the call encoded with
   * `encodeURIComponent`. The requests and the answers stay `motokoHandler`'s. Default: its routes, `/call` and
   * `/sessions/:sessionId/events`. What a path function throws, and a `TypeError` for a path that does not start with
   * `/`, rejects the call or throws from `follow` before anything is sent.
   */
  readonly paths?: {
    readonly call?: (call: SentCall) => string;
    readonly events?: (sessionId: string) => string;
  };
  /**
   * How long a follow waits before it reconnects: a random time from half to all of `firstMs`, then of twice as long
   * each time, up to `maxMs`, in ms. Each field left out takes `HTTP_RECONNECT`'s: from 500 ms up to 30 s. A
   * `maxMs` left out is at least `firstMs`. Throws a TypeError for a value out of range.
   */
  readonly reconnect?: { readonly firstMs?: number; readonly maxMs?: number };
}

/** What `httpTransport`'s `reconnect` defaults to: from 500 ms, doubling, up to 30 s. */
export const HTTP_RECONNECT = { firstMs: 500, maxMs: 30_000 } as const;

/** What `fetch` takes as `headers`: a `Headers`, a record or a list of pairs. */
export type HttpHeaders = NonNullable<RequestInit["headers"]>;

type SentCall = { readonly [M in CallMethod]: { readonly method: M; readonly params: CallParams<M> } }[CallMethod];

function reconnectOf(given: HttpTransportOptions["reconnect"]): (retries: number) => number {
  // At least 1 ms, so a follow the server cannot serve never reconnects in a tight loop.
  const firstMs = msOf("reconnect.firstMs", given?.firstMs ?? HTTP_RECONNECT.firstMs, 1);
  const maxMs = msOf("reconnect.maxMs", given?.maxMs ?? Math.max(HTTP_RECONNECT.maxMs, firstMs));
  if (maxMs < firstMs) throw new TypeError("`reconnect.maxMs` must be at least `reconnect.firstMs`");
  return (retries) => Math.min(maxMs, firstMs * 2 ** retries) * (0.5 + Math.random() / 2);
}

/**
 * Motoko's call protocol over HTTP, as `@chia1104/motoko-node/http`'s `motokoHandler` serves it. Each call is a `POST
 * {baseUrl}/call`. Each follow is a `GET {baseUrl}/sessions/:id/events` whose server-sent events are read through
 * `fetch`, so a follow can send `headers` as a call does. With `paths`, both go to the app's own routes instead. A
 * follow whose stream ends reconnects after a backoff, with `Last-Event-ID` set to the client's cursor. So does a
 * follow the server cannot serve now, answered with a 408, a 429 or a 5xx. A follow the server refuses before
 * streaming, for a cursor or a session it cannot follow or a caller it does not let, ends with that refusal and is not
 * tried again.
 */
export function httpTransport(options: HttpTransportOptions): MotokoTransport {
  const base = options.baseUrl.replace(/\/+$/, "");
  const send = options.fetch ?? ((input: string, init: RequestInit) => fetch(input, init));
  const reconnectDelay = reconnectOf(options.reconnect);
  const headersOf = async (own: Record<string, string>) => {
    const headers = new Headers(typeof options.headers === "function" ? await options.headers() : options.headers);
    for (const [name, value] of Object.entries(own)) headers.set(name, value);
    return headers;
  };

  async function call<M extends CallMethod>(method: M, params: CallParams<M>, signal: AbortSignal) {
    // SAFETY: `params` are `method`'s, and TypeScript cannot pair them across a generic `M`.
    const path = pathOf("call", options.paths?.call?.({ method, params } as SentCall) ?? "/call");
    const headers = await headersOf({ "content-type": "application/json" });
    let response: Response;
    let text: string;
    try {
      response = await send(`${base}${path}`, {
        method: "POST",
        headers,
        body: JSON.stringify({ method, params }),
        signal,
      });
      text = await response.text();
    } catch (error) {
      throw closed(error);
    }
    const body = jsonOf(text);
    if (response.ok && typeof body === "object" && body !== null && "result" in body) return body.result;
    throw refusalOf(response, body);
  }

  function follow(sessionId: string, from: () => Cursor | undefined, listener: FollowListener): () => void {
    const stop = new AbortController();
    const { signal } = stop;
    const path = options.paths?.events?.(sessionId) ?? `/sessions/${encodeURIComponent(sessionId)}/events`;
    const url = `${base}${pathOf("events", path)}`;

    async function connect(): Promise<"ended" | "dropped" | "unreachable"> {
      const cursor = from();
      let response: Response;
      try {
        const headers = await headersOf({
          accept: "text/event-stream",
          ...(cursor !== undefined && { "last-event-id": cursor }),
        });
        response = await send(url, { headers, signal });
      } catch {
        return "unreachable";
      }
      if (signal.aborted) return "ended";
      if (response.status !== 200 || !isEventStream(response)) {
        const error = refusalOf(response, jsonOf(await response.text().catch(() => "")));
        if (isTransient(response)) return "unreachable";
        if (!signal.aborted) listener.ended(error);
        return "ended";
      }
      listener.live();
      const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
      const parse = eventStreamParser();
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) return "dropped";
          for (const message of parse(value)) {
            if (signal.aborted) return "ended";
            if (message.event === "ended") {
              const ended = followEndedSchema.safeParse(jsonOf(message.data));
              if (!ended.success) continue;
              listener.ended(new MotokoError(ended.data.error.code, ended.data.error.message));
              return "ended";
            }
            if (message.event !== "message") continue;
            const followed = followedEventSchema.safeParse(jsonOf(message.data));
            if (!followed.success || followed.data.sessionId !== sessionId) continue;
            listener.event({ cursor: followed.data.cursor, event: followed.data.event });
          }
        }
      } catch {
        return "dropped";
      } finally {
        void reader.cancel().catch(() => undefined);
      }
    }

    void (async () => {
      for (let retries = 0; !signal.aborted; retries += 1) {
        const outcome = await connect();
        if (outcome === "ended" || signal.aborted) break;
        if (outcome === "dropped") {
          retries = 0;
          listener.dropped();
        }
        await pause(reconnectDelay(retries), signal);
      }
      stop.abort();
    })();
    return () => stop.abort();
  }

  return { call, follow };
}

const closed = (cause: unknown) =>
  new MotokoError("connection_closed", "The connection closed before the reply came", { cause });

function pathOf(of: keyof NonNullable<HttpTransportOptions["paths"]>, path: string): string {
  if (typeof path !== "string" || !path.startsWith("/")) {
    throw new TypeError(`\`paths.${of}\` gave ${JSON.stringify(path)}, which does not start with a \`/\``);
  }
  return path;
}

function jsonOf(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

const isTransient = (response: Response) =>
  response.status >= 500 || response.status === 408 || response.status === 429;

const isEventStream = (response: Response) =>
  response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() === "text/event-stream";

function refusalOf(response: Response, body: unknown): MotokoError {
  const error = callErrorSchema.safeParse(
    typeof body === "object" && body !== null && "error" in body ? body.error : undefined,
  );
  if (error.success) return new MotokoError(error.data.code, error.data.message);
  const code = response.status === 401 || response.status === 403 ? "forbidden" : "internal";
  return new MotokoError(code, `The server answered ${response.status}`);
}

function pause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
  });
}

interface EventStreamMessage {
  readonly event: string;
  readonly data: string;
}

const LINE_END = /\r\n|\r|\n/g;

/**
 * An event stream's messages as the server-sent events spec reads them, fed its text as it arrives. Lines end in CRLF,
 * LF or CR, and a CRLF split across two chunks is one line end. A line starting with `:` is a comment, `data` lines join
 * with `\n`, and a blank line dispatches a message with data.
 */
function eventStreamParser(): (text: string) => EventStreamMessage[] {
  let partial = "";
  let afterCR = false;
  let event = "";
  let data: string[] = [];
  return (text) => {
    const messages: EventStreamMessage[] = [];
    if (afterCR && text.startsWith("\n")) text = text.slice(1);
    afterCR = text.endsWith("\r");
    let start = 0;
    // Only the new text is searched, so a line of many chunks, such as an inline image's, takes linear time.
    for (const match of text.matchAll(LINE_END)) {
      const line = partial + text.slice(start, match.index);
      partial = "";
      start = match.index + match[0].length;
      if (line === "") {
        if (data.length > 0) messages.push({ event: event === "" ? "message" : event, data: data.join("\n") });
        event = "";
        data = [];
      } else if (!line.startsWith(":")) {
        const colon = line.indexOf(":");
        const field = colon === -1 ? line : line.slice(0, colon);
        const value = colon === -1 ? "" : line.slice(line[colon + 1] === " " ? colon + 2 : colon + 1);
        if (field === "event") event = value;
        else if (field === "data") data.push(value);
      }
    }
    partial += text.slice(start);
    return messages;
  };
}
