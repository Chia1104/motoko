import { assertScope } from "@chia1104/motoko-core";
import type { StorageScope } from "@chia1104/motoko-core";

export function validateScope(scope: StorageScope): StorageScope {
  assertScope(scope);
  return { kind: scope.kind, name: scope.name };
}

export const describeScope = (scope: StorageScope): string =>
  `${JSON.stringify(scope.kind)}/${JSON.stringify(scope.name)}`;
