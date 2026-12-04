import { scopeKey } from "@chia1104/motoko-core";
import type { StorageScope } from "@chia1104/motoko-core";

/** One session, as a driver names it. It is plain JSON, so an engine can keep it with its run. */
export interface SessionRef {
  readonly scope: StorageScope;
  readonly sessionId: string;
}

/**
 * What the driver does after `advance`. `continue` calls it again now, and `sleep` calls it again after `ms`. `park`
 * and `done` stop: the session waits for an operator's decision or a delegate's child session, or has nothing left to
 * do, and the runtime starts the driver again once it gets work.
 */
export type AdvanceResult =
  | { readonly kind: "continue" }
  | { readonly kind: "sleep"; readonly ms: number }
  | { readonly kind: "park" }
  | { readonly kind: "done" };

/** A session's step, which a driver calls until it returns `park` or `done`. */
export type Advance = (ref: SessionRef) => Promise<AdvanceResult>;

/** The driver the runtime runs when the app gives it none: loops in the app's own process, which keep nothing across a restart. */
export interface MemoryDriver {
  /** Starts the session's loop, or wakes a sleeping one, or sends a running one round once more when it would stop. */
  start(ref: SessionRef): void;
  /** Stops every loop and resolves once they stopped. */
  close(): Promise<void>;
}

/** setTimeout's longest delay. A longer sleep wakes early, and the step after it sleeps again for what is left. */
const MAX_DELAY = 2 ** 31 - 1;

/** Resolves after `ms`, once `signal` aborts, or once `wake` is called, which it sets while it waits. */
function delay(ms: number, signal: AbortSignal, waker?: { wake?: () => void }): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      if (waker !== undefined) delete waker.wake;
      resolve();
    };
    const timer = setTimeout(done, Math.min(ms, MAX_DELAY));
    signal.addEventListener("abort", done, { once: true });
    if (waker !== undefined) waker.wake = done;
  });
}

/**
 * A driver within this process: one loop per session, which calls `advance` until it returns `park` or `done`, waits as
 * `sleep` says unless a start comes first, and calls it again after a throw, which it hands to `failed`, with a backoff from 10 ms to 5 s. A
 * process that stops loses its loops, so it keeps nothing across a restart.
 */
export function memoryDriver(advance: Advance, failed?: (ref: SessionRef, error: unknown) => void): MemoryDriver {
  const closing = new AbortController();
  const loops = new Map<string, { again: boolean; wake?: () => void; done: Promise<void> }>();
  const run = async (ref: SessionRef, key: string, state: { again: boolean; wake?: () => void }) => {
    let failures = 0;
    while (!closing.signal.aborted) {
      // A start from here on asks for a step after it, so it sets `again` anew.
      state.again = false;
      let next: AdvanceResult;
      try {
        next = await advance(ref);
        failures = 0;
      } catch (error) {
        if (closing.signal.aborted) return;
        failed?.(ref, error);
        await delay(Math.min(10 * 2 ** failures++, 5_000), closing.signal);
        continue;
      }
      if (next.kind === "continue") continue;
      if (next.kind === "sleep") {
        // A start during the step or the sleep cuts the sleep short: it brings work that cannot wait, such as an abort.
        if (!state.again) await delay(next.ms, closing.signal, state);
        continue;
      }
      // The loop leaves in the same synchronous step as its last look at `again`, so a start after it begins a new loop.
      if (!state.again) {
        loops.delete(key);
        return;
      }
    }
  };
  return {
    start(ref) {
      if (closing.signal.aborted) return;
      const key = JSON.stringify([scopeKey(ref.scope), ref.sessionId]);
      const running = loops.get(key);
      if (running !== undefined) {
        running.again = true;
        running.wake?.();
        return;
      }
      const state = { again: false, done: Promise.resolve() };
      loops.set(key, state);
      state.done = run(ref, key, state).finally(() => {
        if (loops.get(key) === state) loops.delete(key);
      });
    },
    async close() {
      closing.abort();
      await Promise.allSettled([...loops.values()].map((loop) => loop.done));
    },
  };
}
