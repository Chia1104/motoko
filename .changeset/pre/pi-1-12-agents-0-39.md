---
"@chia1104/motoko-core": minor
"@chia1104/motoko-pi": minor
"@chia1104/motoko-durable": minor
"@chia1104/motoko-node": minor
"@chia1104/motoko-cloudflare": minor
"@chia1104/motoko-store-postgres": minor
"@chia1104/motoko-store-mysql": minor
---

Motoko moves to pi 1.12.0, and `@chia1104/motoko-cloudflare` to the Agents SDK 0.39.

What an app must do:

- Install every `@earendil-works/*` package it has at exactly `1.12.0`, with `-E`.
- On Cloudflare, install `agents@~0.39.0`. It removes import paths such as `agents/schedule`, now `agents/schedules/parser`. Its release notes list them all.

On motoko-pi, a compaction no longer fails because a high thinking level used up the summary's token limit: pi now sets no such limit.
