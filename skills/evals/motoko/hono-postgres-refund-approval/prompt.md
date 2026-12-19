---
tags: [skill-creator]
max_turns: 40
timeout_seconds: 1200
allowed_tools: [Read, Glob, Grep, Skill, Write, Edit, Bash, WebFetch]
---

We're adding an AI assistant to our Hono API (Node 22, Postgres; there's already a `pg` Pool exported from `src/db.ts` as `pool`). Every signed-in user should get their own assistant. Our auth middleware `requireUser` puts `{ id, plan }` on `c.get("user")`. The assistant can look up the user's orders with `getOrders(userId)` from `src/orders.ts`, and it can refund an order with `refund(orderId)`, but a refund must wait until the user approves it in the UI, even if the server restarts in between. We want to use Motoko (the @chia1104/motoko-* packages) for this. Write the server side: the agent and its tools, the runtime setup, and mounting it on the Hono app in `src/index.ts`. Also list the dependencies to add to package.json.
