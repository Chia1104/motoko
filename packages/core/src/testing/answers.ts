import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";

import { assertEqual, callId, callTool, eventOf, isRunEnd, readUntil, runEnds, runEndsOf, typesOf } from "./harness.ts";
import type { RuntimeCase } from "./harness.ts";

const answerCall = (args: Parameters<typeof callTool>[1], id: string) => callTool("answer", args, id);

/** The answer of an agent with an `output`. */
export const answersCases: Record<string, RuntimeCase> = {
  async "answers with the arguments of its answer call, which ends the run at that round with no approval"({
    runtime,
    extractor,
    script,
    ran,
    lastMessages,
  }) {
    const instance = runtime.get(extractor, crypto.randomUUID());
    script([answerCall({ vendor: "Acme", amount: 12, note: null }, "a-1")]);
    const { id } = await instance.createSession();
    const session = instance.session(id);
    const { submissionId } = await session.submit({ text: "Extract it", requestId: "m1" });
    const items = await readUntil(session, isRunEnd);
    assertEqual(
      typesOf(items),
      ["run:start", "user", "assistant:end", "tool:start", "tool:end", "run:end"],
      "the run's events",
    );
    assertEqual(eventOf(items, "tool:start")?.toolName, "answer", "the call");
    assertEqual(eventOf(items, "tool:end")?.status, "ok", "the call's end");
    assertEqual(eventOf(items, "run:end")?.reason, "done", "the run's end");
    assertEqual(lastMessages.length, 1, "the model requests");
    assertEqual(ran, [], "what the tools ran");
    const data = { vendor: "Acme", amount: 12 };
    assertEqual(
      await session.wait(submissionId),
      { status: "answered", text: JSON.stringify(data), data },
      "the outcome",
    );
  },

  async "changes what the run of an input queued behind a run its answer call ends runs with, by the input's configure"({
    runtime,
    extractor,
    script,
    requested,
    reasoningModel,
  }) {
    const instance = runtime.get(extractor, crypto.randomUUID());
    script([
      callTool("read_invoice", {}, "r-1"),
      answerCall({ vendor: "Acme", amount: 12 }, "a-1"),
      answerCall({ vendor: "Acme", amount: 13 }, "a-2"),
    ]);
    const { id } = await instance.createSession();
    const session = instance.session(id);
    await session.submit({ text: "Extract it", requestId: "m1" });
    await readUntil(session, (event) => event.type === "approval:request");
    const configure = { model: reasoningModel, thinkingLevel: "high" } as const;
    await session.submit({ text: "Again", requestId: "m2", configure });
    await session.approve([{ toolCallId: await callId(session, "r-1"), approved: true }]);
    await readUntil(session, runEnds(2));
    assertEqual(
      requested.map(({ modelId }) => modelId),
      [requested[0]!.modelId, requested[0]!.modelId, reasoningModel.modelId],
      "the models of the requests",
    );
    assertEqual(requested.at(-1)?.reasoning, "high", "the thinking level of the queued input's run");
  },

  async "hands back a call of answer that the output refuses as an error, and answers with the model's next call"({
    runtime,
    extractor,
    script,
  }) {
    const instance = runtime.get(extractor, crypto.randomUUID());
    script([
      answerCall({ vendor: "Acme", amount: "twelve" }, "a-1"),
      answerCall({ vendor: "Acme", amount: 12 }, "a-2"),
    ]);
    const { id } = await instance.createSession();
    const session = instance.session(id);
    const { submissionId } = await session.submit({ text: "Extract it", requestId: "m1" });
    const items = await readUntil(session, isRunEnd);
    const ends = items.flatMap((item) => (item.event.type === "tool:end" ? [item.event.status] : []));
    assertEqual(ends, ["error", "ok"], "the calls' ends");
    const outcome = await session.wait(submissionId);
    assertEqual(outcome.status === "answered" ? outcome.data : undefined, { vendor: "Acme", amount: 12 }, "the data");
  },

  async "never ends a run with an answer call whose arguments give no answer, as a number written as text"({
    runtime,
    extractor,
    script,
  }) {
    const instance = runtime.get(extractor, crypto.randomUUID());
    script([answerCall({ vendor: "Acme", amount: "12" }, "a-1"), answerCall({ vendor: "Acme", amount: 12 }, "a-2")]);
    const session = instance.session((await instance.createSession()).id);
    const { submissionId } = await session.submit({ text: "Extract it", requestId: "m1" });
    const data = { vendor: "Acme", amount: 12 };
    assertEqual(
      await session.wait(submissionId),
      { status: "answered", text: JSON.stringify(data), data },
      "the outcome",
    );
  },

  async "takes a reply of JSON text that the output takes as its answer, and gives other text no data"({
    runtime,
    extractor,
    script,
  }) {
    const instance = runtime.get(extractor, crypto.randomUUID());
    script([fauxAssistantMessage('```json\n{ "vendor": "Acme", "amount": 3 }\n```'), fauxAssistantMessage("No idea.")]);
    const { id } = await instance.createSession();
    const session = instance.session(id);
    const first = await session.submit({ text: "Extract it", requestId: "m1" });
    await readUntil(session, isRunEnd);
    const second = await session.submit({ text: "And this one?", requestId: "m2" });
    await readUntil(session, runEnds(2));
    const data = { vendor: "Acme", amount: 3 };
    assertEqual(
      await session.wait(first.submissionId),
      { status: "answered", text: JSON.stringify(data), data },
      "a JSON reply",
    );
    assertEqual(await session.wait(second.submissionId), { status: "answered", text: "No idea." }, "a reply of text");
  },

  async "finds nothing to answer in a continue after an answer round, however many calls it made"({
    runtime,
    extractor,
    script,
    ran,
    lastMessages,
  }) {
    const instance = runtime.get(extractor, crypto.randomUUID());
    const calls = Array.from({ length: 65 }, (_, index) =>
      fauxToolCall("answer", { vendor: "Acme", amount: 12 }, { id: `a-${index}` }),
    );
    script([
      fauxAssistantMessage(calls, { stopReason: "toolUse" }),
      // What a continue that asked the model again would get: a tool call, then another answer.
      callTool("read_invoice", {}, "r-1"),
      answerCall({ vendor: "Acme", amount: 13 }, "a-2"),
    ]);
    const { id } = await instance.createSession();
    const session = instance.session(id);
    await session.submit({ text: "Extract it", requestId: "m1" });
    await readUntil(session, isRunEnd);
    const { submissionId } = await session.continue({ requestId: "c1" });
    const items = await readUntil(session, runEnds(2));
    assertEqual(
      await session.wait(submissionId),
      { status: "unanswered", reason: "error", code: "nothing_to_answer" },
      "the continue",
    );
    assertEqual(runEndsOf(items)[1]?.code, "nothing_to_answer", "the continue's run:end");
    assertEqual(lastMessages.length, 1, "the model requests");
    assertEqual(ran, [], "what the tools ran");
  },

  async "offers answer in a session whose tools leave none of the agent's, and lists it among none"({
    runtime,
    extractor,
    script,
  }) {
    const instance = runtime.get(extractor, crypto.randomUUID());
    script([answerCall({ vendor: "Acme", amount: 1 }, "a-1")]);
    const { id } = await instance.createSession({ tools: [] });
    const session = instance.session(id);
    assertEqual((await session.settings()).tools, [], "the session's tools");
    const { submissionId } = await session.submit({ text: "Extract it", requestId: "m1" });
    await readUntil(session, isRunEnd);
    const outcome = await session.wait(submissionId);
    assertEqual(outcome.status === "answered" ? outcome.data : undefined, { vendor: "Acme", amount: 1 }, "the data");
  },

  async "takes an answer call after the run cost its maxRunCost"({ runtime, extractor, script, ran }) {
    const instance = runtime.get(extractor, crypto.randomUUID());
    script([callTool("read_invoice", {}, "r-1"), answerCall({ vendor: "Acme", amount: 12 }, "a-1")]);
    const session = instance.session((await instance.createSession({ maxRunCost: 1 })).id);
    const { submissionId } = await session.submit({ text: "Extract it", requestId: "m1" });
    const outcome = await session.wait(submissionId);
    assertEqual(outcome.status === "answered" ? outcome.data : undefined, { vendor: "Acme", amount: 12 }, "the data");
    assertEqual(ran, [], "what the tools ran");
  },

  async "takes an answer call after the run used its maxToolCalls"({ runtime, extractor, script }) {
    const instance = runtime.get(extractor, crypto.randomUUID());
    script([
      callTool("read_invoice", {}, "r-1"),
      callTool("read_invoice", {}, "r-2"),
      answerCall({ vendor: "Acme", amount: 12 }, "a-1"),
    ]);
    const session = instance.session((await instance.createSession({ maxToolCalls: 1 })).id);
    const { submissionId } = await session.submit({ text: "Extract it", requestId: "m1" });
    await readUntil(session, (event) => event.type === "approval:request");
    await session.approve([{ toolCallId: await callId(session, "r-1"), approved: true }]);
    const outcome = await session.wait(submissionId);
    assertEqual(outcome.status === "answered" ? outcome.data : undefined, { vendor: "Acme", amount: 12 }, "the data");
  },
};
