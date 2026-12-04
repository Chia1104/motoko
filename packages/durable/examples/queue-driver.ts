import type { DurableRuntime, SessionRef } from "@chia1104/motoko-durable";

/**
 * The app's job queue, which a durable engine stands for here: it delivers every job at least once, runs it again when
 * its handler throws, and holds a job sent with a delay until then.
 */
export interface JobQueue {
  send(job: SessionRef, options?: { readonly delayMs?: number }): Promise<void>;
}

export const startOn = (queue: JobQueue) => (ref: SessionRef) => queue.send(ref);

export async function handleJob(
  runtime: Pick<DurableRuntime, "advance">,
  queue: JobQueue,
  ref: SessionRef,
): Promise<void> {
  for (;;) {
    const next = await runtime.advance(ref);
    if (next.kind === "continue") continue;
    if (next.kind === "sleep") await queue.send(ref, { delayMs: next.ms });
    return;
  }
}
