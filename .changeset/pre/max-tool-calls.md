---
"@chia1104/motoko-core": patch
"@chia1104/motoko-pi": patch
"@chia1104/motoko-durable": patch
---

A session takes `maxToolCalls`, the most tool calls one run makes, wherever it takes `maxTurns`: `createSession`, `configure`, a message's or a `continue`'s `configure`, and a delegate's task. A call past it does not run and asks no operator. The model reads that the limit is used and that it should answer with what it has, so the run still ends with an answer. `maxTurns` still ends a run that calls on all the same. The count comes from what is stored, so a restart or a wait for approval does not start it over.
