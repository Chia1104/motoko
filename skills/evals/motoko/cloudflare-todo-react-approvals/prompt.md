---
tags: [skill-creator]
max_turns: 40
timeout_seconds: 1200
allowed_tools: [Read, Glob, Grep, Skill, Write, Edit, Bash, WebFetch]
---

Building on Cloudflare Workers. I want each signed-in user to have their own agent living in a Durable Object, with a todo list kept in that object's own storage. The agent can list todos and add or complete them; adding or completing should ask the user first. Model access should go through Workers AI so the Worker holds no API key. The frontend is React (Vite). Please write the Worker and Durable Object code using Motoko (the @chia1104/motoko-* packages), the wrangler.jsonc, and a React chat component with Approve and Deny buttons. Our auth: `getUserId(request, env)` returns the signed-in user's id or null.
