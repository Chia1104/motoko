import type { ImageStore } from "../images.ts";

import { assertEqual, fail } from "./harness.ts";

/** The test runner's `describe` and `it`, such as Vitest's. */
interface Runner {
  readonly describe: (name: string, body: () => void) => void;
  readonly it: (name: string, body: () => Promise<void>) => void;
}

/** Calls `use` once with an image store, then cleans up whatever it holds. */
export type ImageStoreProvider = (use: (store: ImageStore) => Promise<void>) => Promise<void>;

const hex = (length: number) =>
  Array.from(crypto.getRandomValues(new Uint8Array(length / 2)), (byte) => byte.toString(16).padStart(2, "0")).join("");

/** A key shaped as the runtime makes them, under a scope no other case uses. */
const keyIn = (scope: string) => `motoko/${scope}/${hex(64)}/${hex(64)}`;

function same(actual: Uint8Array | undefined, expected: Uint8Array, what: string): void {
  if (actual === undefined) fail(`${what}: expected ${expected.length} bytes, got none`);
  if (actual.length !== expected.length) fail(`${what}: expected ${expected.length} bytes, got ${actual.length}`);
  const at = actual.findIndex((byte, index) => byte !== expected[index]);
  if (at !== -1) fail(`${what}: byte ${at} differs: expected ${expected[at]}, got ${actual[at]}`);
}

const cases: Record<string, (store: ImageStore) => Promise<void>> = {
  async "gives back the bytes it was given, every byte value included, and undefined for a key it never held"(store) {
    const key = keyIn(hex(64));
    const bytes = Uint8Array.from({ length: 256 * 4 }, (_, at) => at % 256);
    await store.put(key, bytes, "image/png");
    same(await store.get(key), bytes, "the bytes read back");
    assertEqual(await store.get(keyIn(hex(64))), undefined, "a key it never held");
  },

  async "takes the same key again, as a retry puts it, and keeps one object"(store) {
    const key = keyIn(hex(64));
    const bytes = Uint8Array.of(1, 2, 3);
    await store.put(key, bytes, "image/png");
    await store.put(key, bytes, "image/png");
    same(await store.get(key), bytes, "the bytes after a second put");
  },

  async "keeps an image of 4.5 MiB, the most pi-durable fits one to"(store) {
    const key = keyIn(hex(64));
    const bytes = Uint8Array.from({ length: 4.5 * 1024 * 1024 }, (_, at) => (at * 31) % 251);
    await store.put(key, bytes, "image/jpeg");
    same(await store.get(key), bytes, "the bytes read back");
  },
};

/**
 * Registers what every image store must do under `name`: give back exactly the bytes it was given, and take a key
 * again. Each case works on keys no other case uses, so one store, such as a shared bucket, may serve them all.
 */
export function registerImageStoreConformance(runner: Runner, name: string, withStore: ImageStoreProvider): void {
  runner.describe(name, () => {
    for (const [title, run] of Object.entries(cases)) runner.it(title, () => withStore(run));
  });
}
