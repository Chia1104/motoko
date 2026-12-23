import type { ConversationDocToken, Extension } from "@earendil-works/pi-durable";

import type { AppExtension, PiAutoApprove } from "@chia1104/motoko-pi";

/** The app's `web` extension, whose `read_page` the agent's policy gates. Not Motoko's. */
declare const web: Extension;
/** The pages the session's searches found, in a document the extension's `web_search` writes. Not Motoko's. */
declare const FoundPages: ConversationDocToken<{ urls: string[] }>;
/** The app's own test of an address. Not Motoko's. */
declare function reachable(url: string): boolean;

/** For `extensionsFor`: no operator is asked about a page that cannot be read. */
export const webExtension: AppExtension = {
  extension: web,
  tier: (toolName) => (toolName === "read_page" ? "network" : "read"),
  check({ name, arguments: args }) {
    if (name === "read_page" && !reachable(String(args.url))) throw new Error(`${String(args.url)} cannot be read`);
    return undefined;
  },
};

/** For `createPiRuntime`: a page the session's own searches found is read unasked. */
export const autoApprove: PiAutoApprove = async ({ toolName, args }, api, context) => {
  if (toolName !== "read_page") return false;
  const found = await api.snapshot(FoundPages, api.conversationId, context);
  return found?.urls.includes(String(args.url)) === true;
};
