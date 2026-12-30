import * as z from "zod";

import { streamItemSchema } from "./cursor.ts";
import { IMAGE_REF_PATTERN, imageSchema, spentSchema, withdrawnInputSchema } from "./events.ts";

export const sessionIdSchema = z.string().min(1).max(64);

/** How many characters (code points) a session's title has at most, the start of its first message included. */
export const MAX_TITLE_LENGTH = 100;

/**
 * `text` as a session's title. Each run of whitespace becomes one space, and the text is trimmed and cut to
 * `MAX_TITLE_LENGTH` characters. Undefined when that leaves nothing. A session's first message becomes its title this
 * way, and so does a rename's title.
 */
export function titleOf(text: string): string | undefined {
  const title = [...text.toWellFormed().replace(/\s+/g, " ").trim()].slice(0, MAX_TITLE_LENGTH).join("");
  return title === "" ? undefined : title;
}

const sessionInfoSchema = z.object({
  id: z.string(),
  createdAt: z.number(),
  updatedAt: z.number(),
  title: z.string().optional(),
  metadata: z.record(z.string(), z.json()).optional(),
  status: z.enum(["idle", "running", "awaiting_approval"]),
});
const decisionSchema = z.object({
  toolCallId: z.string(),
  approved: z.boolean(),
  comment: z.string().optional(),
});
const outcomeSchema = z.object({ toolCallId: z.string(), outcome: z.enum(["applied", "already_decided"]) });

/**
 * Where a deferred call's reply goes: the asking instance's `scope`, the session, the call, and a token that only the
 * work the call started knows. It travels as `submit`'s `replyTo` and comes back as `reply`'s params.
 */
export const replyAddressSchema = z.object({
  scope: z.object({ kind: z.string().min(1), name: z.string().min(1) }),
  sessionId: sessionIdSchema,
  toolCallId: z.string().min(1),
  token: z.string().min(1),
});
export type ReplyAddress = z.output<typeof replyAddressSchema>;

/** One call's schemas, as a transport that adds calls of its own writes them. */
export interface CallSchema {
  readonly params: z.ZodType;
  readonly result: z.ZodType;
  readonly writes: boolean;
}

/**
 * A map of calls whose entry for a method `M` parses to `M`'s own types, even where `M` is a type parameter. Indexing
 * the plain map by a generic method gives the union of every method's schema instead.
 */
export type CallSchemaMap<T extends Record<string, CallSchema>> = {
  readonly [M in keyof T]: T[M] & {
    readonly params: z.ZodType<z.output<T[M]["params"]>, z.input<T[M]["params"]>>;
    readonly result: z.ZodType<z.output<T[M]["result"]>, z.input<T[M]["result"]>>;
  };
};

const schemas = {
  /**
   * A session with the agent's model, tools and approval policy. The app chooses what a session runs with. Its
   * `requestId`, like `submit`'s, makes a retry return the session the first call made.
   */
  createSession: {
    params: z.object({ requestId: z.string().min(1).optional() }),
    result: sessionInfoSchema,
    writes: true,
  },
  listSessions: { params: z.object({}), result: z.array(sessionInfoSchema), writes: false },
  /** One session as `listSessions` lists it now, or a child session, which `listSessions` leaves out. */
  getSession: { params: z.object({ sessionId: sessionIdSchema }), result: sessionInfoSchema, writes: false },
  submit: {
    params: z.object({
      sessionId: sessionIdSchema,
      text: z.string(),
      /** Images the model reads with the text, in order. An ask takes none. */
      images: z.array(imageSchema).optional(),
      requestId: z.string().min(1),
      /**
       * While a run is going, `queue`, the default, starts a run once it has answered, `steer` joins it after its
       * current tool round, and `reject` refuses it with `session_busy`. Between `wrapup:start` and `wrapup:end`, a run
       * has answered and its wrap-up goes on, so `reject` refuses the input and every other input waits. With neither
       * going on, each starts a run.
       */
      whenBusy: z.enum(["queue", "steer", "reject"]).optional(),
      /** Makes the input an ask. The run's answer goes to this address once the run ends. An ask always queues. */
      replyTo: replyAddressSchema.optional(),
    }),
    result: z.object({
      submissionId: z.string(),
      /**
       * The session's title once the input was admitted, as `listSessions` lists it then. Absent for an ask, and for a
       * session that still has none.
       */
      title: z.string().optional(),
    }),
    writes: true,
  },
  /**
   * A run on the session's context as it is, without a new message. It carries on a run that ended without an answer,
   * such as one at its turn limit. It runs only while no run is going, and is refused with `session_busy` otherwise.
   * Its `requestId`, like `submit`'s, makes a retry return the first continue.
   */
  continue: {
    params: z.object({ sessionId: sessionIdSchema, requestId: z.string().min(1) }),
    result: z.object({ submissionId: z.string() }),
    writes: true,
  },
  approve: {
    params: z.object({ sessionId: sessionIdSchema, decisions: z.array(decisionSchema).min(1) }),
    result: z.array(outcomeSchema),
    writes: true,
  },
  /**
   * A reply to a deferred call parked in the session, which may be a child session, with the token of its reply
   * address. A second reply to the same call is `already_replied`, so a delivery may be retried.
   */
  reply: {
    params: z.object({
      sessionId: sessionIdSchema,
      toolCallId: z.string().min(1),
      token: z.string().min(1),
      text: z.string(),
      isError: z.boolean().optional(),
    }),
    result: z.object({ outcome: z.enum(["applied", "already_replied"]) }),
    writes: true,
  },
  /**
   * Stops the run and takes back every input that waits for one. `withdrawn` lists those inputs, in the order they were
   * submitted, so a client can hand them back to the user. An ask's is not among them, because its asker gets an answer.
   * An `abort` sent again lists only what waited since.
   */
  abort: {
    params: z.object({ sessionId: sessionIdSchema }),
    result: z.object({ withdrawn: z.array(withdrawnInputSchema) }),
    writes: true,
  },
  /** What the session spent on model requests, its child sessions' included. */
  usage: { params: z.object({ sessionId: sessionIdSchema }), result: spentSchema, writes: false },
  /** How many tokens the session's next model request holds, as the runtime estimates them. */
  contextTokens: {
    params: z.object({ sessionId: sessionIdSchema }),
    result: z.int().nonnegative(),
    writes: false,
  },
  /**
   * The bytes of an image the session's events show by reference, `{ ref }` of a `user` event's images, or `null` when
   * the session did not store it or the image store no longer holds it.
   */
  image: {
    params: z.object({ sessionId: sessionIdSchema, ref: z.string().regex(IMAGE_REF_PATTERN) }),
    result: z.object({ data: z.base64() }).nullable(),
    writes: false,
  },
  /**
   * Summarizes the session's older messages into what the model reads from then on, with `instructions` for what the
   * summary should keep. The thread keeps the messages. The call is answered once the compaction is admitted, and the
   * stream shows the compaction go through `compaction:start`, `session:compacted` and `compaction:end`.
   */
  compact: {
    params: z.object({ sessionId: sessionIdSchema, instructions: z.string().optional() }),
    result: z.null(),
    writes: true,
  },
  /**
   * Takes back an input still waiting for a run, by the `submissionId` its `submit` gave. The outcome is `withdrawn`,
   * `already_placed` when a run took it first, or `settled` when it was answered or dropped already. A withdrawn one's
   * `input` is as `abort` lists one, so a client can hand it back to the user. An ask's input cannot be withdrawn,
   * because its asker waits for its answer, and the call fails with `invalid_request`.
   */
  withdraw: {
    params: z.object({ sessionId: sessionIdSchema, submissionId: z.string().min(1) }),
    result: z.discriminatedUnion("outcome", [
      z.object({ outcome: z.literal("withdrawn"), input: withdrawnInputSchema }),
      z.object({ outcome: z.enum(["already_placed", "settled"]) }),
    ]),
    writes: true,
  },
  /**
   * Names the session. `title` is its title from now on, on one line and up to `MAX_TITLE_LENGTH` characters, and a
   * blank or longer one is `invalid_request`. `null` puts back its default, the start of its first message. Answers the
   * session as `listSessions` lists it now.
   */
  renameSession: {
    params: z.object({ sessionId: sessionIdSchema, title: z.string().nullable() }),
    result: sessionInfoSchema,
    writes: true,
  },
  deleteSession: { params: z.object({ sessionId: sessionIdSchema }), result: z.null(), writes: true },
} satisfies Record<string, CallSchema>;

/**
 * Every call an instance answers, with what it takes, what it answers, and whether it changes the instance's sessions,
 * in `writes`. A readonly caller may make only the calls that do not.
 */
export const callSchemas: CallSchemaMap<typeof schemas> = schemas;

export type CallMethod = keyof typeof schemas;
/** What a call of `M` takes, as its sender writes it. */
export type CallParams<M extends CallMethod> = z.input<(typeof schemas)[M]["params"]>;
/** What a call of `M` answers, as its receiver reads it. */
export type CallResult<M extends CallMethod> = z.output<(typeof schemas)[M]["result"]>;
/** A call as the instance's side runs it, its params parsed. `Call<M>` is a call of `M`, or of any method in `M`. */
export type Call<M extends CallMethod = CallMethod> = {
  readonly [K in M]: { readonly method: K; readonly params: z.output<(typeof schemas)[K]["params"]> };
}[M];

/** The errors a call is answered with. `internal` carries no detail, because the server reports it. */
export const callErrorCodeSchema = z.enum([
  /**
   * A call that does not parse: an unknown method, a missing field, a `withdraw` of an input the session does not hold
   * or of an ask's, or a title `renameSession` refuses.
   */
  "invalid_request",
  "session_not_found",
  /** `submit` with `whenBusy: "reject"`, or `continue`, while a run is going or wraps up after `wrapup:start`. */
  "session_busy",
  /**
   * `submit`, `continue`, `withdraw`, `compact`, `renameSession` or `deleteSession` of a child session. Only its
   * delegate submits to it, and it goes with its parent.
   */
  "session_owned",
  /** A decision for a call that is not waiting for one; no decision of the batch was applied. */
  "approval_not_pending",
  /** A reply to a call that is not waiting for one, or with a token that is not the call's. */
  "reply_not_pending",
  /** `submit` or `continue` of a session that spent its budget; nothing was admitted. */
  "budget_exceeded",
  "invalid_cursor",
  /** The instance lost its lease or its storage failed. */
  "instance_closed",
  /** Another writer holds the instance. */
  "lease_held",
  /** A readonly caller's call that writes, or a call the app's `authorize` refused; nothing of it ran. */
  "forbidden",
  "internal",
]);
export type CallErrorCode = z.output<typeof callErrorCodeSchema>;

/** A call's error as it travels: its code, which a client branches on, and a message for people. */
export const callErrorSchema = z.object({ code: callErrorCodeSchema, message: z.string() });
export type CallError = z.output<typeof callErrorSchema>;

/** One event of a session the client follows, with the cursor right after it. */
export const followedEventSchema = streamItemSchema.extend({ sessionId: sessionIdSchema });

/** The server stopped following a session for the client, because the session was deleted or cannot be read. */
export const followEndedSchema = z.object({ sessionId: sessionIdSchema, error: callErrorSchema });
