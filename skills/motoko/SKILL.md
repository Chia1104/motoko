---
name: motoko
description: Build apps on Motoko, the durable runtime for interactive AI agents published as the `@chia1104/motoko-*` packages. Use it for any task in a project that depends on a `@chia1104/motoko-*` package or asks for Motoko by name, even a one-line change. That covers defining agents and tools (defineAgent, defineTool, delegates, deferred tools), running them with createPiRuntime or createDurableRuntime, and choosing a host and store (SQLite in Node or Electron, Postgres or MySQL, a Cloudflare Durable Object, a durable engine such as Temporal or Vercel Workflow). It also covers per-user instances with modelsFor and portsFor, tool approval, steering a run, serving with motokoHandler or MotokoCapability, and following sessions from a browser with motokoClient and its React hooks. Motoko is in beta, no model was trained on it, and its API changes without deprecation, so load this skill and read the docs it points to rather than guessing an API.
---

# Motoko

Motoko gives each user or workspace of an app a named AI agent that lives inside the app. A user can steer the agent
while it works, close the app, and come back to approve a tool call even after the server restarted. The same agent
definition runs in Electron, on Node.js, or in a Cloudflare Durable Object.

## Read before you write

No model was trained on Motoko, and until its first stable release an API changes outright, with no deprecation. A call
written from memory, or from this skill alone, is likely to be wrong. Read the page that covers an API before you
write code that uses it.

- **The index** is https://motoko.chia1104.dev/llms.txt. It lists every page with one line on what it covers, and
  links each page's Markdown. Read it when the tables below name no page for your task.
- **A page's Markdown** is its URL with `.md` added: `/docs/core/definitions` is at
  https://motoko.chia1104.dev/docs/core/definitions.md. Links inside a page are site paths, such as
  `/docs/pi/the-runtime#reports`, so add the host and `.md` to follow one. The English pages are the spec. The
  `/zh-TW/` pages translate them.
- **Fetch the raw Markdown** with `curl -s <url>` when you have a shell. A fetch tool that summarizes the page can drop
  the one option or signature you came for. Read the whole page rather than a summary of it.
- **Each page embeds its examples whole.** They are files the Motoko repository typechecks, so follow their shape
  rather than inventing one.
- **The installed types win.** The docs follow the repository's main branch. The app compiles against
  `node_modules/@chia1104/motoko-*/dist/*.d.{ts,mts}`. When a page and the types disagree, write code that matches the
  types, and tell the user which page disagrees.
- **Inside a checkout of Motoko itself** (`Chia1104/motoko`), the pages are `apps/docs/content/docs/**/*.mdx` (skip
  `*.zh-TW.mdx`) and the examples are in `packages/*/examples/`, so read the files there. That repository's
  `AGENTS.md` files govern changes to Motoko itself. This skill is for apps built on it.

## The words

Motoko's code and docs use these words precisely, so use them the same way:

- **instance**: one named agent of a kind, such as the `assistant` agent of `user-42`. Its **scope**, `{ kind, name }`,
  identifies it and everything it stores. One writer works on an instance at a time.
- **session**: one conversation within an instance. A **run** is the agent's work from one user message until it
  answers, fails or is aborted.
- **store**: storage plus a single-writer lease. A **host** is a store plus wake-ups.
- **home**: wherever an instance's lease is held. Every call and reader of the instance is served there.
- **ports**: the app's capabilities that tools call, resolved for the caller who owns the instance.

## Choosing packages

Where the app keeps its instances decides the runtime, the host and the store. Read
https://motoko.chia1104.dev/docs/choosing-packages.md for the install commands, then the reference file for the setup:

| Where instances live                                | Runtime                    | Host and store                                   | Reference                                                      |
| --------------------------------------------------- | -------------------------- | ------------------------------------------------ | -------------------------------------------------------------- |
| Electron, or one Node process                       | `@chia1104/motoko-pi`      | `processHost` + `sqliteStore` of `motoko-node`   | [references/node-sqlite.md](references/node-sqlite.md)         |
| Node servers sharing Postgres or MySQL              | `@chia1104/motoko-pi`      | `processHost` + `motoko-store-postgres`/`-mysql` | [references/shared-database.md](references/shared-database.md) |
| A Cloudflare Durable Object per user                | inside `motoko-cloudflare` | the object's SQLite and alarm                    | [references/cloudflare.md](references/cloudflare.md)           |
| Stateless servers on Temporal, Vercel Workflow, ... | `@chia1104/motoko-durable` | a `SessionStore` stepped by the app's driver     | [references/durable-engine.md](references/durable-engine.md)   |

Every app also takes `@chia1104/motoko-core` for its definitions. A browser takes `@chia1104/motoko-client`, whichever
server it talks to: [references/browser-client.md](references/browser-client.md).

Motoko is in beta, so take every `@chia1104/motoko-*` package from npm's `beta` tag, as the docs' commands do, and keep
them all at one version ([The beta](https://motoko.chia1104.dev/docs/choosing-packages.md#the-beta)).

pi (`@earendil-works/*`) is the app's own dependency. Every Motoko package takes it as a peer at exactly the version
Motoko was tested on, `1.12.0` today, because pi changes its API even in patch releases. A plain install saves a range
such as `^1.12.0`, which a later update moves past. So install the pi packages as the docs' commands do, with `-E`
(`--save-exact`), and never move a database back to an older pi.

## How an app fits together

1. **Define** the agent with `@chia1104/motoko-core`: `defineTool`, then `defineAgent({ kind, instructions, tools,
   policy?, model? })`. A definition holds no ports or credentials, so a browser may import it too.
2. **Make the runtime once**, with the agents, a host, model access (`models` or `modelsFor`) and ports (`ports` or
   `portsFor`).
3. **Get the caller's instance** with `runtime.get(agent, name)`.
4. **Drive its sessions**: `createSession()`, then `session(id).submit({ text, requestId })`, and `wait`, `events`
   and `approve` on the session.
5. **Serve the browser** with `motokoHandler` of `@chia1104/motoko-node/http` (HTTP and SSE, on any Fetch runtime) or
   with `MotokoCapability` (a Durable Object's WebSockets).
6. **Follow the session in the browser** with `motokoClient` over `httpTransport` or `webSocketTransport`, and
   `useMotokoSession` in React.

https://motoko.chia1104.dev/docs/quickstart.md builds all six for one Node process. Start there for a new app, then
adapt it to the setup.

## What is easy to get wrong

Each rule here comes from a guarantee Motoko makes. Breaking one compiles and passes a demo, then fails in production.

- **Keep credentials and capabilities out of definitions.** A tool reaches the app's services through `context.ports`,
  typed with `ToolContext<Ports>` and `defineAgent<Ports>`. The agent's `model` is a reference, `{ provider, modelId }`,
  never a key. Keys come from pi-ai's `Models`: `createModels()`, then `setProvider(...)` with a provider of
  `@earendil-works/pi-ai/providers/*`. Motoko re-exports nothing of pi, so import pi from `@earendil-works/*` yourself.
- **One instance per caller, named by the server.** A run outlives the request that started it, since a restart can
  carry it on later. So the runtime resolves keys and ports from the instance's scope, never from a request. Derive the
  instance's name from the signed-in user on the server, never from anything the client sends. When tools act on the
  caller's own data, resolve each call's ports from the instance with `portsFor({ scope, sessionId, ... })`
  ([Models and ports per caller](https://motoko.chia1104.dev/docs/pi/models-and-ports-per-caller.md)).
- **Per-user model keys need `modelsFor`.** When the server pays for every request with its own key, one `models`
  serves every instance. When each user brings their own key, resolve it with `modelsFor(scope)`, and give each user's
  `Models` an `authContext` that exposes no environment. Otherwise a user without a key falls back to the server's.
- **A `requestId` belongs to one user action.** `submit`, `createSession` and `continue` are idempotent on it. Make it
  once, when the user acts, and send the same one on every retry. A fresh `crypto.randomUUID()` per attempt sends a
  retried message twice.
- **Declare `replay: "safe"` only where a second run repeats no effect.** After a crash, a safe call runs again. With
  the default, `"unsafe"`, the model is told the call was interrupted. A tool that sends, pays or deletes stays unsafe,
  unless what it calls is idempotent by the `requestId` of the tool's context. `toolCallId` is no such key, as it is
  unique only in its session.
- **Approval is durable.** `policy.requiresApproval` lists the tiers whose calls wait for an operator, and a session may
  set its own rule. A waiting call is committed state, so the decision can come days later or after a restart.
  `listSessions()` tells which sessions wait by their `status`, so an app that starts up follows those, rather than
  replaying every session
  ([Listing and naming sessions](https://motoko.chia1104.dev/docs/core/listing-and-naming-sessions.md)). Decide
  with `session.approve([{ toolCallId, approved, comment? }])`, or `decide` from `useMotokoSession`. A batch applies
  whole or not at all. A message or a `continue` from somewhere the operator does not watch, such as another device,
  gates its own run with `requiresApproval: { add }` on `submit` or `continue`
  ([An input's rule](https://motoko.chia1104.dev/docs/core/approvals.md#an-inputs-approval-rule)).
  To keep an operator from being asked about a call that cannot run, give the tool a `check`
  ([Checking a call](https://motoko.chia1104.dev/docs/core/definitions.md#checking-a-call)).
  To let some gated calls run unasked, such as in an auto mode, give the runtime `autoApprove`, never a listener that
  calls `approve`: the decision then shows as `auto`
  ([Calls the app decides](https://motoko.chia1104.dev/docs/core/approvals.md#calls-the-app-decides)).
  A tool that may act only on a person's word reads `approvedBy` from its context, never a record of its own, which a
  restart loses ([Tools](https://motoko.chia1104.dev/docs/core/definitions.md#tools)).
- **Never send a session's events to a client as they are.** On the server, `session.events()`, `wait` and
  motoko-pi's `onEvent` quote the provider's and the tools' own errors, which may hold part of a key. `motokoHandler`, `sessionEventStream` and
  `MotokoCapability` hide them. An app with a transport of its own puts each event through wire's `publicEvent`
  ([What a client reads of an error](https://motoko.chia1104.dev/docs/wire/events.md#what-a-client-reads-of-an-error)).
- **Say what a message does to a busy session.** `whenBusy: "queue"`, the default, starts the next run after this one
  answers. `"steer"` joins the run going on at its next tool round. `"reject"` throws `SessionBusyError`. A model or
  thinking level the user picks for a message goes in that `submit`'s `configure`, never in a `configure()` before
  it, which changes the run going on
  ([A message's change](https://motoko.chia1104.dev/docs/core/sending-messages.md#a-messages-change)).
- **A long-lived process carries on unfinished work.** Call `await runtime.recover()` as it starts, set
  `closeIdleAfterMs`, and `await runtime.close()` on shutdown. Servers that share a database also call `recover()`
  every lease TTL, so another server's crashed work carries on.
- **The server chooses what a session runs with.** The wire's `createSession` carries only a request ID. The model,
  tools, approval rule, turn limit and metadata of a browser's session come from `motokoHandler`'s `sessionOptions`
  or from the server's own `createSession` call
  ([Session settings](https://motoko.chia1104.dev/docs/core/session-settings.md)).
- **Pass the runtime's `onReport`.** A failure that fails no call of the app's reaches only `onReport`, and so does the
  cause behind a `modelsFor` or `portsFor` that throws. Send the reports to the app's logging.
- **Schemas need both Standard Schema and Standard JSON Schema.** zod's schemas have both, and `zod/mini`'s lack the
  second. A tool's `parameters` and an agent's `output` are object schemas, and they validate synchronously
  ([Definitions](https://motoko.chia1104.dev/docs/core/definitions.md#schemas)).
- **Name models the user or the docs name.** Do not invent a model ID.

## Where each topic is

Every page is at `https://motoko.chia1104.dev<path>.md`.

| The app wants to                                             | Page                                                     |
| ------------------------------------------------------------ | -------------------------------------------------------- |
| define tools, delegates, deferred tools or agents            | `/docs/core/definitions`                                 |
| know every runtime, instance and session call                | `/docs/core/the-session-contract`                        |
| send a message, steer a run, or queue behind it              | `/docs/core/sending-messages`                            |
| pick a session's model, tools, approval rule or turn limit   | `/docs/core/session-settings`                            |
| let tools and `autoApprove` remember what a session did      | `/docs/core/session-state`                               |
| get a message's answer, or the reason it has none            | `/docs/core/waiting-for-an-answer`                       |
| carry on a run that ended without an answer                  | `/docs/core/continuing-a-run`                            |
| list sessions with their status, title them, keep metadata   | `/docs/core/listing-and-naming-sessions`                 |
| hear every session's events on the server                    | `/docs/pi/events-from-committed-state`                   |
| hand tasks to one sub-agent, or to several at once           | `/docs/core/delegates`                                   |
| wait for work elsewhere, or ask another instance             | `/docs/core/deferred-tools`                              |
| get an answer as JSON of a schema                            | `/docs/core/structured-answers`                          |
| send or return images                                        | `/docs/core/images`                                      |
| track spend, cap it, or show how full a session's context is | `/docs/core/usage-and-budgets`                           |
| summarize long sessions                                      | `/docs/core/compacting-a-session`                        |
| delete a session                                             | `/docs/core/deleting-a-session`                          |
| move an instance, such as from a desktop app to a server     | `/docs/core/moving-an-instance`                          |
| set `createPiRuntime`'s options, or read its reports         | `/docs/pi/the-runtime`                                   |
| keep each user's keys and capabilities to their own instance | `/docs/pi/models-and-ports-per-caller`                   |
| gate tool calls on an operator's approval                    | `/docs/core/approvals`, then `/docs/pi/durable-approval` |
| put memory or retrieved documents into a session's requests  | `/docs/pi/context`                                       |
| tell the model something with a message that no user sees    | `/docs/core/sending-messages#a-messages-context`         |
| add pi-durable tools, hooks or tasks of the app's own        | `/docs/pi/app-extensions`                                |
| use tool search or code mode                                 | `/docs/pi/tools-for-pi`                                  |
| render a session's events in a UI                            | `/docs/wire/events`, `/docs/wire/the-session-view`       |
| show what a message carries in the UI, such as its files     | `/docs/wire/events#a-messages-details`                   |
| authenticate and authorize HTTP calls                        | `/docs/node/serving-over-http`                           |
| write a host or a store of the app's own                     | `/docs/pi/the-host-contract`                             |

## Before you call it done

- Typecheck the app against the installed packages.
- Check that the app's `package.json` names every `@earendil-works/*` package at exactly the version the docs' install
  commands name, with no `^` or `~`.
- Check each rule of "What is easy to get wrong" against the code: who names the instance, where keys come from,
  which tools are `replay: "safe"`, and whether the process recovers and closes.
- Tell the user what you could not check against a page, such as a page you could not fetch.
