# apps/web

The demo chat, as three private workspace projects: `shared/` (the agent and the chat UI), `cloudflare/` and `node/`
(two Void apps that serve them). README.md says how each runs; keep it in step with the code.

- `shared/` is consumed as source. `src/agent.ts` holds no provider or credential; `src/chat.tsx` takes a
  `MotokoClient` and knows nothing of the host or the transport. Both apps render it unchanged.
- `cloudflare/` runs in the Workers runtime and the browser: no `@chia1104/motoko-node`, store or `node:*` import.
  Its Durable Object is `durable-objects/assistant.ts`; Void derives the binding (`ASSISTANT`), the class name and the
  migration from the file's resource name, so renaming either loses the objects' storage.
- `node/`'s server code lives in `src/server/`. Long-lived values (the pool, the runtime, pending sign-ins) are made
  through `once()`, because the dev server evaluates a module again when it changes and two runtimes must never write
  one instance.
- `node/` is checked twice: `tsconfig.json` as Node runs the server, `tsconfig.pages.json` as a browser runs the pages.
  A page's props type lives in `src/props.ts`, so the pages' check reads no server code.
- Void refuses a `.env.example` (only `.env` is allowed) and a `durable-objects/` directory under `target: "node"`.
  Its CLI needs Node 24.22 or later, so CI checks the apps on its Node 26 leg only.
- To check a change: `vp run --filter './apps/web/*' typecheck` and `build`, then run the app it touches (README).
