import { createElement } from "react";
import { renderToString } from "react-dom/server";
import { describe, expect, it } from "vite-plus/test";

import { motokoClient, webSocketTransport } from "../src/index.ts";
import { useMotokoSession, useMotokoSessions } from "../src/react.ts";
import type { MotokoSessionHandle, MotokoSessionsHandle } from "../src/react.ts";

import { FakeSocket } from "./fake-socket.ts";

describe("useMotokoSession", () => {
  it("renders the session as the client holds it, and makes the session's calls", () => {
    const socket = new FakeSocket();
    socket.open();
    const client = motokoClient(webSocketTransport(socket));
    client.follow("7", () => undefined);
    socket.reply(socket.last("subscribe"));
    socket.event("7", "7.1.1", { type: "user", messageId: "1", text: "Hi" });

    let handle: MotokoSessionHandle | undefined;
    function Session({ sessionId }: { readonly sessionId: string }) {
      handle = useMotokoSession(client, sessionId);
      return createElement("p", null, `${handle.status}: ${handle.view.items.length} item, ${handle.view.status}`);
    }
    expect(renderToString(createElement(Session, { sessionId: "7" }))).toBe("<p>live: 1 item, idle</p>");

    void handle!.submit("Go", { requestId: "r-1" });
    void handle!.withdraw("5");
    void handle!.decide([{ toolCallId: "t-1", approved: false, comment: "No" }]);
    void handle!.abort();
    void handle!.compact();
    void handle!.continue({ requestId: "r-2" });
    expect(socket.sent.slice(-6).map((call) => [call.method, call.params])).toEqual([
      ["submit", { sessionId: "7", text: "Go", requestId: "r-1" }],
      ["withdraw", { sessionId: "7", submissionId: "5" }],
      ["approve", { sessionId: "7", decisions: [{ toolCallId: "t-1", approved: false, comment: "No" }] }],
      ["abort", { sessionId: "7" }],
      ["compact", { sessionId: "7" }],
      ["continue", { sessionId: "7", requestId: "r-2" }],
    ]);
  });
});

describe("useMotokoSessions", () => {
  it("renders the session list as the client holds it, and makes the list's calls", async () => {
    const socket = new FakeSocket();
    socket.open();
    const client = motokoClient(webSocketTransport(socket));
    client.watchSessions(() => undefined);
    socket.reply(socket.last("listSessions"), [{ id: "7", createdAt: 1, updatedAt: 1, status: "idle" }]);
    await new Promise((resolve) => setTimeout(resolve, 0));

    let handle: MotokoSessionsHandle | undefined;
    function Sessions() {
      handle = useMotokoSessions(client);
      return createElement("p", null, handle.sessions?.map(({ id }) => id).join(", "));
    }
    expect(renderToString(createElement(Sessions))).toBe("<p>7</p>");

    void handle!.create({ requestId: "c-1" });
    void handle!.start("Hi", { requestId: "r-1" });
    void handle!.rename("7", "Trip");
    void handle!.remove("7");
    void handle!.refresh();
    expect(socket.sent.slice(-5).map((call) => [call.method, call.params])).toEqual([
      ["createSession", { requestId: "c-1" }],
      ["createSession", { requestId: "r-1" }],
      ["renameSession", { sessionId: "7", title: "Trip" }],
      ["deleteSession", { sessionId: "7" }],
      ["listSessions", {}],
    ]);
  });
});
