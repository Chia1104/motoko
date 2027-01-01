---
"@chia1104/motoko-durable": patch
---

A compaction no longer fails because a high thinking level used up the summary's token limit, which ended every later run of the session with `model_error` too. The summary request took at most 80% of `compaction.reserveTokens`, thinking included. It now sets no limit, as on motoko-pi, and `reserveTokens` only decides when a compaction starts.
