---
"@chia1104/motoko-wire": patch
"@chia1104/motoko-core": patch
"@chia1104/motoko-pi": patch
"@chia1104/motoko-durable": patch
"@chia1104/motoko-client": patch
---

`withdraw` hands back the input it took: with the outcome `withdrawn`, its result has the `input`, with its text, `details` and images, as `abort` lists one. An app puts it back in its message box without reading the session's queue first.
