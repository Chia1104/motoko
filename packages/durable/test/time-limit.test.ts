import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { FauxResponseStep } from "@earendil-works/pi-ai/providers/faux";
import { describe, expect, it, onTestFinished, vi } from "vite-plus/test";

import type { PortsResolver } from "@chia1104/motoko-core";

import { read, runEnds, withLimit, pollUntil } from "./helpers.ts";

describe("the durable runtime's time limit", () => {
  it("ends a run with time_limit once its requests and tool calls worked longer than its limit, stopping the call going on", async () => {
    const replies = [
      fauxAssistantMessage(fauxToolCall("slow", {}, { id: "s-1" }), { stopReason: "toolUse" }),
      fauxAssistantMessage(fauxToolCall("slow", {}, { id: "s-2" }), { stopReason: "toolUse" }),
      fauxAssistantMessage("Done."),
    ];
    // On a real clock a busy machine may take the 50 ms the first call leaves of the limit.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    onTestFinished(() => void vi.useRealTimers());
    await withLimit(200, replies, {}, async ({ session, requests }) => {
      await session.submit({ text: "Go slow", requestId: "m1" });
      const { events, done } = read(session, runEnds(1));
      await vi.advanceTimersByTimeAsync(200);
      await done;
      expect(events.flatMap((event) => (event.type === "tool:end" ? [[event.toolCallId, event.status]] : []))).toEqual([
        ["s-1", "ok"],
        ["s-2", "aborted"],
      ]);
      expect(events.at(-1)).toEqual({ type: "run:end", reason: "error", code: "time_limit", error: "200 ms" });
      expect(requests()).toBe(2);
    });
  });

  it("starts no call and sends no request once a run's time is spent by a call that ignored its stop", async () => {
    const stubborn = (id: string) => fauxToolCall("stubborn", {}, { id });
    const replies = [
      fauxAssistantMessage([stubborn("t-1"), stubborn("t-2")], { stopReason: "toolUse" }),
      fauxAssistantMessage(stubborn("t-3"), { stopReason: "toolUse" }),
    ];
    await withLimit(100, replies, {}, async ({ session, requests, ran }) => {
      await session.submit({ text: "Go", requestId: "m1" });
      await read(session, runEnds(1)).done;
      await session.submit({ text: "Go again", requestId: "m2" });
      const { events, done } = read(session, runEnds(2));
      await done;
      expect(events.flatMap((event) => (event.type === "tool:end" ? [[event.toolCallId, event.status]] : []))).toEqual([
        ["t-1", "ok"],
        ["t-2", "aborted"],
        ["t-3", "ok"],
      ]);
      expect(
        events.filter((event) => event.type === "run:end").map((event) => event.type === "run:end" && event.code),
      ).toEqual(["time_limit", "time_limit"]);
      expect(ran).toEqual(["t-1", "t-3"]);
      expect(requests()).toBe(2);
    });
  });

  it("does not count a run's wait for an approval toward its time limit", async () => {
    const replies = [
      fauxAssistantMessage(fauxToolCall("remove", { key: "a" }, { id: "r-1" }), { stopReason: "toolUse" }),
      fauxAssistantMessage("Removed a."),
    ];
    await withLimit(100, replies, {}, async ({ session }) => {
      await session.submit({ text: "Remove a", requestId: "m1" });
      await read(session, (events) => events.some((event) => event.type === "approval:request")).done;
      await new Promise((resolve) => setTimeout(resolve, 200));
      await session.approve([{ toolCallId: "r-1", approved: true }]);
      const { events, done } = read(session, runEnds(1));
      await done;
      expect(events.at(-1)).toEqual({ type: "run:end", reason: "done" });
    });
  });

  it("asks for no approval once a run's time is spent, and ends the call that would wait for it", async () => {
    const replies = [
      fauxAssistantMessage(
        [fauxToolCall("stubborn", {}, { id: "t-1" }), fauxToolCall("remove", { key: "a" }, { id: "r-1" })],
        { stopReason: "toolUse" },
      ),
    ];
    await withLimit(100, replies, {}, async ({ session, requests }) => {
      await session.submit({ text: "Go", requestId: "m1" });
      const { events, done } = read(session, runEnds(1));
      await done;
      expect(events.some((event) => event.type === "approval:request")).toBe(false);
      expect(events.flatMap((event) => (event.type === "tool:end" ? [[event.toolCallId, event.status]] : []))).toEqual([
        ["t-1", "ok"],
        ["r-1", "aborted"],
      ]);
      expect(events.at(-1)).toEqual({ type: "run:end", reason: "error", code: "time_limit", error: "100 ms" });
      expect(requests()).toBe(1);
    });
  });

  it("takes no steer into a run whose time is spent, and leaves it waiting for the next run", async () => {
    const replies = [fauxAssistantMessage(fauxToolCall("stubborn", {}, { id: "t-1" }), { stopReason: "toolUse" })];
    await withLimit(100, replies, {}, async ({ session, requests, ran }) => {
      await session.submit({ text: "Go", requestId: "m1" });
      await pollUntil(() => ran.length === 1);
      const { submissionId } = await session.submit({ text: "Hurry", requestId: "m2", whenBusy: "steer" });
      const { events, done } = read(session, runEnds(1));
      await done;
      expect(events.flatMap((event) => (event.type === "user" ? [event.text] : []))).toEqual(["Go"]);
      expect(events.at(-1)).toEqual({ type: "run:end", reason: "error", code: "time_limit", error: "100 ms" });
      expect(requests()).toBe(1);
      expect(await session.withdraw(submissionId)).toEqual({ outcome: "withdrawn" });
    });
  });

  it("ends the calls of a reply that came back whole after its run's time ran out, so the model reads none unanswered", async () => {
    const late = async () => {
      await new Promise((resolve) => setTimeout(resolve, 150));
      return fauxAssistantMessage(fauxToolCall("slow", {}, { id: "s-1" }), { stopReason: "toolUse" });
    };
    let roles: string[] = [];
    const next: FauxResponseStep = (context) => {
      roles = context.messages.map((message) => message.role);
      return fauxAssistantMessage("Hello.");
    };
    await withLimit(100, [late, next], { ignoresAbort: true }, async ({ session }) => {
      await session.submit({ text: "Go", requestId: "m1" });
      const { events, done } = read(session, runEnds(1));
      await done;
      expect(events.flatMap((event) => (event.type === "tool:end" ? [[event.toolCallId, event.status]] : []))).toEqual([
        ["s-1", "aborted"],
      ]);
      expect(events.at(-1)).toEqual({ type: "run:end", reason: "error", code: "time_limit", error: "100 ms" });
      await session.submit({ text: "Hi", requestId: "m2" });
      await read(session, runEnds(2)).done;
      expect(roles).toEqual(["system", "user", "assistant", "toolResult", "user"]);
    });
  });

  it("ends a call whose ports the time limit or an abort stopped as aborted, and reports no failure of its ports", async () => {
    let resolving = 0;
    const portsFor: PortsResolver<object> = ({ signal }) =>
      new Promise((_resolve, reject) => {
        resolving += 1;
        signal.addEventListener("abort", () => reject(new Error("stopped")), { once: true });
      });
    const replies = [
      fauxAssistantMessage(fauxToolCall("slow", {}, { id: "s-1" }), { stopReason: "toolUse" }),
      fauxAssistantMessage(fauxToolCall("slow", {}, { id: "s-2" }), { stopReason: "toolUse" }),
    ];
    await withLimit(100, replies, { portsFor }, async ({ session, reports }) => {
      await session.submit({ text: "Go", requestId: "m1" });
      await read(session, runEnds(1)).done;
      await session.submit({ text: "Go again", requestId: "m2" });
      await pollUntil(() => resolving === 2);
      await session.abort();
      const { events, done } = read(session, runEnds(2));
      await done;
      expect(events.flatMap((event) => (event.type === "tool:end" ? [[event.toolCallId, event.status]] : []))).toEqual([
        ["s-1", "aborted"],
        ["s-2", "aborted"],
      ]);
      expect(
        events.filter((event) => event.type === "run:end").map((event) => event.type === "run:end" && event.code),
      ).toEqual(["time_limit", "aborted"]);
      expect(reports).toEqual([]);
    });
  });
});
