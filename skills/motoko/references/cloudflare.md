# A Cloudflare Durable Object per user

`MotokoCapability` runs one instance in a Durable Object, as an Agents SDK capability. Its scope is
`{ kind: agent.kind, name: <the object's name> }`. The host is the object's SQLite database and its alarm, and
browsers reach the instance over the object's WebSockets.

Packages: `@chia1104/motoko-cloudflare`, `@chia1104/motoko-core`, `agents` within the range the docs name
(`>=0.37.0 <0.38.0` today), and pi at the exact version the docs name. The browser takes `@chia1104/motoko-client`.

## Read, in this order

Each page is at `https://motoko.chia1104.dev<path>.md`.

1. `/docs/cloudflare`: the install, the object, the Worker that routes each user to their own object, and the browser.
2. `/docs/cloudflare/authorization`: who may reach an object, and what each connection may call.
3. `/docs/cloudflare/serving-the-socket`: Motoko's socket protocol beside the app's own frames.
4. `/docs/cloudflare/api`: the capability's options and methods.
5. `/docs/cloudflare/asks-between-objects`, when one user's agent asks another object's.
6. `/docs/cloudflare/the-store` and `/docs/cloudflare/the-wake`, for what the object's storage and alarm hold.

The pages above embed their examples, which are these files of `Chia1104/motoko`:

- `packages/cloudflare/examples/notes-agent.ts`
- `packages/cloudflare/examples/asks.ts`
- `packages/cloudflare/examples/browser/notes-session.tsx`
- `packages/cloudflare/examples/browser/notes-client.ts`

## What this setup needs

- The object's class is SQLite-backed, which its Wrangler migration declares with `new_sqlite_classes`.
- Address the object by name, with `getByName` or `idFromName`, because the name is half of the instance's scope.
- Every connection to an object may make every call on its sessions. So the Worker lets each signed-in user reach their
  own object alone, before the request reaches it, as the example's `onBeforeConnect` and `onBeforeRequest` do.
- Model access can come through Workers AI and AI Gateway, with `createAI` of `agents/models/pi-ai`, so the Worker holds
  no provider key.
- The browser uses `webSocketTransport` over the Agents SDK's `AgentClient` or `useAgent`
  ([browser-client.md](browser-client.md)).
