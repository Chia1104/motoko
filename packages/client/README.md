# @chia1104/motoko-client

Motoko from the browser: one client over every transport. It follows sessions, folding each one's
wire events into a session view with [`@chia1104/motoko-wire`](../wire)'s `applyEvent`, resumes each
from its last cursor when its connection drops, and makes the calls an app needs. The same client,
and the same app code, runs over either transport:

- `webSocketTransport(socket)`: a WebSocket to a Durable Object that serves Motoko's socket protocol,
  [`@chia1104/motoko-cloudflare`](../cloudflare)'s `MotokoCapability`, over the Agents SDK's
  `AgentClient`, the socket `useAgent` returns, or any WebSocket.
- `httpTransport({ baseUrl })`: HTTP and server-sent events to a server that mounts `motokoHandler`
  of [`@chia1104/motoko-node/http`](../node), on Node, Bun, Deno or any other Fetch runtime, or to the
  app's own routes (`paths`).

It imports nothing but `@chia1104/motoko-wire` (and React, for `/react`): no server, Agents SDK, pi
or Node code. React `^19` is an optional peer, for the hook alone. It re-exports the view's types and
the helpers a UI reads it with (wire's [view](../wire#the-view)), so a browser app imports from the
client alone.

```bash
pnpm add @chia1104/motoko-client
```

## Usage

```ts
// Without React, over HTTP: a page beside a Node server that mounts motokoHandler at /motoko.
import { httpTransport, motokoClient } from "@chia1104/motoko-client";
import type { MotokoSessionState } from "@chia1104/motoko-client";

declare function render(state: MotokoSessionState): void;
/** The app's own sign-in: a short-lived token, refreshed as it expires. */
declare function accessToken(): Promise<string>;

const motoko = motokoClient(
  httpTransport({
    baseUrl: "/motoko",
    // Asked again for each request, a follow's reconnects too, so each carries a fresh token.
    headers: async () => ({ authorization: `Bearer ${await accessToken()}` }),
  }),
);

const { id } = await motoko.createSession();
const unfollow = motoko.follow(id, render);
await motoko.submit(id, { text: "Note that the milk is out.", requestId: crypto.randomUUID() });
// …and once the page is done with the session:
unfollow();
```

Over a socket to a Durable Object, only the transport changes:
`motokoClient(webSocketTransport(agent))`, with `agent` the Agents SDK's `AgentClient` or the socket
`useAgent` returns (see [`@chia1104/motoko-cloudflare`](../cloudflare#usage)).

With React, a component takes the client and does not care which transport it has:

```tsx
// With React: a session's view and its calls, the same over either transport. The app makes its client once.
import { useState } from "react";

import type { MotokoClient } from "@chia1104/motoko-client";
import { useMotokoSession } from "@chia1104/motoko-client/react";

export function Session({ client, sessionId }: { readonly client: MotokoClient; readonly sessionId: string }) {
  const { view, status, submit, decide } = useMotokoSession(client, sessionId);
  const [draft, setDraft] = useState("");

  return (
    <section>
      {status === "connecting" && <p>Connecting…</p>}
      {status === "ended" && <p>This session is gone.</p>}
      {view.items.map((item) => {
        if (item.kind === "user" || item.kind === "assistant") return <p key={item.messageId}>{item.text}</p>;
        if (item.kind !== "tool" || !view.pendingApprovals.includes(item.toolCallId)) return null;
        return (
          <p key={item.toolCallId}>
            {item.label}
            <button onClick={() => void decide([{ toolCallId: item.toolCallId, approved: true }])}>Allow</button>
            <button onClick={() => void decide([{ toolCallId: item.toolCallId, approved: false }])}>Deny</button>
          </p>
        );
      })}
      <form
        onSubmit={(event) => {
          event.preventDefault();
          void submit(draft);
          setDraft("");
        }}
      >
        <input value={draft} onChange={(event) => setDraft(event.target.value)} />
      </form>
    </section>
  );
}
```

(`examples/`, typechecked with the DOM's globals by their own `tsconfig.json`.)

## API

```ts
motokoClient(transport: MotokoTransport): MotokoClient  // one per transport, shared by every caller
webSocketTransport(socket: MotokoSocket): MotokoTransport  // one per socket
httpTransport({ baseUrl, fetch?, headers?, paths? }): MotokoTransport
interface MotokoSocket {                                 // AgentClient, useAgent's socket, or a WebSocket
  readyState: number; send(data: string): void;
  addEventListener(type: "open" | "close" | "message", listener: (event: Event) => void): void;
  removeEventListener(type: "open" | "close" | "message", listener: (event: Event) => void): void;
}
interface HttpTransportOptions {
  baseUrl: string;                                       // motokoHandler's basePath: "/motoko", or a full URL
  fetch?: (input: string, init: RequestInit) => Promise<Response>;  // default: the global fetch
  headers?: HttpHeaders | (() => HttpHeaders | Promise<HttpHeaders>);  // a function is asked for each request
  paths?: {                                              // below baseUrl, for the app's own routes
    call?(call: { method, params }): string;             // default: "/call"
    events?(sessionId: string): string;                  // default: "/sessions/:sessionId/events"
  };
}

client.follow(sessionId, listener: (state: MotokoSessionState) => void): () => void  // returns the unfollow
client.sessionState(sessionId): MotokoSessionState  // the same object until it changes
client.createSession({ requestId? }?): Promise<SessionInfo>  // requestId: a fresh one by default
client.startSession({ text, requestId? }): Promise<{ session, submissionId }>  // one requestId for both calls
client.listSessions(): Promise<SessionInfo[]>       // { id, createdAt, updatedAt, title?, metadata? }, oldest first
client.watchSessions(listener: (state: MotokoSessionsState) => void): () => void  // lists for its first watcher
client.sessionsState(): MotokoSessionsState        // the same object until it changes
client.submit(sessionId, { text, requestId, whenBusy?, replyTo? }): Promise<{ submissionId, title? }>  // whenBusy: queue · steer · reject
client.continue(sessionId, { requestId? }?): Promise<{ submissionId }>  // carries on a run; requestId: a fresh one by default
client.withdraw(sessionId, submissionId): Promise<{ outcome }>  // withdrawn · already_placed · settled
client.approve(sessionId, decisions: ApprovalDecision[]): Promise<ApprovalOutcome[]>
client.reply(sessionId, { toolCallId, token, text, isError? }): Promise<{ outcome }>  // applied · already_replied
client.abort(sessionId): Promise<void>
client.compact(sessionId, instructions?): Promise<void>  // view.compaction: running, or why it failed
client.renameSession(sessionId, title | null): Promise<SessionInfo>  // null puts back the first message's
client.deleteSession(sessionId): Promise<void>
client.close(): void                                // pending calls reject; the follows stop
interface MotokoSessionState {
  view: AgentSessionView;                           // motoko-wire's, folded with applyEvent
  cursor?: Cursor;                                  // right after the last event folded
  status: "connecting" | "live" | "ended";          // the follow's; the run's is view.status
  error?: MotokoError;                              // why it ended
}
interface MotokoSessionsState {
  sessions?: readonly SessionInfo[];                // oldest first; absent until a listing answers
  loading: boolean;                                 // a listing is under way
  error?: MotokoError;                              // why the last listing failed, until one answers
}
class MotokoError extends Error { code: MotokoErrorCode | "connection_closed" }
isBusy(view) · canContinue(view) · delegateOf(item)  // wire's, with the view's types: AgentSessionView, SessionViewItem, ...

// @chia1104/motoko-client/react
useMotokoSession(client: MotokoClient, sessionId: string): MotokoSessionState & {
  submit(text, { requestId?, whenBusy? }?): Promise<{ submissionId, title? }>  // requestId: a fresh one by default
  continue({ requestId? }?): Promise<{ submissionId }>  // carries on a run that ended without an answer
  withdraw(submissionId): Promise<{ outcome }>     // an input waiting in view.queued
  decide(decisions: ApprovalDecision[]): Promise<ApprovalOutcome[]>
  abort(): Promise<void>
  compact(instructions?): Promise<void>
}
useMotokoSessions(client: MotokoClient): MotokoSessionsState & {
  refresh(): Promise<void>                          // lists again
  create({ requestId? }?): Promise<SessionInfo>
  start(text, { requestId? }?): Promise<{ session, submissionId }>
  rename(sessionId, title | null): Promise<SessionInfo>
  remove(sessionId): Promise<void>
}
```

Every follower of a session shares one follow. Once the last one leaves, the client keeps the follow
and its state for five seconds, then stops it. A follower who comes back meanwhile, as a remounted
component or React's `StrictMode` does, picks the follow up where it is instead of replaying the
session from its start. A follow the server ended is not kept. A listener that throws is reported as
uncaught, as an `EventTarget`'s listener is, and the others still hear the state. Each result is
parsed with wire's `callSchemas`, so a call resolves with what its schema says or rejects. A call the
server refuses rejects with a `MotokoError` whose `code` is the call error's (`session_busy`,
`session_owned`, `reply_not_pending`, `forbidden` and the others of [the call protocol](../wire#the-call-protocol)).
A call whose reply cannot come rejects with `connection_closed`: it was sent but not answered, so it may or may not
have run, and `submit` or `createSession` with the same `requestId` again is safe, as is `reply` again. The client retries no
call itself: when to try again, and whether to, is the app's. `createSession` sends a fresh
`requestId` unless it is given one, so a forwarded call tried again never makes a second session; to
retry it from the app, pick the ID before the first call:

```ts
const requestId = crypto.randomUUID();
const create = () => motoko.createSession({ requestId });
const session = await create().catch((error: unknown) => {
  if (error instanceof MotokoError && error.code === "connection_closed") return create();
  throw error;
});
```

A request ID is all `createSession` takes: what a session runs with stays the server's to choose, so
no client can loosen the approval gate.

### The session list

`watchSessions` keeps the instance's sessions for a sidebar, and `useMotokoSessions` reads them in React. The first
watcher lists them, as does the first after all have left, so a remounted list shows the sessions it knew while it
lists them again. `listSessions`, from anywhere, lists them again too. The client's own `createSession`,
`startSession`, `renameSession` and `deleteSession` change the list as their calls answer, so nothing lists again
after one. A created session takes its place oldest first, whatever order the creates answer in. The client's `submit`
to a session with no title yet titles it with the title the server answers it with, whatever order its submits answer
in. This holds while a listing sent before the call is under way: its answer may not show the call yet, so the client
applies the call to it again. The answer or failure of a listing sent before the one shown is dropped. Another
client's changes, such as another tab's, show at the next listing, and so do a name the server gave and each session's
`updatedAt`: nothing pushes them. A listing that fails keeps the sessions known and sets `error` until one answers.

A session's `title` is the name `renameSession` gave it, or else the start of its first message; a session with
neither has none, so a list shows something else for it, such as when it was made. `renameSession` refuses a title
that is blank or longer than 100 characters on one line (`invalid_request`), and `null` puts back the first
message's. The server may name sessions too (see core's [Listing and naming sessions](../core#listing-and-naming-sessions)).
`metadata` is the server's, as it filed the session; the list hands it back as it is.

`startSession({ text })` is a new chat's first message: it creates the session, then submits `text` to it, with one
`requestId` for both, since a session's submissions are keyed apart from the instance's sessions. After
`connection_closed` at either step, starting again with the same `requestId` gets the session the first call made and
its one submission:

```tsx
function Sidebar({ client, open }: { readonly client: MotokoClient; readonly open: (id: string) => void }) {
  const { sessions, start } = useMotokoSessions(client);
  return (
    <>
      <ul>
        {sessions?.map(({ id, createdAt, title }) => (
          <li key={id}>{title ?? new Date(createdAt).toLocaleString()}</li>
        ))}
      </ul>
      <button onClick={() => void start("Hello").then(({ session }) => open(session.id))}>Say hello</button>
    </>
  );
}
```

`submit` with `replyTo` makes the submission an ask, and `reply` answers a deferred call (see core's
[Deferred tools](../core#deferred-tools)). Both are for the app's server code, which delivers one instance's answer to
another: a browser has no reply address to give, nor a token to reply with.

`motokoClient` keeps one client per transport, and `webSocketTransport` one transport per socket, so
`motokoClient(webSocketTransport(agent))` in a component's render is the same client every time. An
`httpTransport` is a new one at each call: make it once, outside render.

## The client and its transports

The client owns what is the same whatever carries it: each followed session's view, folded from its
events in order; its cursor, the one right after the last event it folded; its status; and the calls,
with their parsed results and typed errors. A transport owns its wire format and its reconnects, and
does two things:

```ts
interface MotokoTransport {
  call<M extends CallMethod>(method: M, params: CallParams<M>, signal: AbortSignal): Promise<unknown>;
  follow(sessionId: string, from: () => Cursor | undefined, listener: FollowListener): () => void;
}
interface FollowListener {
  live(): void;                      // the follow is on, from from(); again after each drop
  event(item: StreamItem): void;     // { cursor, event }
  ended(error: MotokoError): void;   // the server stopped following; nothing more comes
  dropped(): void;                   // the connection dropped; the transport follows again from from()
}
```

`call` resolves with the result as the server answered it, which the client parses, or rejects with a
`MotokoError`, or with what the app's own code it runs throws before sending, such as `httpTransport`'s
`headers` and `paths`; once `signal` aborts (the client closed), it rejects with `connection_closed`
and is not sent if it was not yet. `follow` asks `from()` for the client's cursor each time it connects, so a
reconnect resumes after the last event the client folded, not the last one the transport saw. `follow`
may throw only before it has told the listener anything: the client's `follow` then throws that error,
and the session's next follower starts it afresh. Once it has told the listener something, a follow it
cannot keep ends with `ended(error)`. Any other carrier (Electron IPC, a test double) is a transport of
the app's own.

### Over a WebSocket

`webSocketTransport` speaks Motoko's socket protocol, whose frames
[`@chia1104/motoko-wire/socket`](../wire#the-socket-protocol) defines and the Cloudflare README
describes: a call is a `motoko:call` frame answered by `motoko:result` or `motoko:error`, a follow is
a `subscribe` call, and the server streams `motoko:event` frames and a `motoko:ended`. Frames whose
`type` does not start with `motoko:` are the app's, and the transport leaves them alone.

A call made while the socket is closed is sent once it opens; one sent on a connection that closes
before its reply rejects with `connection_closed`. A new connection follows nothing, so on every
`open` each follow subscribes again, from the client's cursor. The transport drops a session's events
until the server confirms its subscribe, so a follow started again on the same socket never mixes
with the one it replaced. A follow the server ended is neither subscribed again nor unsubscribed.

### Over HTTP

`httpTransport` makes each call a `POST {baseUrl}/call` with a JSON `{ method, params }`, and answers
with its `{ result }` or rejects with its `{ error }`. An answer that is not the handler's (the app's
own refusal in `resolve`, a proxy's error page) rejects with `forbidden` for a 401 or 403, and with
`internal` otherwise.

A follow is a `GET {baseUrl}/sessions/:sessionId/events`, its server-sent events read through
`fetch`'s streaming body rather than `EventSource`, so it sends `headers` (an `Authorization` header,
say) as a call does. A `headers` function is the app's code: what it throws rejects a call as it is,
before anything is sent, and a follow tries again after the backoff below. The transport reads the stream as the SSE spec does: lines that end in CRLF, LF
or CR, comments, `data` over several lines, and an `ended` event that ends the follow. It leaves `id`
and `retry` alone: the cursor is in each event's data, and the client keeps its own.

When the stream ends without `ended`, or the server cannot be reached, the transport follows again
after a backoff (half a second at first, doubling up to 30 seconds, with jitter), sending
`Last-Event-ID` with the client's cursor, so the server resumes after the last event the client
folded. A server that cannot serve the follow now is tried again the same way: a 408, a 429, or any
5xx, such as a proxy's 502 during a deploy or a 503 `lease_held` while the instance's home fails over.
Any other answer before the stream starts is the server's answer to the follow: a cursor it cannot
honour (400 `invalid_cursor`), a caller it does not let (401, 403), a session that is gone (404). The
follow ends with that error and is not tried again.

An app that serves Motoko from routes of its own, its controllers rather than `motokoHandler`, says
where each request goes with `paths`, below `baseUrl`: a call's path from the call, so one carries
what its params say, and a session's events' path. Each starts with `/`, with what it takes from the
call encoded. A path function is the app's code, so what it throws rejects the call, or throws from
`follow`, as it is, and a path that does not start with `/` does so as a `TypeError`. Either way
nothing is sent, so it is not a `connection_closed` to retry. The requests and the answers stay the
handler's: a call's JSON `{ method, params }`
answered `{ result }` or `{ error }` with its status, and a follow's event stream, which node's
`sessionEventStream` and `statusOf` give the app's routes (see node's
[The app's own routes](../node#the-apps-own-routes)):

```ts
const transport = httpTransport({
  baseUrl: "/api",
  paths: {
    call: ({ method, params }) =>
      method === "submit" ? `/chats/${encodeURIComponent(params.sessionId)}/messages` : `/calls/${method}`,
    events: (sessionId) => `/chats/${encodeURIComponent(sessionId)}/events`,
  },
});
```

## Testing

`test/client.test.ts` tests the client against a fake transport: the fold, the status across a drop,
the cursor it hands the transport, shared follows, parsed results and typed errors, the session list
with listings that answer around the client's own creates and deletes, and `close`.
`test/web-socket.test.ts` tests `webSocketTransport` against a fake socket, and `test/react.test.ts`
renders each hook once with `react-dom/server`. `test/http.test.ts` runs `httpTransport` against a real
`motokoHandler` on Node's `http`, on a runtime with pi-ai's faux provider, offline: a run's events in
order, a stream the server cuts mid-run resumed from the client's cursor with exactly the events a
reader that stayed connected got, the headers reaching `resolve` and a throw of their function
rejecting the call unsent, refusals ending the follow
untried again, and the app's own routes, served with `sessionEventStream`, reached through `paths`, a
path function's throw and a path without a leading `/` sending nothing. Its
last tests feed the SSE reader a stream one byte at a time.
[`@chia1104/motoko-cloudflare`](../cloudflare)'s workerd tests run `webSocketTransport` against a real
Durable Object.
