// With React: a session's view and its calls, the same over either transport. The app makes its client once.
import { useState } from "react";

import type { MotokoClient } from "@chia1104/motoko-client";
import { useMotokoSession } from "@chia1104/motoko-client/react";

export function Session({ client, sessionId }: { readonly client: MotokoClient; readonly sessionId: string }) {
  const { view, status, submit, decide } = useMotokoSession(client, sessionId);
  const [draft, setDraft] = useState("");

  return (
    <section>
      {status === "connecting" && <p>Connecting…</p>}
      {status === "ended" && <p>This session is gone.</p>}
      {view.items.map((item) => {
        if (item.kind === "user" || item.kind === "assistant") return <p key={item.messageId}>{item.text}</p>;
        if (item.kind !== "tool") return null;
        // A call may itself make calls that wait for a decision, as a code mode script does.
        const calls = [item, ...(item.nestedApprovals ?? [])];
        return calls
          .filter((call) => view.pendingApprovals.includes(call.toolCallId))
          .map(({ toolCallId, toolName }) => (
            <p key={toolCallId}>
              {toolName}
              <button onClick={() => void decide([{ toolCallId, approved: true }])}>Allow</button>
              <button onClick={() => void decide([{ toolCallId, approved: false }])}>Deny</button>
            </p>
          ));
      })}
      <form
        onSubmit={(event) => {
          event.preventDefault();
          void submit(draft);
          setDraft("");
        }}
      >
        <input value={draft} onChange={(event) => setDraft(event.target.value)} />
      </form>
    </section>
  );
}
