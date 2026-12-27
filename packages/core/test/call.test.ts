import { describe, expect, it } from "vite-plus/test";

import {
  ApprovalNotPendingError,
  BudgetExceededError,
  callErrorOf,
  InstanceClosedError,
  InvalidCursorError,
  InvalidRequestError,
  LeaseHeldError,
  ReplyNotPendingError,
  runCall,
  SessionBusyError,
  SessionNotFoundError,
  SessionOwnedError,
} from "../src/index.ts";
import type { MotokoInstance, RunCallOptions, SessionOptions } from "../src/index.ts";

describe("runCall", () => {
  it("runs createSession with sessionOptions, asking again on a retry and leaving nothing if it throws", async () => {
    const received: (SessionOptions | undefined)[] = [];
    const created = { id: "1", createdAt: 1, updatedAt: 1, metadata: { plan: "pro" } };
    const instance = {
      async createSession(options?: SessionOptions) {
        received.push(options);
        return created;
      },
    } as unknown as MotokoInstance;

    let maxTurns = 3;
    const options: RunCallOptions = {
      sessionOptions: async () => ({ tools: ["remove"], maxTurns, metadata: { plan: "pro" } }),
    };
    expect(await runCall(instance, { method: "createSession", params: { requestId: "new-chat" } }, options)).toEqual(
      created,
    );
    maxTurns = 7;
    expect(await runCall(instance, { method: "createSession", params: { requestId: "new-chat" } }, options)).toEqual(
      created,
    );
    expect(received).toEqual([
      { tools: ["remove"], maxTurns: 3, metadata: { plan: "pro" }, requestId: "new-chat" },
      { tools: ["remove"], maxTurns: 7, metadata: { plan: "pro" }, requestId: "new-chat" },
    ]);

    const failing: RunCallOptions = { sessionOptions: () => Promise.reject(new Error("plans are down")) };
    await expect(runCall(instance, { method: "createSession", params: {} }, failing)).rejects.toThrow("plans are down");
    expect(received).toHaveLength(2);
  });
});

describe("callErrorOf", () => {
  it("maps each of the runtime's errors to its code, with its message", () => {
    const scope = { kind: "notes", name: "alice" };
    const cases = [
      [new InvalidRequestError("bad"), "invalid_request"],
      [new SessionNotFoundError("s"), "session_not_found"],
      [new SessionBusyError("s"), "session_busy"],
      [new SessionOwnedError("s"), "session_owned"],
      [new ApprovalNotPendingError("t"), "approval_not_pending"],
      [new ReplyNotPendingError("t"), "reply_not_pending"],
      [new BudgetExceededError("s", "10 tokens"), "budget_exceeded"],
      [new InvalidCursorError("c"), "invalid_cursor"],
      [new InstanceClosedError(scope, "lease_lost"), "instance_closed"],
    ] as const;
    for (const [error, code] of cases) expect(callErrorOf(error)).toEqual({ code, message: error.message });
  });

  it("names no holder of a lease, whatever the store's error says", () => {
    const held = new LeaseHeldError({ kind: "notes", name: "alice" });
    held.message = 'Scope "notes"/"alice" is leased by "http://10.0.3.7:8080"';
    expect(callErrorOf(held)).toEqual({ code: "lease_held", message: "Another writer holds this instance" });
  });

  it("leaves any other error to the transport", () => {
    expect(callErrorOf(new Error("disk on fire"))).toBeUndefined();
    expect(callErrorOf(new TypeError("Tool call t is decided twice"))).toBeUndefined();
    expect(callErrorOf("a string")).toBeUndefined();
  });
});
