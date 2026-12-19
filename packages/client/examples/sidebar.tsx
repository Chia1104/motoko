// With React: the instance's sessions, and a new chat started with its first message.
import type { MotokoClient } from "@chia1104/motoko-client";
import { useMotokoSessions } from "@chia1104/motoko-client/react";

export function Sidebar({ client, open }: { readonly client: MotokoClient; readonly open: (id: string) => void }) {
  const { sessions, start } = useMotokoSessions(client);
  return (
    <>
      <ul>
        {sessions?.map(({ id, createdAt, title }) => (
          <li key={id}>{title ?? new Date(createdAt).toLocaleString()}</li>
        ))}
      </ul>
      <button onClick={() => void start("Hello").then(({ session }) => open(session.id))}>Say hello</button>
    </>
  );
}
