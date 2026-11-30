import { useAgent } from "agents/react";

import { motokoClient, webSocketTransport } from "@chia1104/motoko-client";
import { Chat } from "@chia1104/motoko-web-shared/chat";

import type { Props } from "./index.server";

export default function Home({ visitor }: Props) {
  // The binding `ASSISTANT` in kebab case, and the object named after the visitor: the route admits them alone.
  const agent = useAgent({ agent: "assistant", name: visitor });
  // The socket's one client, the same at every render.
  const client = motokoClient(webSocketTransport(agent));

  return (
    <Chat
      client={client}
      title="Motoko on Cloudflare"
      subtitle="Workers AI, in a Durable Object of your own"
      account={<span className="motoko-chat__muted">Visitor {visitor.slice(0, 8)}</span>}
    />
  );
}
