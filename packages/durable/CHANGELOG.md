# @chia1104/motoko-durable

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
