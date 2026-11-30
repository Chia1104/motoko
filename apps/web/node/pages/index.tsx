import { httpTransport, motokoClient } from "@chia1104/motoko-client";
import { Chat } from "@chia1104/motoko-web-shared/chat";

import type { HomeProps } from "../src/props.ts";

// The page's one client, over HTTP and SSE to the server's `/motoko` routes; the session cookie rides along.
const client = motokoClient(httpTransport({ baseUrl: "/motoko" }));

export default function Home({ account }: HomeProps) {
  return (
    <Chat
      client={client}
      title="Motoko on Node"
      subtitle="OpenAI on your ChatGPT plan, with your chats in Postgres"
      account={
        <form method="post" action="/auth/signout" className="motoko-account">
          <span>{account.name ?? account.email ?? "Signed in"}</span>
          <button type="submit" className="motoko-chat__stop">
            Sign out
          </button>
        </form>
      }
      notice={
        <>
          Using your ChatGPT plan ·{" "}
          <a href="https://chatgpt.com/settings/usage" target="_blank" rel="noreferrer">
            Manage usage
          </a>
        </>
      }
    />
  );
}
