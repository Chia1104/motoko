---
"@chia1104/motoko-durable": patch
---

An abort keeps the reply that streamed so far, and counts what its request spent, when the app's `start` starts a second driver beside the one that sends the request, as a job queue or Vercel Workflow does. Before, the second driver could end the run first, and both were lost. The step that sent the request now has 3 seconds to end the run, so an abort whose step died ends the run that much later. `registerDriverConformance` checks it.
