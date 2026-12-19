// The app's own routes for a chat's messages and its events, with its own paths, beside or instead of motokoHandler.
import { callErrorOf, runCall } from "@chia1104/motoko-core";
import type { AgentDefinition, MotokoRuntime } from "@chia1104/motoko-core";
import { sessionEventStream, statusOf } from "@chia1104/motoko-node/http";
import { callSchemas } from "@chia1104/motoko-wire";

/** The signed-in user, by the app's own sign-in: a session cookie it verifies, say. Not Motoko's. */
declare function signedInUser(request: Request): Promise<string | null>;

/** The runtime's errors as the client reads a call's; any other is the app's own. */
function refusal(error: unknown): Response {
  const known = callErrorOf(error);
  if (known === undefined) throw error;
  return Response.json({ error: known }, { status: statusOf(known.code) });
}

const CHAT_PATH = /^\/api\/chats\/([^/]+)\/(messages|events)$/;

/** The app's controller of a chat's messages, and of its events. A message's body is the protocol's, `{ method, params }`. */
export function chatRoutes(runtime: MotokoRuntime, assistant: AgentDefinition) {
  return async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    const [, chatId, route] = CHAT_PATH.exec(url.pathname) ?? [];
    if (chatId === undefined) return new Response("Not found", { status: 404 });
    const user = await signedInUser(request);
    if (user === null) return new Response("Sign in first", { status: 401 });
    const instance = runtime.get(assistant, user);

    if (route === "messages" && request.method === "POST") {
      const { params } = (await request.json()) as { params: unknown };
      const input = callSchemas.submit.params.safeParse(params);
      if (!input.success) {
        return Response.json({ error: { code: "invalid_request", message: input.error.message } }, { status: 400 });
      }
      // The app's services go here, around the call.
      return runCall(instance, { method: "submit", params: input.data }).then(
        (result) => Response.json({ result }),
        refusal,
      );
    }
    if (route === "events" && request.method === "GET") {
      return sessionEventStream(instance, chatId, {
        from: request.headers.get("last-event-id") ?? url.searchParams.get("from") ?? undefined,
        signal: request.signal,
      }).catch(refusal);
    }
    return new Response("Method not allowed", { status: 405 });
  };
}
