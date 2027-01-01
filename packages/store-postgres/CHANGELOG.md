# @chia1104/motoko-store-postgres

## 0.1.0-beta.4

### Minor Changes

- 3813f6e: Motoko moves to pi 1.12.0, and `@chia1104/motoko-cloudflare` to the Agents SDK 0.39.
  
  What an app must do:
  
  - Install every `@earendil-works/*` package it has at exactly `1.12.0`, with `-E`.
  - On Cloudflare, install `agents@~0.39.0`. It removes import paths such as `agents/schedule`, now `agents/schedules/parser`. Its release notes list them all.
  
  On motoko-pi, a compaction no longer fails because a high thinking level used up the summary's token limit: pi now sets no such limit.

### Patch Changes

- Updated dependencies [112e376]
- Updated dependencies [176f128]
- Updated dependencies [3813f6e]
- Updated dependencies [6fc0b93]
- Updated dependencies [6fc0b93]
  - @chia1104/motoko-durable@0.1.0-beta.4
  - @chia1104/motoko-core@0.1.0-beta.4
  - @chia1104/motoko-pi@0.1.0-beta.4

## 0.1.0-beta.3

### Patch Changes

- Updated dependencies [0b99353]
  - @chia1104/motoko-core@0.1.0-beta.3
  - @chia1104/motoko-pi@0.1.0-beta.3
  - @chia1104/motoko-durable@0.1.0-beta.3

## 0.1.0-beta.2

### Patch Changes

- Updated dependencies [071f385]
- Updated dependencies [a52ff1a]
- Updated dependencies [942910f]
  - @chia1104/motoko-durable@0.1.0-beta.2
  - @chia1104/motoko-core@0.1.0-beta.2
  - @chia1104/motoko-pi@0.1.0-beta.2

## 0.1.0-beta.1

### Patch Changes

- 13f0bc1: Published from GitHub Actions through npm trusted publishing, with a provenance attestation. The code is the same as `0.1.0-beta.0`.
- Updated dependencies [13f0bc1]
  - @chia1104/motoko-core@0.1.0-beta.1
  - @chia1104/motoko-pi@0.1.0-beta.1
  - @chia1104/motoko-durable@0.1.0-beta.1

## 0.1.0-beta.0

### Minor Changes

- First beta.

### Patch Changes

- Updated dependencies
  - @chia1104/motoko-core@0.1.0-beta.0
  - @chia1104/motoko-pi@0.1.0-beta.0
  - @chia1104/motoko-durable@0.1.0-beta.0
