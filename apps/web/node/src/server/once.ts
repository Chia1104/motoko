const shared = ((globalThis as { __motokoWeb?: Map<string, unknown> }).__motokoWeb ??= new Map<string, unknown>());

/**
 * One value per process, made on first use. The dev server evaluates a module again when it changes, and a second
 * pool, runtime or lease table beside the first would let two runtimes write one instance.
 */
export function once<T>(key: string, make: () => T): T {
  if (!shared.has(key)) shared.set(key, make());
  return shared.get(key) as T;
}
