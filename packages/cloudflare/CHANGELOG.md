# @chia1104/motoko-cloudflare

## 0.1.0-beta.4

### Minor Changes

- 3813f6e: Motoko moves to pi 1.12.0, and `@chia1104/motoko-cloudflare` to the Agents SDK 0.39.
  
  What an app must do:
  
  - Install every `@earendil-works/*` package it has at exactly `1.12.0`, with `-E`.
  - On Cloudflare, install `agents@~0.39.0`. It removes import paths such as `agents/schedule`, now `agents/schedules/parser`. Its release notes list them all.
  
  On motoko-pi, a compaction no longer fails because a high thinking level used up the summary's token limit: pi now sets no such limit.

### Patch Changes

- Updated dependencies [176f128]
- Updated dependencies [3813f6e]
- Updated dependencies [6fc0b93]
- Updated dependencies [6fc0b93]
  - @chia1104/motoko-wire@0.1.0-beta.4
  - @chia1104/motoko-core@0.1.0-beta.4
  - @chia1104/motoko-pi@0.1.0-beta.4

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
  - @chia1104/motoko-pi@0.1.0-beta.3

## 0.1.0-beta.2

### Patch Changes

- Updated dependencies [a52ff1a]
- Updated dependencies [942910f]
  - @chia1104/motoko-core@0.1.0-beta.2
  - @chia1104/motoko-pi@0.1.0-beta.2
  - @chia1104/motoko-wire@0.1.0-beta.2

## 0.1.0-beta.1

### Patch Changes

- 13f0bc1: Published from GitHub Actions through npm trusted publishing, with a provenance attestation. The code is the same as `0.1.0-beta.0`.
- Updated dependencies [13f0bc1]
  - @chia1104/motoko-wire@0.1.0-beta.1
  - @chia1104/motoko-core@0.1.0-beta.1
  - @chia1104/motoko-pi@0.1.0-beta.1

## 0.1.0-beta.0

### Minor Changes

- First beta.

### Patch Changes

- Updated dependencies
  - @chia1104/motoko-wire@0.1.0-beta.0
  - @chia1104/motoko-core@0.1.0-beta.0
  - @chia1104/motoko-pi@0.1.0-beta.0
