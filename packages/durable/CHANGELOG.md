# @chia1104/motoko-durable

## 0.1.0-beta.4

### Minor Changes

- 3813f6e: Motoko moves to pi 1.12.0, and `@chia1104/motoko-cloudflare` to the Agents SDK 0.39.
  
  What an app must do:
  
  - Install every `@earendil-works/*` package it has at exactly `1.12.0`, with `-E`.
  - On Cloudflare, install `agents@~0.39.0`. It removes import paths such as `agents/schedule`, now `agents/schedules/parser`. Its release notes list them all.
  
  On motoko-pi, a compaction no longer fails because a high thinking level used up the summary's token limit: pi now sets no such limit.

### Patch Changes

- 112e376: A compaction no longer fails because a high thinking level used up the summary's token limit, which ended every later run of the session with `model_error` too. The summary request took at most 80% of `compaction.reserveTokens`, thinking included. It now sets no limit, as on motoko-pi, and `reserveTokens` only decides when a compaction starts.
- 176f128: A session takes `maxRunCost`, how much one run may cost, wherever it takes `maxToolCalls`: `createSession`, `configure`, a message's or a `continue`'s `configure`, and a delegate's task. Once the run's replies and its sub-agents cost that much, further calls do not run and ask no operator. The model reads that the limit is reached and that it should answer with what it has, so the run still ends with an answer. A session's `budget` only refuses the next input, which bounds nothing in a session with one message, such as a scheduled task's.
  
  On motoko-pi, what the run's tools report to pi-durable as their usage counts too.
  
  It is no hard cap: the reply that reaches it and the answer after it are paid for too, and `maxTurns` is what ends a run that calls on all the same. A model without prices in pi-ai's `Models` costs nothing, so its runs never reach it.
- 6fc0b93: An app reads one session without listing them all: `session.info()` on the server, the wire's `getSession` call, and `client.getSession(sessionId)`. Each answers the session as `listSessions` lists it now. They answer a child session too, which the list leaves out, titled by the start of its task.
  
  A missing answer says why in fields an app can branch on or store. The answers a delegate's `finish` gets, and the reply `deliverReply` gets for an ask, now carry `reason` with `isError`, and the `code` of the run's end when it has one, such as `model_error` or `turn_limit`. `text` stays as it was. Core exports the types `RunAnswer` and `UnansweredReason`.
- 6fc0b93: `withdraw` hands back the input it took: with the outcome `withdrawn`, its result has the `input`, with its text, `details` and images, as `abort` lists one. An app puts it back in its message box without reading the session's queue first.
- Updated dependencies [176f128]
- Updated dependencies [3813f6e]
- Updated dependencies [6fc0b93]
- Updated dependencies [6fc0b93]
  - @chia1104/motoko-wire@0.1.0-beta.4
  - @chia1104/motoko-core@0.1.0-beta.4

## 0.1.0-beta.3

### Minor Changes

- 0b99353: A client no longer reads the error text of a provider, a tool or the server, which may hold part of a key. `motokoHandler`, `sessionEventStream` and `MotokoCapability` send every event through wire's new `publicEvent`, which puts Motoko's own words in place of it, such as `The model request failed.` The `code` of a run's end stays. A `lease_held` answer no longer names the lease's holder, such as a node's internal URL.
  
  What an app must do:
  
  - An app that shows its users more passes `present`, which gets each event as the runtime gave it. `(event) => event` sends what was sent before.
  - An app that sends `session.events()`, or what motoko-pi's `onEvent` hears, to clients through a transport of its own puts each event through `publicEvent`, and the `error` of a `wait` through `publicRunError`.
  
  On the server, `session.events()`, `wait` and `onEvent` give errors as before. Both runtimes also report each failed model request to `onReport` as `request_failed`, with the provider's text, so an app logs it there. A model that asked a sub-agent or another agent now reads the code of its failure, and the error only when that is in Motoko's own words.

### Patch Changes

- Updated dependencies [0b99353]
  - @chia1104/motoko-wire@0.1.0-beta.3
  - @chia1104/motoko-core@0.1.0-beta.3

## 0.1.0-beta.2

### Patch Changes

- 071f385: An abort keeps the reply that streamed so far, and counts what its request spent, when the app's `start` starts a second driver beside the one that sends the request, as a job queue or Vercel Workflow does. Before, the second driver could end the run first, and both were lost. This holds too when both drivers sent the request and one of the two failed. The step that sent the request now has 3 seconds to end the run, so an abort whose step died ends the run that much later. `registerDriverConformance` checks it.
- a52ff1a: A session takes `maxToolCalls`, the most tool calls one run makes, wherever it takes `maxTurns`: `createSession`, `configure`, a message's or a `continue`'s `configure`, and a delegate's task. A call past it does not run and asks no operator. The model reads that the limit is used and that it should answer with what it has, so the run still ends with an answer. `maxTurns` still ends a run that calls on all the same. The count comes from what is stored, so a restart or a wait for approval does not start it over.
- 942910f: `session.submit` takes a `context`: text the model reads after the message's own text, such as the time or what a typed command stands for, and that no client is shown. It is kept with the message, so every later request reads it in the same place. Before, an app on `motoko-durable` had to put it into `text` and swap the user's words back in before showing them.
- Updated dependencies [a52ff1a]
- Updated dependencies [942910f]
  - @chia1104/motoko-core@0.1.0-beta.2
  - @chia1104/motoko-wire@0.1.0-beta.2

## 0.1.0-beta.1

### Patch Changes

- 13f0bc1: Published from GitHub Actions through npm trusted publishing, with a provenance attestation. The code is the same as `0.1.0-beta.0`.
- Updated dependencies [13f0bc1]
  - @chia1104/motoko-wire@0.1.0-beta.1
  - @chia1104/motoko-core@0.1.0-beta.1

## 0.1.0-beta.0

### Minor Changes

- First beta.

### Patch Changes

- Updated dependencies
  - @chia1104/motoko-wire@0.1.0-beta.0
  - @chia1104/motoko-core@0.1.0-beta.0
