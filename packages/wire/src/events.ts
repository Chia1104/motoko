import * as z from "zod";

/** A reply's token counts as its provider reported them; `cost` is in the provider's currency units. */
const usageSchema = z.object({
  input: z.number(),
  output: z.number(),
  cacheRead: z.number().optional(),
  cacheWrite: z.number().optional(),
  cost: z.number().optional(),
});
export type Usage = z.infer<typeof usageSchema>;

/** Token counts and cost summed over model requests, every counter present. */
const usageTotalsSchema = usageSchema.required();
export type UsageTotals = z.infer<typeof usageTotalsSchema>;

/**
 * What a session spent, its child sessions' included, or an instance's sessions: `total`, and the part each model
 * spent, keyed `provider/modelId`.
 */
export const spentSchema = z.object({ total: usageTotalsSchema, models: z.record(z.string(), usageTotalsSchema) });
export type Spent = z.infer<typeof spentSchema>;

/** The image types a model takes: those every provider pi-ai reaches accepts. */
export const IMAGE_TYPES = ["image/png", "image/jpeg", "image/gif", "image/webp"] as const;

/** An image, as base64 data and its type. */
export const imageSchema = z.object({ mimeType: z.enum(IMAGE_TYPES), data: z.base64().min(1) });
export type Image = z.infer<typeof imageSchema>;

/**
 * How a runtime refers to an image it keeps in the app's image store: the SHA-256 of the log that first stored it, then
 * of its bytes, in lowercase hex.
 */
export const IMAGE_REF_PATTERN = /^[0-9a-f]{64}\/[0-9a-f]{64}$/;

/** An image kept in the app's image store, by its reference. A session's `image(ref)` reads its bytes. */
const imageRefSchema = z.object({ mimeType: z.enum(IMAGE_TYPES), ref: z.string().regex(IMAGE_REF_PATTERN) });
export type ImageRef = z.infer<typeof imageRefSchema>;

/** An image as a session keeps it: its bytes, or a reference to them in the app's image store. */
const storedImageSchema = z.union([imageSchema, imageRefSchema]);
export type StoredImage = z.infer<typeof storedImageSchema>;

/** How a tool call ended. An `aborted` call never produced a result, because it was stopped or cut off by a restart. */
export const toolEndStatusSchema = z.enum(["ok", "error", "aborted"]);
export type ToolEndStatus = z.infer<typeof toolEndStatusSchema>;

/** The `tier` of a call whose tier is not known, because the agent has no such tool or the call's start has not come yet. */
export const UNKNOWN_TIER = "unknown";

/**
 * How a run ended. A run ends `interrupted` when the process stopped it and it could not be carried
 * on, which pi reports as `interrupted` or `restart_limit`, or when a replayed transcript stops short
 * without saying why.
 */
export const runEndReasonSchema = z.enum(["done", "aborted", "error", "interrupted"]);
export type RunEndReason = z.infer<typeof runEndReasonSchema>;

/**
 * What started a compaction. `manual` means the app asked for it, `threshold` that the context neared the model's
 * window, and `overflow` that a request overflowed it.
 */
export const compactionReasonSchema = z.enum(["manual", "threshold", "overflow"]);
export type CompactionReason = z.infer<typeof compactionReasonSchema>;

/**
 * The app's view model of an input for clients, such as the files it attached: a JSON object that the server's
 * `session.submit` takes and the `submit` call does not. Its values are typed `unknown`, as a tool's `details` are,
 * since a recursive JSON type is more than some RPC types take.
 */
const inputDetailsSchema = z.record(z.string(), z.unknown());
export type InputDetails = z.infer<typeof inputDetailsSchema>;

/**
 * An input waiting for a run. A `steer` input, submitted with `whenBusy: "steer"`, joins the run going on after its
 * current tool round. A `queue` input starts a run once the run going on has answered.
 */
const queuedInputSchema = z.object({
  /** The `submissionId` its `submit` gave, which `withdraw` takes. */
  submissionId: z.string(),
  text: z.string(),
  whenBusy: z.enum(["queue", "steer"]),
  /** The app's view model of the input. */
  details: inputDetailsSchema.optional(),
});
export type QueuedInput = z.infer<typeof queuedInputSchema>;

/** An input an `abort` or a `withdraw` took back while it waited for a run: what a client needs to put it back in its message box. */
export const withdrawnInputSchema = queuedInputSchema.extend({
  /** The images submitted with the text, in order, as a `user` event shows them. */
  images: z.array(storedImageSchema).optional(),
});
export type WithdrawnInput = z.infer<typeof withdrawnInputSchema>;

/** A child session a delegate's call made: the key of the task it works on, and the kind of the sub-agent it runs. */
export const childSessionSchema = z.object({ key: z.string(), sessionId: z.string(), agent: z.string() });
export type ChildSession = z.infer<typeof childSessionSchema>;

export const motokoEventSchema = z.discriminatedUnion("type", [
  /** A run started. The agent works on an input, or carries on a run that ended unanswered after a `continue`. */
  z.object({ type: z.literal("run:start") }),
  z.object({
    type: z.literal("user"),
    /** The persisted entry id, live and replayed alike. */
    messageId: z.string(),
    text: z.string(),
    /**
     * The images submitted with the text, in order: by reference when the runtime keeps them in an image store, which
     * the session's `image` call reads.
     */
    images: z.array(storedImageSchema).optional(),
    /** The app's view model of the input for clients, which the model never reads. */
    details: inputDetailsSchema.optional(),
    /** Epoch milliseconds. */
    at: z.number().optional(),
    /** The input joined the run going on, after one of its tool rounds, instead of starting a run. */
    steer: z.literal(true).optional(),
  }),
  /** A reply began streaming. Its id is a stream id; the reply's `assistant:end` names its entry. */
  z.object({ type: z.literal("assistant:start"), messageId: z.string() }),
  z.object({
    type: z.literal("assistant:delta"),
    messageId: z.string(),
    channel: z.enum(["text", "thinking"]),
    delta: z.string(),
  }),
  /**
   * A reply as stored, whole. It replaces the reply that streamed for it. `messageId` is the
   * persisted entry id. A failed or cut-off reply ends too, with its `stopReason`.
   */
  z.object({
    type: z.literal("assistant:end"),
    messageId: z.string(),
    text: z.string(),
    thinking: z.string().optional(),
    stopReason: z.string(),
    /** The provider's message for a reply that failed. */
    error: z.string().optional(),
    usage: usageSchema.optional(),
    at: z.number().optional(),
  }),
  /** The streaming reply began a tool call whose arguments the model is still writing. */
  z.object({
    type: z.literal("tool:draft"),
    toolCallId: z.string(),
    toolName: z.string(),
  }),
  /** The model called a tool. The event comes from the stored reply, so replay and live agree. */
  z.object({
    type: z.literal("tool:start"),
    toolCallId: z.string(),
    toolName: z.string(),
    label: z.string(),
    tier: z.string(),
    args: z.unknown(),
  }),
  /** Progress of a running call: its retained output, its latest details, or the child sessions it made. */
  z.object({
    type: z.literal("tool:update"),
    toolCallId: z.string(),
    output: z.string().optional(),
    details: z.unknown().optional(),
    children: z.array(childSessionSchema).optional(),
  }),
  z.object({
    type: z.literal("tool:end"),
    toolCallId: z.string(),
    toolName: z.string(),
    status: toolEndStatusSchema,
    /** What the model read for a call that failed, clipped. */
    error: z.string().optional(),
    /** The tool's own view model for clients. */
    details: z.unknown().optional(),
  }),
  /** A call waits for an operator's decision before it runs. */
  z.object({
    type: z.literal("approval:request"),
    toolCallId: z.string(),
    toolName: z.string(),
    tier: z.string(),
    /** The arguments the call runs with. An app's hook may have rewritten the ones the model wrote, which `tool:start` carries. */
    args: z.unknown(),
    /**
     * The model's call that a nested call was made under. A nested call is one that a tool call made through
     * pi-durable's `executeTool()`, as a code mode script does. A nested call has no `tool:start` or `tool:end`, and its
     * question ends with that call.
     */
    parentToolCallId: z.string().optional(),
  }),
  /** The decision. A declined call then ends with its comment as the result the model read. */
  z.object({
    type: z.literal("approval:resolved"),
    toolCallId: z.string(),
    approved: z.boolean(),
    comment: z.string().optional(),
    /** The app's `autoApprove` let the call run, and no operator was asked: no `approval:request` came before. */
    auto: z.literal(true).optional(),
  }),
  /**
   * A deferred call started its work elsewhere and is parked until a reply reaches it, or until its deadline passes.
   * Its `tool:end` follows either way.
   */
  z.object({
    type: z.literal("reply:wait"),
    toolCallId: z.string(),
    /** The deadline in epoch milliseconds. A reply after it is refused, and the call ends with an error result. */
    until: z.number().optional(),
  }),
  /** A model request failed and waits to be sent again. */
  z.object({
    type: z.literal("retry:wait"),
    error: z.string(),
    /** The next attempt's time in epoch milliseconds. */
    at: z.number(),
  }),
  /** The wait is over, because the request was sent again or its run ended. */
  z.object({ type: z.literal("retry:end") }),
  /** A compaction is summarizing older messages. `session:compacted` follows once it succeeds. */
  z.object({ type: z.literal("compaction:start"), reason: compactionReasonSchema }),
  /**
   * No compaction is going on any more. With `error`, the newest one failed and the model reads the messages as they
   * were. A client may show the error until a later compaction succeeds.
   */
  z.object({ type: z.literal("compaction:end"), error: z.string().optional() }),
  /** A summary took the place of older messages in what the model reads; the thread keeps them. */
  z.object({
    type: z.literal("session:compacted"),
    messageId: z.string(),
    summary: z.string(),
    at: z.number().optional(),
  }),
  /**
   * All the inputs waiting for a run, in the order they were submitted, sent whenever the queue changes. An input leaves
   * the queue when a run takes it and its `user` event follows, when it is withdrawn, or when it is dropped with an
   * aborted run.
   */
  z.object({ type: z.literal("queue"), items: z.array(queuedInputSchema) }),
  z.object({
    type: z.literal("run:end"),
    reason: runEndReasonSchema,
    /**
     * The engine's code for a run that did not finish, such as `model_error`, `no_model`, or `no_credentials`.
     * `no_credentials` means the model request found no credential for its provider.
     */
    code: z.string().optional(),
    /** A message for the operator, when the engine gave one. */
    error: z.string().optional(),
  }),
  /**
   * The run answered, and the session still runs the tasks the app's `afterRun` hook asked for, such as naming the
   * session. Until `wrapup:end`, an input submitted with `whenBusy: "reject"` is refused and one that queues waits.
   * Sent after the run's `run:end`.
   */
  z.object({ type: z.literal("wrapup:start") }),
  /** The `afterRun` tasks are over, and the session takes a new input now. Sent before the next run's `run:start`. */
  z.object({ type: z.literal("wrapup:end") }),
  /**
   * The transport sends it when the cursor a client resumed from cannot be honoured. Such a cursor
   * names an entry this session's storage does not hold, as after a restore from an older backup.
   * Discard the folded view. A full replay follows.
   */
  z.object({ type: z.literal("stream:reset") }),
]);

export type MotokoEvent = z.infer<typeof motokoEventSchema>;
export type MotokoEventType = MotokoEvent["type"];
export type MotokoEventOf<T extends MotokoEventType> = Extract<MotokoEvent, { type: T }>;
