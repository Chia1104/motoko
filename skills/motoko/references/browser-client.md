# The browser

`@chia1104/motoko-client` makes one client over a transport, and the client works the same over every transport. It
folds each session's wire events into a view, resumes from its last cursor after a dropped connection, and makes the
calls an app needs. React `^19` is an optional peer, needed only for `/react`.

- `httpTransport({ baseUrl })` talks HTTP and server-sent events to a server that mounts `motokoHandler`.
- `webSocketTransport(socket)` talks to a Durable Object that runs `MotokoCapability`, over the Agents SDK's
  `AgentClient`, the socket `useAgent` returns, or any WebSocket.

## Read, in this order

Each page is at `https://motoko.chia1104.dev<path>.md`.

1. `/docs/client`: the entries and the usage over either transport.
2. `/docs/client/the-client-and-its-transports`: what the client keeps, and what each transport adds.
3. `/docs/client/the-session-list`, for a sidebar of sessions.
4. `/docs/wire/the-session-view` and `/docs/wire/events`, for what a UI reads from the view.
5. `/docs/client/api`, for every call and option.

The pages above embed their examples, which are these files of `Chia1104/motoko`:

- `packages/client/examples/http.ts`
- `packages/client/examples/session.tsx`
- `packages/client/examples/sidebar.tsx`

## What the browser needs

- Make one client for the app and pass it down. `useMotokoSession(client, sessionId)` gives the view, the connection's
  status, `submit` and `decide`. `useMotokoSessions` gives the session list.
- A tool call waiting for approval is in `view.pendingApprovals`. Decide it with `decide([{ toolCallId, approved }])`.
- `httpTransport` reads a follow with `fetch`, not `EventSource`, so a follow sends the app's headers. Give `headers`
  as an async function, which the client asks again for every request and reconnect, so a short-lived token stays
  fresh.
- The browser chooses no instance, model or tools. The server's `resolve` picks the instance from the signed-in user,
  and its `sessionOptions` picks what each session runs with.
- With `paths`, `httpTransport` talks to the app's own routes instead of `motokoHandler`'s.
