import { useCallback, useEffect, useRef, useState } from "react";
import type { KeyboardEvent, ReactNode, SubmitEvent } from "react";

import { MotokoError } from "@chia1104/motoko-client";
import type { MotokoClient, MotokoSessionState, SessionInfo } from "@chia1104/motoko-client";
import { useMotokoSession } from "@chia1104/motoko-client/react";

type Item = MotokoSessionState["view"]["items"][number];

export interface ChatProps {
  /** The page's one client, over whichever transport its host speaks. */
  readonly client: MotokoClient;
  readonly title: string;
  /** Where the replies come from, under the title. */
  readonly subtitle?: string;
  /** The header's right side: who is signed in, and how to leave. */
  readonly account?: ReactNode;
  /** A line under the composer, such as whose plan the replies run on. */
  readonly notice?: ReactNode;
}

function describe(error: unknown): string {
  if (error instanceof MotokoError) return `${error.message} (${error.code})`;
  return error instanceof Error ? error.message : String(error);
}

/** The session in the URL's fragment, so a reload keeps the open chat. */
function sessionInHash(): string | undefined {
  if (typeof location === "undefined") return undefined;
  const id = decodeURIComponent(location.hash.slice(1));
  return id === "" ? undefined : id;
}

const timeFormat = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });

/**
 * A chat over Motoko sessions: the user's sessions on the side, the open one's messages and a composer. It takes the
 * client and never asks which transport it has, so the Cloudflare and the Node app render the same component.
 */
export function Chat({ client, title, subtitle, account, notice }: ChatProps) {
  const [sessions, setSessions] = useState<readonly SessionInfo[]>();
  const [active, setActive] = useState<string | undefined>(sessionInHash);
  const [error, setError] = useState<string>();

  const refresh = useCallback(async () => {
    try {
      setSessions(await client.listSessions());
    } catch (cause) {
      setError(describe(cause));
    }
  }, [client]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const select = useCallback((id: string | undefined) => {
    setActive(id);
    const url = `${location.pathname}${location.search}${id === undefined ? "" : `#${encodeURIComponent(id)}`}`;
    history.replaceState(history.state, "", url);
  }, []);

  /** A new session, opened. */
  const start = useCallback(async () => {
    const { id } = await client.createSession();
    select(id);
    await refresh();
    return id;
  }, [client, refresh, select]);

  const remove = async (id: string) => {
    try {
      await client.deleteSession(id);
      if (id === active) select(undefined);
      await refresh();
    } catch (cause) {
      setError(describe(cause));
    }
  };

  /** The first message of a chat that does not exist yet: it makes one, then sends the message there. */
  const startWith = async (text: string) => {
    const id = await start();
    await client.submit(id, { text, requestId: crypto.randomUUID() });
  };

  return (
    <div className="motoko-chat">
      <header className="motoko-chat__header">
        <div>
          <h1>{title}</h1>
          {subtitle !== undefined && <p>{subtitle}</p>}
        </div>
        {account}
      </header>
      <aside className="motoko-chat__sessions">
        <button
          type="button"
          className="motoko-chat__new"
          onClick={() => void start().catch((cause: unknown) => setError(describe(cause)))}
        >
          New chat
        </button>
        {sessions === undefined && <p className="motoko-chat__muted">Loading…</p>}
        {sessions?.length === 0 && <p className="motoko-chat__muted">No chats yet.</p>}
        <ul>
          {sessions?.toReversed().map((session) => (
            <li key={session.id} aria-current={session.id === active ? "true" : undefined}>
              <button type="button" onClick={() => select(session.id)}>
                {timeFormat.format(session.createdAt)}
              </button>
              <button
                type="button"
                className="motoko-chat__delete"
                aria-label="Delete this chat"
                onClick={() => void remove(session.id)}
              >
                ×
              </button>
            </li>
          ))}
        </ul>
      </aside>
      <main className="motoko-chat__main">
        {error !== undefined && (
          <p className="motoko-chat__error" role="alert">
            {error}
            <button type="button" onClick={() => setError(undefined)}>
              Dismiss
            </button>
          </p>
        )}
        {active === undefined ? (
          <>
            <div className="motoko-chat__messages motoko-chat__empty">
              <p>Ask anything to start a chat.</p>
            </div>
            <Composer busy={false} onSend={startWith} onError={setError} notice={notice} />
          </>
        ) : (
          <SessionPane key={active} client={client} sessionId={active} notice={notice} onError={setError} />
        )}
      </main>
    </div>
  );
}

interface SessionPaneProps {
  readonly client: MotokoClient;
  readonly sessionId: string;
  readonly notice: ReactNode;
  readonly onError: (message: string) => void;
}

function SessionPane({ client, sessionId, notice, onError }: SessionPaneProps) {
  const session = useMotokoSession(client, sessionId);
  const { view, status } = session;
  const end = useRef<HTMLDivElement>(null);
  const busy = view.status !== "idle" || view.wrappingUp === true;
  const last = view.items.at(-1);

  useEffect(() => {
    end.current?.scrollIntoView({ block: "end" });
  }, [view.items]);

  if (status === "ended") {
    return (
      <div className="motoko-chat__messages motoko-chat__empty">
        <p>This chat is gone{session.error === undefined ? "." : `: ${session.error.message}`}</p>
      </div>
    );
  }

  return (
    <>
      <div className="motoko-chat__messages" aria-live="polite">
        {status === "connecting" && view.items.length === 0 && <p className="motoko-chat__muted">Connecting…</p>}
        {view.items.map((item, index) => (
          <Message
            key={keyOf(item, index)}
            item={item}
            onRetry={
              item === last && item.kind === "notice" && !busy
                ? () => void session.continue().catch((cause: unknown) => onError(describe(cause)))
                : undefined
            }
          />
        ))}
        {view.retrying !== undefined && (
          <p className="motoko-chat__muted">
            The model request failed ({view.retrying.error}); trying again at{" "}
            {new Date(view.retrying.at).toLocaleTimeString()}.
          </p>
        )}
        {view.queued?.map((input) => (
          <div key={input.submissionId} className="motoko-chat__message motoko-chat__message--queued">
            <p>{input.text}</p>
            <button
              type="button"
              onClick={() =>
                void session.withdraw(input.submissionId).catch((cause: unknown) => onError(describe(cause)))
              }
            >
              Withdraw
            </button>
          </div>
        ))}
        <div ref={end} />
      </div>
      <Composer
        busy={busy}
        onSend={async (text) => {
          await session.submit(text);
        }}
        onStop={() => void session.abort().catch((cause: unknown) => onError(describe(cause)))}
        onError={onError}
        notice={notice}
      />
    </>
  );
}

function keyOf(item: Item, index: number): string {
  switch (item.kind) {
    case "tool":
      return `tool:${item.toolCallId}`;
    case "notice":
      return `notice:${index}`;
    default:
      return `${item.kind}:${item.messageId}`;
  }
}

function Message({ item, onRetry }: { readonly item: Item; readonly onRetry: (() => void) | undefined }) {
  switch (item.kind) {
    case "user":
    case "assistant":
      return (
        <div className={`motoko-chat__message motoko-chat__message--${item.kind}`}>
          {item.text === "" && item.streaming ? (
            <p className="motoko-chat__muted">Thinking…</p>
          ) : (
            <p>
              {item.text}
              {item.streaming && <span className="motoko-chat__caret" />}
            </p>
          )}
          {item.error !== undefined && <p className="motoko-chat__error">{item.error}</p>}
        </div>
      );
    case "tool":
      return (
        <p className="motoko-chat__muted">
          {item.label}: {item.status}
        </p>
      );
    case "compaction":
      return <p className="motoko-chat__muted">Earlier messages were summarized.</p>;
    case "notice":
      return (
        <div className="motoko-chat__notice">
          <p>
            The reply stopped ({item.reason}
            {item.code === undefined ? "" : `, ${item.code}`}){item.error === undefined ? "." : `: ${item.error}`}
          </p>
          {onRetry !== undefined && item.reason !== "aborted" && (
            <button type="button" onClick={onRetry}>
              Try again
            </button>
          )}
        </div>
      );
  }
}

interface ComposerProps {
  readonly busy: boolean;
  readonly notice: ReactNode;
  readonly onSend: (text: string) => Promise<void>;
  readonly onStop?: () => void;
  readonly onError: (message: string) => void;
}

function Composer({ busy, notice, onSend, onStop, onError }: ComposerProps) {
  const [draft, setDraft] = useState("");
  const [sending, setSending] = useState(false);

  const send = async () => {
    const text = draft.trim();
    if (text === "" || sending) return;
    setSending(true);
    try {
      await onSend(text);
      setDraft("");
    } catch (cause) {
      onError(describe(cause));
    } finally {
      setSending(false);
    }
  };

  const onSubmit = (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    void send();
  };

  // Enter sends, Shift+Enter starts a new line, and an IME's Enter only confirms its text.
  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      void send();
    }
  };

  return (
    <form className="motoko-chat__composer" onSubmit={onSubmit}>
      <textarea
        value={draft}
        rows={2}
        placeholder={busy ? "Send another message: it waits for this reply" : "Message Motoko"}
        onChange={(event) => setDraft(event.target.value)}
        onKeyDown={onKeyDown}
      />
      <div className="motoko-chat__actions">
        {busy && onStop !== undefined && (
          <button type="button" className="motoko-chat__stop" onClick={onStop}>
            Stop
          </button>
        )}
        <button type="submit" disabled={sending || draft.trim() === ""}>
          Send
        </button>
      </div>
      {notice !== undefined && <div className="motoko-chat__notice-line">{notice}</div>}
    </form>
  );
}
