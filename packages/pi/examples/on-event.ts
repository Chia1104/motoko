import type { InstanceEvent } from "@chia1104/motoko-pi";

/** The app's own way to have an instance's owner list the sessions again, such as a message to their windows. */
declare function sessionsChanged(owner: string): void;

/** For `createPiRuntime`: tells an owner's sidebar that a run or a wait for a decision began or ended. */
export function onEvent({ scope, event }: InstanceEvent): void {
  switch (event.type) {
    case "run:start":
    case "run:end":
    case "approval:request":
    case "approval:resolved":
      sessionsChanged(scope.name);
  }
}
