# Motoko web demo

One chat, on one Motoko agent, served two ways. Both apps are [Void](https://void.cloud/guide/) apps (Hono routes and
React pages on Vite) and render the same chat component; only the host, the model and the transport differ.

| App                         | Runs on                                                  | Replies from                            | Chats kept in       | Browser ↔ server |
| --------------------------- | -------------------------------------------------------- | --------------------------------------- | ------------------- | ---------------- |
| [`cloudflare/`](cloudflare) | a Worker, with one Agents SDK Durable Object per visitor | Workers AI                              | the object's SQLite | WebSocket        |
| [`node/`](node)             | a Node server you run                                    | OpenAI, on each user's own ChatGPT plan | Postgres            | HTTP and SSE     |

- [`shared/`](shared): the agent definition (`assistant`, a plain chat with no tools) and the `Chat` component, which
  takes a `MotokoClient` and never asks which transport it has.
- `cloudflare/`: `durable-objects/assistant.ts` is an Agents SDK `Agent` that installs `MotokoCapability`; Void binds it
  as `ASSISTANT`, a SQLite-backed class. `routes/agents/[...path].ts` hands its socket to the Agents SDK's
  `routeAgentRequest`, and the page talks to it with `useAgent` and `webSocketTransport`.
- `node/`: `src/server/runtime.ts` runs the agent on `@chia1104/motoko-store-postgres`, with `modelsFor` reading each
  account's tokens. `routes/motoko/[...path].ts` mounts `motokoHandler`, and the page talks to it with
  `httpTransport`.

Void's CLI needs Node 24.22 or later (26.12 or later on 26). Run everything from the app's directory.

## Cloudflare

```bash
cd apps/web/cloudflare
pnpm void account login   # Workers AI runs on your account, also in development
pnpm dev                  # http://localhost:5173
pnpm run deploy           # void deploy: builds, provisions the Durable Object, uploads
```

Each browser gets a random visitor id in an HTTP-only cookie, the first time it opens the page. That id names its
Durable Object, so it is the scope of its Motoko instance, and the route refuses a socket or request to any other
object (403). There is no other sign-in.

Without a Cloudflare sign-in, Void binds no Workers AI in development: the chat still opens, lists and follows its
sessions, and each reply ends with an error that says there is no model access. The model is `MODEL` in
`durable-objects/assistant.ts`.

## Node

```bash
cd apps/web/node
pnpm db:up        # Postgres 17 from compose.yml, on 127.0.0.1:5432
pnpm db:migrate   # Motoko's tables, then the app's own (schema motoko_web)
pnpm dev          # http://127.0.0.1:5173
```

For production, build, migrate, and run the server; it listens on `PORT` (default 3000):

```bash
pnpm build
pnpm db:migrate
PORT=3000 pnpm start   # node dist/ssr/index.js; SIGTERM closes the instances, then the pool
```

The server reads these from its environment, or from `.env` in the app's directory (Void allows that one file only, so
there is no `.env.example`):

| Variable                | Default                                               | What                                                       |
| ----------------------- | ----------------------------------------------------- | ---------------------------------------------------------- |
| `DATABASE_URL`          | `postgres://motoko:motoko@127.0.0.1:5432/motoko`      | compose.yml's Postgres                                     |
| `OPENAI_MODEL`          | `gpt-6.2-sol`                                         | the model replies run on                                   |
| `CHATGPT_CALLBACK_PORT` | the port the page was opened on (1455 from elsewhere) | the port of the `127.0.0.1` address the sign-in returns to |
| `PORT`                  | `3000`                                                | the built server's port                                    |

### Sign in with ChatGPT

The app signs users in with [Sign in with ChatGPT](https://developers.openai.com/siwc), and each user's replies then run
on their own ChatGPT plan: the server holds no OpenAI key. It runs the
[open-source flow](https://developers.openai.com/siwc/token-sharing-open-source/sign-in) itself
(`src/server/chatgpt.ts`), rather than pi-ai's, which waits on a loopback listener of its own:

1. `/auth/chatgpt` sends the browser to OpenAI with PKCE, a state and a nonce, and registers the app dynamically under
   this installation's host id (made by `db:migrate`). A cookie remembers which sign-in this browser started.
2. OpenAI returns the browser to `http://127.0.0.1:<port>/auth/callback`: it allows only a loopback address, and only
   its port varies. When the browser runs on the server's machine, that is the server itself, so open the app at
   `127.0.0.1` (a sign-in started at `localhost` moves there first). When it runs elsewhere, that page does not load:
   the sign-in page asks for its address, and `/auth/complete` takes it.
3. The server trades the code for tokens, verifies the ID token against OpenAI's keys (issuer, audience, nonce), keeps
   the tokens in `motoko_web.accounts`, and gives the browser a session cookie (its hash in `motoko_web.web_sessions`).

Each ChatGPT account (the ID token's subject) has a Motoko instance of its own, and `modelsFor` builds that instance's
models on a credential store that reads the account's row at every model request. pi-ai refreshes an expiring token
inside the store's `modify`, which holds the row's lock, so two requests never both spend the rotating refresh token.
Signing out revokes the tokens at OpenAI and ends every browser session of the account; its chats stay for the next
sign-in.

Mind that:

- The tokens are kept in the database as they are. Protect it as you would the keys themselves.
- Replies count against the user's plan, and OpenAI offers plan usage to open-source apps and selected partners only;
  see [its docs](https://developers.openai.com/siwc) before running this for others. The page shows "Using your
  ChatGPT plan" with a link to manage usage, as OpenAI's guidelines ask.
- Sign-ins waiting for their browser live in the server's memory: a restart, or a second server, starts them over.
