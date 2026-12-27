---
"@chia1104/motoko-wire": minor
"@chia1104/motoko-core": minor
"@chia1104/motoko-pi": minor
"@chia1104/motoko-durable": minor
"@chia1104/motoko-node": minor
"@chia1104/motoko-cloudflare": minor
---

A client no longer reads the error text of a provider, a tool or the server, which may hold part of a key. `motokoHandler`, `sessionEventStream` and `MotokoCapability` send every event through wire's new `publicEvent`, which puts Motoko's own words in place of it, such as `The model request failed.` The `code` of a run's end stays.

What an app must do:

- An app that shows its users more passes `present`, which gets each event as the runtime gave it. `(event) => event` sends what was sent before.
- An app that sends `session.events()` to clients through a transport of its own puts each event through `publicEvent`, and the `error` of a `wait` through `publicRunError`.

On the server, `session.events()` and `wait` give errors as before. `motoko-durable` also reports each failed model request to `onReport` as `request_failed`, with the provider's text. A model that asked a sub-agent or another agent now reads only the code of its failure.
