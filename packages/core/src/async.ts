/** `setTimeout`'s longest delay, in ms. A timer set for longer fires at once. */
export const MAX_TIMEOUT_MS = 2 ** 31 - 1;

/**
 * Settles as `work` does, or rejects once the signal aborts, even while `work` is still under way: with `reason()`, by
 * default the signal's reason. A runtime's `wait` settles this way when its caller's signal aborts or it closes.
 */
export function untilAborted<T>(
  work: Promise<T>,
  signal: AbortSignal | undefined,
  reason: () => unknown = () => signal?.reason,
): Promise<T> {
  if (signal === undefined) return work;
  return new Promise<T>((resolve, reject) => {
    const stop = () => reject(reason());
    // `work` is under way already, so it gets its handler whatever the signal says.
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", stop));
    if (signal.aborted) return stop();
    signal.addEventListener("abort", stop, { once: true });
  });
}
