---
"@chia1104/motoko-wire": patch
"@chia1104/motoko-core": patch
"@chia1104/motoko-pi": patch
"@chia1104/motoko-durable": patch
---

A session takes `maxRunCost`, how much one run may cost, wherever it takes `maxToolCalls`: `createSession`, `configure`, a message's or a `continue`'s `configure`, and a delegate's task. Once the run's replies and its sub-agents cost that much, further calls do not run and ask no operator. The model reads that the limit is reached and that it should answer with what it has, so the run still ends with an answer. A session's `budget` only refuses the next input, which bounds nothing in a session with one message, such as a scheduled task's.

On motoko-pi, what the run's tools report to pi-durable as their usage counts too.

It is no hard cap: the reply that reaches it and the answer after it are paid for too, and `maxTurns` is what ends a run that calls on all the same. A model without prices in pi-ai's `Models` costs nothing, so its runs never reach it.
