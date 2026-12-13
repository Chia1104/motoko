import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { describe, expect, it, vi } from "vite-plus/test";

import { InvalidRequestError, REPLY_DEADLINE_PASSED } from "@chia1104/motoko-core";
import type { DeliverReply, OutgoingReply } from "@chia1104/motoko-core";

import { memorySessionStore } from "../src/index.ts";
import type { DurableReport, LoggedEntry, SessionStore } from "../src/index.ts";

import { long, noted, read, runEnds, ALICE, pollUntil, withAsked } from "./helpers.ts";

describe("the durable runtime's asks", () => {
  it("delivers an ask's answer after a compaction kept nothing of the run that answered it", async () => {
    const deliveries: OutgoingReply[] = [];
    let reachable = false;
    const deliverReply: DeliverReply = async (reply) => {
      deliveries.push(reply);
      if (!reachable) throw new Error("Alice's home cannot be reached");
    };
    const replies = [fauxAssistantMessage("Because."), noted, noted, fauxAssistantMessage("SUMMARY: two notes.")];
    await withAsked({ deliverReply, replies }, async ({ session, pending }) => {
      await session.submit({ text: "Why?", requestId: "r-1", replyTo: ALICE });
      await session.submit({ text: long("FIRST-NOTE"), requestId: "m2" });
      await session.submit({ text: long("SECOND-NOTE"), requestId: "m3" });
      await read(session, runEnds(3)).done;
      await session.compact();
      await read(session, (events) => events.at(-1)?.type === "compaction:end").done;
      reachable = true;
      await pollUntil(async () => (await pending()) === undefined);
      expect(deliveries.at(-1)).toEqual({ to: ALICE, text: "Because.", isError: false });
    });
  });

  it("keeps a failed delivery's answer, so the next run reads no further back than its model request needs", async () => {
    const store = memorySessionStore();
    const reads: LoggedEntry[][] = [];
    let counting = false;
    const counted: SessionStore = {
      ...store,
      entries: async (scope, id, after) => {
        const entries = await store.entries(scope, id, after);
        if (counting) reads.push(entries);
        return entries;
      },
    };
    const deliverReply: DeliverReply = async () => {
      throw new Error("Alice's home cannot be reached");
    };
    const replies = [
      fauxAssistantMessage("Because."),
      fauxAssistantMessage(fauxToolCall("remove", { key: "a" }, { id: "remove-1" }), { stopReason: "toolUse" }),
    ];
    await withAsked({ deliverReply, replies, store: counted }, async ({ session, pending }) => {
      const scope = { kind: "answers", name: "bob" };
      await session.submit({ text: "Why?", requestId: "r-1", replyTo: ALICE });
      await pollUntil(async () => (await pending())?.[0]?.failed !== undefined);
      expect((await pending())?.[0]?.answer).toEqual({ text: "Because.", isError: false });
      const start = (await store.read(scope, session.id))!.doc.head + 1;
      counting = true;
      await session.submit({ text: "Remove a", requestId: "m2" });
      await pollUntil(async () =>
        (await store.entries(scope, session.id, 0)).some(({ entry }) => entry.type === "ask"),
      );
      counting = false;
      const reachingBack = reads.filter((read) => read.length > 0 && read[0]!.seq < start);
      expect(reachingBack).toHaveLength(1);
    });
  });

  it("starts a run at once while an ask's answer waits to be delivered again", async () => {
    let deliveries = 0;
    const deliverReply: DeliverReply = async () => {
      deliveries += 1;
      throw new Error("Alice's home cannot be reached");
    };
    const replies = [fauxAssistantMessage("Because."), fauxAssistantMessage("Hello.")];
    await withAsked({ deliverReply, replies }, async ({ session, pending }) => {
      await session.submit({ text: "Why?", requestId: "r-1", replyTo: ALICE });
      await pollUntil(async () => (await pending())?.[0]?.failed !== undefined);
      const reading = read(session, runEnds(2));
      await session.submit({ text: "Hi", requestId: "m2" });
      await reading.done;
      expect(reading.events.at(-1)).toEqual({ type: "run:end", reason: "done" });
      expect(deliveries).toBe(1);
    });
  });

  it("delivers an ask's answer again after a failed delivery, a second later, and reports the failure", async () => {
    const deliveries: { reply: OutgoingReply; at: number }[] = [];
    let failures = 1;
    const deliverReply: DeliverReply = async (reply) => {
      deliveries.push({ reply, at: Date.now() });
      if (failures-- > 0) throw new Error("Alice's home cannot be reached");
    };
    await withAsked({ deliverReply }, async ({ session, reports, pending }) => {
      await session.submit({ text: "Why?", requestId: "r-1", replyTo: ALICE });
      await pollUntil(() => deliveries.length === 2);
      expect(deliveries[1]!.at - deliveries[0]!.at).toBeGreaterThanOrEqual(1_000);
      expect(deliveries.map(({ reply }) => reply)).toEqual([
        { to: ALICE, text: "Because.", isError: false },
        { to: ALICE, text: "Because.", isError: false },
      ]);
      const { token: _token, ...to } = ALICE;
      expect(reports).toEqual([
        {
          scope: { kind: "answers", name: "bob" },
          sessionId: session.id,
          kind: "reply_failed",
          requestId: "r-1",
          to,
          attempt: 1,
          gaveUp: false,
          error: new Error("Alice's home cannot be reached"),
        },
      ]);
      await pollUntil(async () => (await pending()) === undefined);
    });
  });

  it("tries a failed delivery again as its replyRetry says, and gives up when its giveUpMs has passed", async () => {
    const deliveries: number[] = [];
    const deliverReply: DeliverReply = async () => {
      deliveries.push(Date.now());
      throw new Error("Alice's home cannot be reached");
    };
    await withAsked(
      { deliverReply, replyRetry: { firstMs: 20, maxMs: 20, giveUpMs: 100 } },
      async ({ session, reports, pending }) => {
        await session.submit({ text: "Why?", requestId: "r-1", replyTo: ALICE });
        await pollUntil(() => reports.some((report) => report.kind === "reply_failed" && report.gaveUp));
        expect(deliveries.length).toBeGreaterThan(2);
        expect(deliveries[1]! - deliveries[0]!).toBeGreaterThanOrEqual(20);
        expect(deliveries[1]! - deliveries[0]!).toBeLessThan(1_000);
        expect(await pending()).toBeUndefined();
      },
    );
  });

  it("gives up once its next try would come later than giveUpMs after its first", async () => {
    let deliveries = 0;
    const deliverReply: DeliverReply = async () => {
      deliveries += 1;
      throw new Error("Alice's home cannot be reached");
    };
    await withAsked(
      { deliverReply, replyRetry: { firstMs: 60_000, giveUpMs: 500 } },
      async ({ session, reports, pending }) => {
        await session.submit({ text: "Why?", requestId: "r-1", replyTo: ALICE });
        await pollUntil(() => reports.some((report) => report.kind === "reply_failed" && report.gaveUp));
        expect(deliveries).toBe(1);
        expect(reports.filter((report) => report.kind === "reply_failed")).toMatchObject([
          { attempt: 1, gaveUp: true },
        ]);
        expect(await pending()).toBeUndefined();
      },
    );
  });

  it("gives up without trying when its next step comes later than giveUpMs after its first", async () => {
    let seen: readonly DurableReport[] = [];
    const realNow = Date.now.bind(Date);
    // Once the first delivery failed, the clock is 10 s on: the step that tries again comes late, as after a restart.
    const late = () => seen.some((report) => report.kind === "reply_failed");
    const clock = vi.spyOn(Date, "now").mockImplementation(() => realNow() + (late() ? 10_000 : 0));
    let deliveries = 0;
    const deliverReply: DeliverReply = async () => {
      deliveries += 1;
      throw new Error("Alice's home cannot be reached");
    };
    try {
      await withAsked(
        { deliverReply, replyRetry: { firstMs: 100, giveUpMs: 500 } },
        async ({ session, reports, pending }) => {
          seen = reports;
          await session.submit({ text: "Why?", requestId: "r-1", replyTo: ALICE });
          await pollUntil(() => reports.some((report) => report.kind === "reply_failed" && report.gaveUp));
          expect(deliveries).toBe(1);
          expect(reports.filter((report) => report.kind === "reply_failed")).toMatchObject([
            { attempt: 1, gaveUp: false },
            { attempt: 1, gaveUp: true, error: expect.objectContaining({ message: REPLY_DEADLINE_PASSED }) },
          ]);
          expect(await pending()).toBeUndefined();
        },
      );
    } finally {
      clock.mockRestore();
    }
  });

  it("gives up delivering an ask's answer a day after its first try, with a last report", async () => {
    let skew = 0;
    const realNow = Date.now.bind(Date);
    const clock = vi.spyOn(Date, "now").mockImplementation(() => realNow() + skew);
    let calls = 0;
    const deliverReply: DeliverReply = async () => {
      if (++calls === 2) skew = 24 * 60 * 60_000;
      throw new Error("Alice's home cannot be reached");
    };
    try {
      await withAsked({ deliverReply }, async ({ session, reports, pending }) => {
        await session.submit({ text: "Why?", requestId: "r-1", replyTo: ALICE });
        await pollUntil(() => reports.length === 2);
        expect(reports.map((report) => report.kind === "reply_failed" && [report.attempt, report.gaveUp])).toEqual([
          [1, false],
          [2, true],
        ]);
        expect(await pending()).toBeUndefined();
      });
    } finally {
      clock.mockRestore();
    }
  });

  it("delivers an ask's answer again when it is due while the next run waits for an approval", async () => {
    const deliveries: number[] = [];
    const deliverReply: DeliverReply = async () => {
      deliveries.push(Date.now());
      if (deliveries.length === 1) throw new Error("Alice's home cannot be reached");
    };
    const replies = [
      fauxAssistantMessage("Because."),
      fauxAssistantMessage(fauxToolCall("remove", { key: "a" }, { id: "remove-1" }), { stopReason: "toolUse" }),
    ];
    await withAsked({ deliverReply, replies }, async ({ session, pending }) => {
      await session.submit({ text: "Why?", requestId: "r-1", replyTo: ALICE });
      await session.submit({ text: "Remove a", requestId: "m2" });
      await read(session, (events) => events.some((event) => event.type === "approval:request")).done;
      await pollUntil(async () => (await pending()) === undefined);
      expect(deliveries).toHaveLength(2);
    });
  });

  it("delivers an error to an ask that waits behind a failed run once an abort drops it", async () => {
    const deliveries: OutgoingReply[] = [];
    const deliverReply: DeliverReply = async (reply) => {
      deliveries.push(reply);
    };
    const { promise: failing, resolve: fail } = Promise.withResolvers<void>();
    const refused = fauxAssistantMessage("", { stopReason: "error", errorMessage: "The request was refused" });
    await withAsked({ deliverReply, replies: [async () => (await failing, refused)] }, async ({ session, pending }) => {
      await session.submit({ text: "Hi", requestId: "m1" });
      await session.submit({ text: "Why?", requestId: "r-1", replyTo: ALICE });
      fail();
      await read(session, runEnds(1)).done;
      expect(deliveries).toEqual([]);
      await session.abort();
      await pollUntil(async () => (await pending()) === undefined);
      expect(deliveries).toEqual([{ to: ALICE, text: "The asked agent never answered.", isError: true }]);
    });
  });

  it("refuses an ask without deliverReply, as an invalid request", async () => {
    await withAsked({}, async ({ session }) => {
      await expect(session.submit({ text: "Why?", requestId: "r-1", replyTo: ALICE })).rejects.toThrow(
        new InvalidRequestError("This runtime cannot reply to an ask: it has no `deliverReply`"),
      );
    });
  });

  it("stops a delivery when its session is deleted, and sends nothing more", async () => {
    let calls = 0;
    const { promise: stop, resolve: stopped } = Promise.withResolvers<void>();
    const deliverReply: DeliverReply = (_reply, signal) => {
      calls += 1;
      return new Promise((_resolve, reject) => {
        signal.addEventListener("abort", () => (stopped(), reject(signal.reason)), { once: true });
      });
    };
    await withAsked({ deliverReply }, async ({ session }) => {
      await session.submit({ text: "Why?", requestId: "r-1", replyTo: ALICE });
      await pollUntil(() => calls === 1);
      await session.delete();
      await stop;
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(calls).toBe(1);
    });
  });
});
