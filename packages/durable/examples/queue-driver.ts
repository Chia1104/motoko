import type { DurableRuntime, SessionRef } from "@chia1104/motoko-durable";

/**
 * The app's job queue, which a durable engine stands for here: it delivers every job at least once, runs it again when
 * its handler throws, and holds a job sent with a delay until then.
 */
export interface JobQueue {
  send(job: SessionRef, options?: { readonly delayMs?: number }): Promise<void>;
}

/** The runtime's `start`: a job per start, so a second start while one runs is only a second job. */
export const startOn = (queue: JobQueue) => (ref: SessionRef) => queue.send(ref);

/**
 * The queue's handler for a session's job. It steps the session until it parks or is done. A throw goes back to the
 * queue, which runs the job again, and `advance` picks up from what was committed. A sleep becomes a delayed job, so no
 * worker waits through it.
 */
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
