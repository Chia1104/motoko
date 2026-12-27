import { applyEvent, emptySessionView, streamItemSchema } from "@chia1104/motoko-wire";
import type { MotokoSessionView, Cursor } from "@chia1104/motoko-wire";

/** A client folding a session's stream, whatever the transport (SSE, WebSocket, Electron IPC). */
export class SessionClient {
  view: MotokoSessionView = emptySessionView();
  /** The last position folded; hand it back to resume, in this process or after a restart. */
  cursor: Cursor | undefined;

  /** Feed every message the transport delivers. */
  receive(message: unknown): void {
    const item = streamItemSchema.parse(message);
    this.view = applyEvent(this.view, item.event);
    this.cursor = item.cursor;
  }

  /** The calls an operator should decide now, the ones a running call made itself included. */
  pendingCalls() {
    return this.view.items
      .flatMap((item) => (item.kind === "tool" ? [item, ...(item.nestedApprovals ?? [])] : []))
      .filter((call) => this.view.pendingApprovals.includes(call.toolCallId));
  }
}
