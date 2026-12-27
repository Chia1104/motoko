---
"@chia1104/motoko-core": patch
"@chia1104/motoko-pi": patch
"@chia1104/motoko-durable": patch
---

`session.submit` takes a `context`: text the model reads after the message's own text, such as the time or what a typed command stands for, and that no client is shown. It is kept with the message, so every later request reads it in the same place. Before, an app on `motoko-durable` had to put it into `text` and swap the user's words back in before showing them.
