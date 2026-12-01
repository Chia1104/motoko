/** Names one instance by its agent kind and its name. `assertScope` says which scopes are valid. */
export interface StorageScope {
  kind: string;
  name: string;
}

/** A stable string for a scope, for maps and lease tables. */
export function scopeKey(scope: StorageScope): string {
  return JSON.stringify([scope.kind, scope.name]);
}

const MAX_SCOPE_PART = 1024;

export function scopePartProblem(value: unknown): string | undefined {
  if (typeof value !== "string") return "must be a string";
  if (value.length === 0) return "must not be empty";
  if (!value.isWellFormed()) return "must be well-formed Unicode (no lone surrogates)";
  if (value.includes("\0")) return "must not contain a NUL character";
  if (codePointsExceed(value, MAX_SCOPE_PART)) return `must have at most ${MAX_SCOPE_PART} characters`;
  return undefined;
}

function codePointsExceed(value: string, max: number): boolean {
  return value.length > max && [...value].length > max;
}

/**
 * The one definition of a valid scope, for every runtime, host and storage. `kind` and `name` are each a string of 1 to
 * 1024 Unicode code points that is well-formed Unicode by `isWellFormed()` and has no NUL character. Throws a
 * `TypeError` naming the part that is not.
 */
export function assertScope(scope: StorageScope): void {
  if (typeof scope !== "object" || scope === null)
    throw new TypeError("A scope must be an object with a kind and a name");
  for (const part of ["kind", "name"] as const) {
    const problem = scopePartProblem(scope[part]);
    if (problem !== undefined) throw new TypeError(`A scope's ${part} ${problem}`);
  }
}
