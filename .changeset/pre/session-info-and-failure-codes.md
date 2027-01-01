---
"@chia1104/motoko-wire": patch
"@chia1104/motoko-core": patch
"@chia1104/motoko-pi": patch
"@chia1104/motoko-durable": patch
"@chia1104/motoko-client": patch
---

An app reads one session without listing them all: `session.info()` on the server, the wire's `getSession` call, and `client.getSession(sessionId)`. Each answers the session as `listSessions` lists it now. They answer a child session too, which the list leaves out, titled by the start of its task.

A missing answer says why in fields an app can branch on or store. The answers a delegate's `finish` gets, and the reply `deliverReply` gets for an ask, now carry `reason` with `isError`, and the `code` of the run's end when it has one, such as `model_error` or `turn_limit`. `text` stays as it was. Core exports the types `RunAnswer` and `UnansweredReason`.
