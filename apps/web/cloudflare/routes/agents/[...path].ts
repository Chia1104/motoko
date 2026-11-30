import { routeAgentRequest } from "agents";
import { defineHandler } from "void";

import { visitorOfRequest } from "../../src/visitor.ts";

/**
 * Every connection to an object may make every call on its sessions, so a visitor reaches the object named after their
 * cookie alone (`/agents/assistant/<visitor>`), before the request gets there.
 */
function ownObjectOnly(request: Request, route: { readonly name: string }): Response | undefined {
  return route.name === visitorOfRequest(request) ? undefined : new Response("Forbidden", { status: 403 });
}

/** The Agents SDK's socket and HTTP requests, routed to the visitor's `AssistantAgent`. */
const toAgent = defineHandler(async (c) => {
  const routed = await routeAgentRequest(c.req.raw, c.env, {
    onBeforeConnect: ownObjectOnly,
    onBeforeRequest: ownObjectOnly,
  });
  return routed ?? c.notFound();
});

export const GET = toAgent;
export const POST = toAgent;
