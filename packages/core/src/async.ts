/** `setTimeout`'s longest delay, in ms. A timer set for longer fires at once. */
export const MAX_TIMEOUT_MS = 2 ** 31 - 1;

/** How a retry waits: `firstMs` before the first, then twice as long each time, up to `maxMs`. */
export interface Backoff {
  readonly firstMs: number;
  readonly maxMs: number;
}

/** The wait before retry number `retry`, from 0: `firstMs`, then twice as long each time, up to `maxMs`. */
export const backoffMs = ({ firstMs, maxMs }: Backoff, retry: number): number => Math.min(firstMs * 2 ** retry, maxMs);

/**
 * Option `name` of milliseconds, or `fallback` when it is left out. Throws a TypeError unless it is a number from `min`
 * to `MAX_TIMEOUT_MS`.
 */
export function msOption(name: string, value: number | undefined, fallback: number, min = 0): number {
  const ms = value ?? fallback;
  if (!(typeof ms === "number" && ms >= min && ms <= MAX_TIMEOUT_MS)) {
    throw new TypeError(`\`${name}\` must be a number of milliseconds from ${min} to ${MAX_TIMEOUT_MS}`);
  }
  return ms;
}

/** Option `name` that counts, or `fallback` when it is left out. Throws a TypeError unless it is a whole number of `min` or more. */
export function countOption(name: string, value: number | undefined, fallback: number, min: number): number {
  const count = value ?? fallback;
  if (!(Number.isSafeInteger(count) && count >= min)) {
    throw new TypeError(`\`${name}\` must be a whole number of ${min} or more`);
  }
  return count;
}

/** Throws a TypeError unless `options` gives exactly one of `one` and `other`, a static value and its resolver. */
export function assertOneOf<Options>(options: Options, one: keyof Options & string, other: keyof Options & string) {
  if ((options[one] === undefined) === (options[other] === undefined)) {
    throw new TypeError(`Pass exactly one of \`${one}\` and \`${other}\``);
  }
}

/**
 * Backoff option `name`, each field given over `defaults`'s. A `maxMs` left out is at least `firstMs`. Throws a
 * TypeError unless both are milliseconds as `msOption` takes them, `firstMs` at least 1, so a retry never runs in a
 * tight loop, and `maxMs` at least `firstMs`.
 */
export function backoffOption(name: string, given: Partial<Backoff> | undefined, defaults: Backoff): Backoff {
  const firstMs = msOption(`${name}.firstMs`, given?.firstMs, defaults.firstMs, 1);
  const maxMs = msOption(`${name}.maxMs`, given?.maxMs, Math.max(defaults.maxMs, firstMs));
  if (maxMs < firstMs) throw new TypeError(`\`${name}.maxMs\` must be at least \`${name}.firstMs\``);
  return { firstMs, maxMs };
}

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
