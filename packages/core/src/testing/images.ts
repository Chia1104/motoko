import type { Message } from "@earendil-works/pi-ai";
import { fauxAssistantMessage } from "@earendil-works/pi-ai/providers/faux";
import type { FauxResponseStep } from "@earendil-works/pi-ai/providers/faux";
import * as z from "zod";

import { IMAGE_REF_PATTERN } from "@chia1104/motoko-wire";
import type { StreamItem } from "@chia1104/motoko-wire";

import { SessionNotFoundError } from "../errors.ts";
import { IMAGE_UNAVAILABLE, IMAGE_UNREADABLE, imageKey, imageScopePrefix, ImageStoreError } from "../images.ts";
import { defineState } from "../state.ts";
import { defineTool } from "../tool.ts";

import {
  assertEqual,
  assertRejects,
  callTool,
  childrenOf,
  eventOf,
  fail,
  foldItems,
  isRunEnd,
  PIXEL,
  readUntil,
  runEnds,
  show,
  showsChild,
} from "./harness.ts";
import type { RuntimeCase } from "./harness.ts";

/** A step that answers `text` and keeps the messages the model read. */
const reading =
  (into: Message[][], text: string): FauxResponseStep =>
  (context) => {
    into.push(structuredClone(context.messages));
    return fauxAssistantMessage(text);
  };

/** A message's content as the model read it: each image's data, each text block's text. */
const partsOf = (message: Message | undefined) =>
  message === undefined || message.role === "assistant" || typeof message.content === "string"
    ? message?.content
    : message.content.map((part) => (part.type === "image" ? { image: part.data } : { text: part.text }));

const userIn = (messages: readonly Message[] | undefined) => messages?.find((message) => message.role === "user");
const resultIn = (messages: readonly Message[] | undefined) =>
  messages?.find((message) => message.role === "toolResult");

/** The reference of the first image that the first user event of `items` holds. */
function refIn(items: readonly StreamItem[]): string {
  const image = eventOf(items, "user")?.images?.[0];
  return image !== undefined && "ref" in image ? image.ref : fail(`the user event holds ${show(image)}`);
}

/** The session contract with an image store: what the runtime keeps there, and how it reads it back. */
export const imagesCases: Record<string, RuntimeCase> = {
  async "keeps a message's images in the image store: the model reads their bytes, the events hold references"({
    instance,
    script,
    images,
  }) {
    const read: Message[][] = [];
    script([reading(read, "A dot."), reading(read, "Still a dot.")]);
    const { id } = await instance.createSession();
    const session = instance.session(id);
    await session.submit({ text: "What is this?", images: [PIXEL], requestId: "m1" });
    await readUntil(session, isRunEnd);
    await session.submit({ text: "And now?", requestId: "m2" });
    const items = await readUntil(session, runEnds(2));
    const message = [{ image: PIXEL.data }, { text: "What is this?" }];
    assertEqual(partsOf(userIn(read[0])), message, "the message the first request read");
    assertEqual(partsOf(userIn(read[1])), message, "the message the next request read");
    const shown = eventOf(items, "user")?.images;
    const ref = refIn(items);
    if (!IMAGE_REF_PATTERN.test(ref)) fail(`${ref} is not an image reference`);
    assertEqual(shown, [{ mimeType: "image/png", ref }], "the user event's images");
    const view = foldItems(items);
    const item = view.items.find((one) => one.kind === "user");
    assertEqual(item?.kind === "user" ? item.images : undefined, shown, "the view's first message");
    assertEqual([...images.objects.keys()], [await imageKey(instance.scope, ref)], "what the image store holds");
  },

  async "keeps a tool result's images in the image store, and the model reads their bytes"({
    instance,
    script,
    images,
    ran,
  }) {
    const read: Message[][] = [];
    script([callTool("snapshot", {}, "s-1"), reading(read, "I see a dot.")]);
    const { id } = await instance.createSession();
    const session = instance.session(id);
    await session.submit({ text: "Look at the screen", requestId: "m1" });
    const items = await readUntil(session, isRunEnd);
    assertEqual(ran, ["snapshot"], "what the tools ran");
    assertEqual(
      partsOf(resultIn(read[0])),
      [{ text: "snapshot taken" }, { image: PIXEL.data }],
      "the result the model read",
    );
    const keys = [...images.objects.keys()];
    const prefix = await imageScopePrefix(instance.scope);
    if (keys.length !== 1 || !keys[0]!.startsWith(prefix)) fail(`the image store holds ${show(keys)}`);
    assertEqual(eventOf(items, "tool:end")?.status, "ok", "the call's end");
  },

  async "rejects a submit whose images the image store cannot keep, admitting nothing, and takes it again"({
    instance,
    script,
    images,
  }) {
    script([fauxAssistantMessage("A dot.")]);
    const { id } = await instance.createSession();
    const session = instance.session(id);
    const input = { text: "What is this?", images: [PIXEL], requestId: "m1" };
    images.failPuts = 99;
    await assertRejects(() => session.submit(input), ImageStoreError, "a submit the image store cannot keep");
    assertEqual((await instance.listSessions())[0]?.title, undefined, "the title of a session that admitted nothing");
    images.failPuts = 0;
    await session.submit(input);
    await readUntil(session, isRunEnd);
    assertEqual((await instance.listSessions())[0]?.title, "What is this?", "the title once it was admitted");
  },

  async "returns the first submission to a retried submit, even while the image store cannot keep its images"({
    instance,
    script,
    images,
  }) {
    script([fauxAssistantMessage("A dot.")]);
    const { id } = await instance.createSession();
    const session = instance.session(id);
    const input = { text: "What is this?", images: [PIXEL], requestId: "m1" };
    const first = await session.submit(input);
    await readUntil(session, isRunEnd);
    images.failPuts = 99;
    const retried = await session.submit(input);
    assertEqual(retried.submissionId, first.submissionId, "the retried submit's submission");
  },

  async "ends a tool call with an error result the model reads when the image store cannot keep its images"({
    instance,
    script,
    images,
    ran,
  }) {
    const read: Message[][] = [];
    script([callTool("snapshot", {}, "s-1"), reading(read, "Noted.")]);
    images.failPuts = 99;
    const { id } = await instance.createSession();
    const session = instance.session(id);
    await session.submit({ text: "Look at the screen", requestId: "m1" });
    const items = await readUntil(session, isRunEnd);
    assertEqual(ran, ["snapshot"], "what the tools ran");
    const result = resultIn(read[0]);
    if (result?.role !== "toolResult" || !result.isError) fail(`the model read ${show(result)}, not an error result`);
    const parts = partsOf(result);
    const said = Array.isArray(parts) && parts.length === 1 && "text" in parts[0]! ? parts[0].text : undefined;
    if (said?.includes("image store") !== true) fail(`the error result says ${show(parts)}`);
    assertEqual(eventOf(items, "tool:end")?.status, "error", "the call's end");
    assertEqual(images.objects.size, 0, "the images the store holds");
  },

  async "keeps nothing of what a call changed of the session's state when the image store cannot keep its images"({
    script,
    images,
    deployed,
    reopen,
  }) {
    const Shots = defineState({ name: "shots", schema: z.number(), initial: 0 });
    const seen: number[] = [];
    const shoot = defineTool({
      name: "shoot",
      description: "Take a shot, which the session counts",
      tier: "read",
      parameters: z.object({}),
      async execute(_args, { state }) {
        seen.push(await state.get(Shots));
        state.update(Shots, (shots) => shots + 1);
        return { text: "taken", images: [PIXEL] };
      },
    });
    const { instance } = await reopen([deployed({ add: [shoot] })]);
    const session = instance.session((await instance.createSession()).id);
    images.failPuts = 99;
    script([callTool("shoot", {}, "s-1"), fauxAssistantMessage("Noted.")]);
    await session.submit({ text: "Take one", requestId: "m1" });
    assertEqual(eventOf(await readUntil(session, isRunEnd), "tool:end")?.status, "error", "the call's end");
    images.failPuts = 0;
    script([callTool("shoot", {}, "s-2"), callTool("shoot", {}, "s-3"), fauxAssistantMessage("Two.")]);
    await session.wait((await session.submit({ text: "Take two", requestId: "m2" })).submissionId);
    assertEqual(seen, [0, 0, 1], "the shots each call read");
  },

  async "still shows the children of a delegate's call whose finish gave images the image store cannot keep"({
    instance,
    script,
    images,
    council,
  }) {
    council.start = async (question, { researcher }) => ({ tasks: [{ agent: researcher, task: question }] });
    council.finish = async () => ({ text: "A chart.", images: [PIXEL], details: { charts: 1 } });
    script([
      callTool("council", { question: "Which?" }, "c-1"),
      fauxAssistantMessage("Red ones."),
      fauxAssistantMessage("Noted."),
    ]);
    images.failPuts = 99;
    const session = instance.session((await instance.createSession()).id);
    await session.submit({ text: "Which fruit?", requestId: "m1" });
    const live = childrenOf(await readUntil(session, showsChild), "c-1");
    await readUntil(session, isRunEnd);
    // A reader that comes once the run ended reads the call as it was stored.
    const items = await readUntil(session, isRunEnd);
    const end = eventOf(items, "tool:end");
    assertEqual({ status: end?.status, details: end?.details }, { status: "error" }, "the call's end");
    assertEqual(childrenOf(items, "c-1"), live, "the children the ended call shows");
  },

  async "gives an image's bytes by reference to the session that stored it, and none to another session"({
    instance,
    script,
  }) {
    script([fauxAssistantMessage("A dot.")]);
    const { id } = await instance.createSession();
    const other = await instance.createSession();
    const session = instance.session(id);
    await session.submit({ text: "What is this?", images: [PIXEL], requestId: "m1" });
    const items = await readUntil(session, isRunEnd);
    const ref = refIn(items);
    assertEqual(await session.image(ref), PIXEL.data, "the image by its reference");
    assertEqual(await instance.session(other.id).image(ref), undefined, "the image read through another session");
    const unknown = `${ref.slice(0, 65)}${"0".repeat(64)}`;
    assertEqual(await session.image(unknown), undefined, "a reference the session never stored");
    await instance.session(other.id).delete();
    await assertRejects(() => instance.session(other.id).image(ref), SessionNotFoundError, "a deleted session's image");
  },

  async "hands back a withdrawn input's images by reference, which the session still gives the bytes of"({
    instance,
    script,
  }) {
    script([callTool("wait", {}, "w-1")]);
    const { id } = await instance.createSession();
    const session = instance.session(id);
    await session.submit({ text: "Wait", requestId: "m1" });
    await readUntil(session, (event) => event.type === "tool:start");
    await session.submit({ text: "What is this?", images: [PIXEL], requestId: "m2" });
    const [image] = (await session.abort()).withdrawn[0]?.images ?? [];
    if (image === undefined || !("ref" in image)) fail(`the abort handed back ${show(image)}`);
    assertEqual(image.mimeType, PIXEL.mimeType, "the image's type");
    assertEqual(await session.image(image.ref), PIXEL.data, "the image's bytes");
  },

  async "keeps a deleted session's images in the image store, for the app to delete, and gives them to no one"({
    instance,
    script,
    images,
  }) {
    script([fauxAssistantMessage("A dot.")]);
    const { id } = await instance.createSession();
    const session = instance.session(id);
    await session.submit({ text: "What is this?", images: [PIXEL], requestId: "m1" });
    const items = await readUntil(session, isRunEnd);
    const ref = refIn(items);
    await session.delete();
    assertEqual([...images.objects.keys()], [await imageKey(instance.scope, ref)], "what the image store holds");
    await assertRejects(() => session.image(ref), SessionNotFoundError, "the deleted session's image");
  },

  async "reads text in place of an image the image store no longer holds"({ instance, script, images }) {
    const read: Message[][] = [];
    script([reading(read, "Nothing to see.")]);
    images.losePuts = true;
    const { id } = await instance.createSession();
    const session = instance.session(id);
    await session.submit({ text: "What is this?", images: [PIXEL], requestId: "m1" });
    const items = await readUntil(session, isRunEnd);
    assertEqual(
      partsOf(userIn(read[0])),
      [{ text: IMAGE_UNAVAILABLE }, { text: "What is this?" }],
      "the message the model read",
    );
    assertEqual(eventOf(items, "run:end")?.reason, "done", "the run's end");
  },

  async "reads text in place of an image the image store fails to give after its retries, and the run goes on"({
    instance,
    script,
    images,
  }) {
    const read: Message[][] = [];
    script([reading(read, "I cannot see it.")]);
    const { id } = await instance.createSession();
    const session = instance.session(id);
    images.failGets = Number.POSITIVE_INFINITY;
    await session.submit({ text: "What is this?", images: [PIXEL], requestId: "m1" });
    const items = await readUntil(session, isRunEnd);
    assertEqual(
      partsOf(userIn(read[0])),
      [{ text: IMAGE_UNREADABLE }, { text: "What is this?" }],
      "the message the model read",
    );
    assertEqual(eventOf(items, "run:end")?.reason, "done", "the run's end");
  },

  async "reads the image store again after it failed, and the model reads the image"({ instance, script, images }) {
    const read: Message[][] = [];
    script([reading(read, "A dot.")]);
    images.failGets = 2;
    const { id } = await instance.createSession();
    const session = instance.session(id);
    await session.submit({ text: "What is this?", images: [PIXEL], requestId: "m1" });
    await readUntil(session, isRunEnd);
    assertEqual(images.failGets, 0, "the reads that failed");
    assertEqual(
      partsOf(userIn(read[0])),
      [{ image: PIXEL.data }, { text: "What is this?" }],
      "the message the model read",
    );
  },

  async "stops reading the image store at the run's abort while its get hangs, and sends no model request"({
    instance,
    images,
    lastMessages,
  }) {
    const { promise: hanging, resolve: hangs } = Promise.withResolvers<void>();
    images.beforeGet = () => {
      hangs();
      return new Promise(() => undefined);
    };
    const session = instance.session((await instance.createSession()).id);
    const { submissionId } = await session.submit({ text: "What is this?", images: [PIXEL], requestId: "m1" });
    await hanging;
    await session.abort();
    assertEqual(
      await session.wait(submissionId),
      { status: "unanswered", reason: "aborted", code: "aborted" },
      "the aborted run's input",
    );
    assertEqual(lastMessages, [], "the model requests");
  },
};
