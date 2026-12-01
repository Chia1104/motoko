import { describe, it } from "vite-plus/test";

import { handleJob, startOn } from "../examples/queue-driver.ts";
import type { JobQueue } from "../examples/queue-driver.ts";
import { memoryDriver } from "../src/index.ts";
import type { SessionRef } from "../src/index.ts";
import { registerDriverConformance } from "../src/testing.ts";

registerDriverConformance({ describe, it }, "memoryDriver", async (advance, use) => {
  const driver = memoryDriver(advance);
  try {
    await use((ref) => driver.start(ref));
  } finally {
    await driver.close();
  }
});

// The docs' queue driver, on a queue that runs a job again 10 ms after its handler throws.
registerDriverConformance({ describe, it }, "the queue driver of examples/queue-driver.ts", async (advance, use) => {
  const timers = new Set<ReturnType<typeof setTimeout>>();
  let stopped = false;
  const later = (ms: number, run: () => void) => {
    if (stopped) return;
    const timer = setTimeout(() => {
      timers.delete(timer);
      run();
    }, ms);
    timers.add(timer);
  };
  const queue: JobQueue = {
    async send(job: SessionRef, options) {
      const run = () => void handleJob({ advance }, queue, job).catch(() => later(10, run));
      later(options?.delayMs ?? 0, run);
    },
  };
  try {
    await use(startOn(queue));
  } finally {
    stopped = true;
    for (const timer of timers) clearTimeout(timer);
  }
});
