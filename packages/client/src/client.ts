import { applyEvent, callSchemas, emptySessionView } from "@chia1104/motoko-wire";
import type {
  MotokoSessionView,
  CallMethod,
  CallParams,
  CallResult,
  Cursor,
  Image,
  ImageRef,
  Spent,
  StreamItem,
} from "@chia1104/motoko-wire";
import type { MotokoErrorCode } from "@chia1104/motoko-wire/socket";

export type SessionInfo = CallResult<"createSession">;
export type CreateSessionOptions = CallParams<"createSession">;
export type SubmitInput = Omit<CallParams<"submit">, "sessionId">;
export type SubmitResult = CallResult<"submit">;
export type ContinueOptions = Omit<CallParams<"continue">, "sessionId">;
export type ApprovalDecision = CallParams<"approve">["decisions"][number];
export type ApprovalOutcome = CallResult<"approve">[number];
export type ReplyInput = Omit<CallParams<"reply">, "sessionId">;
export type ReplyResult = CallResult<"reply">;
export type WithdrawResult = CallResult<"withdraw">;
export type AbortResult = CallResult<"abort">;

/** A new session's first message: `startSession`'s input. */
export interface StartSessionInput {
  readonly text: string;
  /**
   * The idempotency key of both the session and its first submission, a fresh one by default: after
   * `connection_closed`, start again with the same one to get the session and submission the first call made.
   */
  readonly requestId?: string;
}

export interface StartSessionResult {
  readonly session: SessionInfo;
  readonly submissionId: string;
}

/**
 * A call the server refused, a follow it ended, or a call whose reply can never come. The last has the code
 * `connection_closed`, and it was sent but not answered, so it may or may not have run.
 */
export class MotokoError extends Error {
  override readonly name = "MotokoError";
  readonly code: MotokoErrorCode | "connection_closed";
  constructor(code: MotokoErrorCode | "connection_closed", message: string, options?: ErrorOptions) {
    super(message, options);
    this.code = code;
  }
}

/** What a transport tells the client of one session it follows. */
export interface FollowListener {
  /** The follow is on, and the events that come next are the session's after the cursor `from()` gave. Called again after each drop. */
  readonly live: () => void;
  readonly event: (item: StreamItem) => void;
  /** The server stopped following the session, as `error` says why; nothing more comes. */
  readonly ended: (error: MotokoError) => void;
  /** The connection dropped; the transport follows again, from `from()`, once it can. */
  readonly dropped: () => void;
}

/**
 * How calls and a session's events travel between the client and an instance's home. A transport owns its wire format
 * and its reconnects. The client owns the rest, which is each followed session's view, cursor and status, and the calls'
 * results, so every transport carries the same client.
 */
export interface MotokoTransport {
  /**
   * Sends one call. It resolves with its result as the server answered it, which the client parses, or rejects with a
   * `MotokoError`, or with what the app's own code it runs throws before sending, such as `httpTransport`'s `headers`
   * and `paths`.
   * Once `signal` aborts, the call rejects with `connection_closed`, and is not sent if it was not yet.
   */
  call<M extends CallMethod>(method: M, params: CallParams<M>, signal: AbortSignal): Promise<unknown>;
  /**
   * Follows a session from `from()`, which it asks again for each reconnect, telling `listener` what happens until
   * the returned function stops it. After `ended`, or once stopped, it tells `listener` nothing more. It throws only
   * before it has told `listener` anything, and the client's `follow` then throws its error. A follow it cannot keep
   * once it has told `listener` something ends with `ended`.
   */
  follow(sessionId: string, from: () => Cursor | undefined, listener: FollowListener): () => void;
}

/**
 * Where a followed session is: `connecting` until the server confirms the follow, again after each drop; `live`
 * while its events arrive; `ended` once the server stopped following it, as `error` says why.
 */
export type MotokoSessionStatus = "connecting" | "live" | "ended";

export interface MotokoSessionState {
  readonly view: MotokoSessionView;
  /** The cursor right after the last event folded; a reconnect resumes from it. */
  readonly cursor?: Cursor;
  readonly status: MotokoSessionStatus;
  readonly error?: MotokoError;
}

/** The instance's sessions as this client knows them, which `watchSessions` tells. */
export interface MotokoSessionsState {
  /**
   * Oldest first: what the last listing answered, with this client's own creates, renames, titles and deletes since.
   * Absent until a listing answers.
   */
  readonly sessions?: readonly SessionInfo[];
  /** A listing is under way. */
  readonly loading: boolean;
  /** Why the last listing failed, until one answers. */
  readonly error?: MotokoError;
}

export interface MotokoClient {
  /**
   * Follows a session. `listener` hears each new state until the returned function is called. Every follower of a
   * session shares one follow. Once the last one leaves, the follow is kept, with its state, for `lingerMs` before it
   * stops. A follower who comes back meanwhile, such as a remounted component, picks it up where it is instead of
   * replaying the session. A follow the server ended is not kept. A listener that throws is reported as uncaught, as an
   * `EventTarget`'s listener is, and the others still hear the state.
   */
  follow(sessionId: string, listener: (state: MotokoSessionState) => void): () => void;
  /**
   * The state of a session followed, or kept since its last follower left. Any other session gets an empty view with
   * the status `connecting`. While the state is unchanged, it is the same object.
   */
  sessionState(sessionId: string): MotokoSessionState;
  /**
   * Idempotent by `requestId`, a fresh one by default. After `connection_closed`, create again with the same one to get
   * the session the first call made, if it made one.
   */
  createSession(options?: CreateSessionOptions): Promise<SessionInfo>;
  /**
   * Creates a session and submits its first message, both under one `requestId`, so a retry with it neither makes a
   * second session nor sends the message twice.
   */
  startSession(input: StartSessionInput): Promise<StartSessionResult>;
  /** Oldest first. Its answer is also the list `watchSessions` tells. */
  listSessions(): Promise<SessionInfo[]>;
  /**
   * One session as `listSessions` lists it now, or a child session, which the list leaves out. It leaves the list
   * `watchSessions` tells as it is.
   */
  getSession(sessionId: string): Promise<SessionInfo>;
  /**
   * Watches the instance's session list. `listener` hears each new state until the returned function is called. The
   * first watcher lists the sessions, as does the first after all have left, and `listSessions` lists them again. This
   * client's own `createSession`, `startSession`, `renameSession` and `deleteSession` change the list as they answer,
   * even while a listing sent before them is under way. A `submit` to an untitled session titles it with the title the
   * server answered it with. Another client's changes show at the next listing, and so do each session's `updatedAt`
   * and `status`.
   */
  watchSessions(listener: (state: MotokoSessionsState) => void): () => void;
  /** The session list as `watchSessions` tells it. Unchanged, the same object. */
  sessionsState(): MotokoSessionsState;
  /**
   * Idempotent by `requestId`, so submitting one again returns the first submission. While a run is going, `whenBusy`
   * says what the input does: `queue`, the default, waits for the run's answer, `steer` joins the run after its
   * current tool round, and `reject` refuses it with `session_busy`, also while the view shows `wrappingUp`. A waiting
   * input shows in the view's `queued`.
   */
  submit(sessionId: string, input: SubmitInput): Promise<SubmitResult>;
  /**
   * Carries on a run that ended without an answer, such as one at its turn limit, on the session's context as it is,
   * without a new message. It runs only while no run is going, and rejects with `session_busy` otherwise. Idempotent by
   * `requestId`, a fresh one by default. After `connection_closed`, continue again with the same one.
   */
  continue(sessionId: string, options?: Partial<ContinueOptions>): Promise<SubmitResult>;
  /**
   * Takes back an input still waiting in the queue, by its `submissionId`. The outcome is `withdrawn`, else
   * `already_placed` when a run took it first, or `settled`. A withdrawn one comes with its `input`, its images
   * included, for the app to put back in its message box. Safe to send again, though only the first answer has the
   * `input`. An ask's input, or one the session does not hold, rejects with `invalid_request`.
   */
  withdraw(sessionId: string, submissionId: string): Promise<WithdrawResult>;
  /** All the decisions are applied, or none is and the call rejects with `approval_not_pending`. */
  approve(sessionId: string, decisions: readonly ApprovalDecision[]): Promise<ApprovalOutcome[]>;
  /**
   * Replies to a deferred call of the session with its reply address's token. Safe to send again, since a second reply
   * is `already_replied`. A call that waits for no such reply rejects with `reply_not_pending`.
   */
  reply(sessionId: string, input: ReplyInput): Promise<ReplyResult>;
  /**
   * Stops the run and takes back every input in the queue but an ask's. `withdrawn` lists those inputs in order, with
   * their images, for the app to put back in its message box. An abort sent again lists only what waited since.
   */
  abort(sessionId: string): Promise<AbortResult>;
  /** What the session spent on model requests, its child sessions' included: `total`, and each model's part. */
  usage(sessionId: string): Promise<Spent>;
  /** How many tokens the session's next model request holds, as the runtime estimates them. */
  contextTokens(sessionId: string): Promise<number>;
  /**
   * The bytes of an image the session's events show by reference, as a `user` event's `{ mimeType, ref }`, or
   * `undefined` when the session did not store it or the image store no longer holds it. The images read last are kept
   * in memory, up to the client's `imageCacheBytes`, since a reference always names the same bytes; a failed read and
   * an image not found are not, and `deleteSession` and `close` drop what they keep.
   */
  image(sessionId: string, image: ImageRef): Promise<Image | undefined>;
  /**
   * Summarizes the session's older messages into what the model reads from then on, as `instructions` asks; the thread
   * keeps them. Resolves once the compaction is admitted; the view's `compaction` shows it going on, or why it failed.
   */
  compact(sessionId: string, instructions?: string): Promise<void>;
  /**
   * Names the session, on one line and up to 100 characters, and a blank or longer title is `invalid_request`. `null`
   * puts back its default title, the start of its first message. Resolves the session as the list shows it now.
   */
  renameSession(sessionId: string, title: string | null): Promise<SessionInfo>;
  deleteSession(sessionId: string): Promise<void>;
  /** Leaves the transport. Pending calls reject with `connection_closed`, and the follows stop. */
  close(): void;
}

const NOT_FOLLOWED: MotokoSessionState = Object.freeze({ view: emptySessionView(), status: "connecting" });
const NOT_LISTED: MotokoSessionsState = Object.freeze({ loading: false });

type SessionChange =
  | { readonly add: SessionInfo }
  | { readonly update: SessionInfo }
  | { readonly titled: string; readonly title: string }
  | { readonly remove: string };

const olderFirst = (a: SessionInfo, b: SessionInfo) =>
  a.createdAt - b.createdAt || a.id.localeCompare(b.id, undefined, { numeric: true });

function changed(sessions: readonly SessionInfo[], change: SessionChange): readonly SessionInfo[] {
  if ("add" in change) {
    const { add } = change;
    if (sessions.some(({ id }) => id === add.id)) return sessions;
    const after = sessions.findIndex((session) => olderFirst(add, session) < 0);
    return after === -1 ? [...sessions, add] : [...sessions.slice(0, after), add, ...sessions.slice(after)];
  }
  if ("remove" in change) return sessions.filter(({ id }) => id !== change.remove);
  if ("update" in change) return sessions.map((session) => (session.id === change.update.id ? change.update : session));
  const { titled, title } = change;
  return sessions.map((session) =>
    session.id !== titled || session.title !== undefined ? session : { ...session, title },
  );
}

function tell<S>(listeners: ReadonlySet<(state: S) => void>, state: S) {
  for (const listener of [...listeners]) {
    try {
      listener(state);
    } catch (error) {
      queueMicrotask(() => {
        throw error;
      });
    }
  }
}

/** What `motokoClient`'s `lingerMs` defaults to: 5 seconds. */
export const LINGER_MS = 5_000;

/** What `motokoClient`'s `imageCacheBytes` defaults to: 32 MiB. */
export const CLIENT_IMAGE_CACHE_BYTES = 32 * 1024 * 1024;

/** `setTimeout`'s longest delay, in ms. */
const MAX_TIMEOUT_MS = 2 ** 31 - 1;

/** What `motokoClient` makes its client with. */
export interface MotokoClientOptions {
  /**
   * How long a follow stays open after its last listener leaves, in ms, so a listener that comes back by then, such as
   * a component that mounts again, finds its state and its stream still there. 0 drops it at once. Default:
   * `LINGER_MS`, 5000.
   */
  readonly lingerMs?: number;
  /**
   * How much base64 of the images `image` read last the client keeps in memory, in bytes, so showing one again reads
   * nothing. A kept image still shows after the app deleted its object, until the client lets it go, and a read under
   * way may still give it to the reads that share it. 0 keeps none.
   * Default: `CLIENT_IMAGE_CACHE_BYTES`, 32 MiB.
   */
  readonly imageCacheBytes?: number;
}

/** Option `name` of milliseconds. Throws a TypeError unless it is a number from `min` to `MAX_TIMEOUT_MS`. */
export function msOf(name: string, ms: number, min = 0): number {
  if (!(typeof ms === "number" && ms >= min && ms <= MAX_TIMEOUT_MS)) {
    throw new TypeError(`\`${name}\` must be a number of milliseconds from ${min} to ${MAX_TIMEOUT_MS}`);
  }
  return ms;
}

interface Follow {
  state: MotokoSessionState;
  readonly listeners: Set<(state: MotokoSessionState) => void>;
  stop: () => void;
  linger?: ReturnType<typeof setTimeout>;
}

class TransportClient implements MotokoClient {
  readonly #transport: MotokoTransport;
  readonly #follows = new Map<string, Follow>();
  /** The images read by reference that the client keeps, by session and reference, the one read last at the end. */
  readonly #images = new Map<string, { readonly sessionId: string; readonly image: Image }>();
  /** The reads of images under way, by session and reference. */
  readonly #reading = new Map<string, { readonly sessionId: string; readonly read: Promise<Image | undefined> }>();
  #imageBytes = 0;
  readonly #closing = new AbortController();
  #sessions = NOT_LISTED;
  readonly #sessionWatchers = new Set<(state: MotokoSessionsState) => void>();
  #changes: SessionChange[] = [];
  #listings = 0;
  #listingsSent = 0;
  #shownListing = -1;

  readonly #lingerMs: number;
  readonly #imageCacheBytes: number;

  constructor(transport: MotokoTransport, options: MotokoClientOptions) {
    this.#transport = transport;
    this.#lingerMs = msOf("lingerMs", options.lingerMs ?? LINGER_MS);
    const cacheBytes = options.imageCacheBytes ?? CLIENT_IMAGE_CACHE_BYTES;
    if (!(Number.isSafeInteger(cacheBytes) && cacheBytes >= 0)) {
      throw new TypeError("`imageCacheBytes` must be a whole number of 0 or more");
    }
    this.#imageCacheBytes = cacheBytes;
  }

  follow(sessionId: string, listener: (state: MotokoSessionState) => void): () => void {
    const ownEntry = (state: MotokoSessionState) => listener(state);
    let follow = this.#follows.get(sessionId);
    if (follow === undefined) {
      follow = { state: NOT_FOLLOWED, listeners: new Set([ownEntry]), stop: () => undefined };
      this.#follows.set(sessionId, follow);
      try {
        this.#start(sessionId, follow);
      } catch (error) {
        if (this.#isCurrent(sessionId, follow)) this.#follows.delete(sessionId);
        throw error;
      }
    } else {
      clearTimeout(follow.linger);
      follow.listeners.add(ownEntry);
    }
    const followed = follow;
    return () => {
      if (!followed.listeners.delete(ownEntry) || followed.listeners.size > 0) return;
      if (!this.#isCurrent(sessionId, followed)) return;
      if (followed.state.status === "ended") this.#drop(sessionId, followed);
      else followed.linger = setTimeout(() => this.#drop(sessionId, followed), this.#lingerMs);
    };
  }

  sessionState(sessionId: string): MotokoSessionState {
    return this.#follows.get(sessionId)?.state ?? NOT_FOLLOWED;
  }

  async createSession(options?: CreateSessionOptions): Promise<SessionInfo> {
    const session = await this.#call("createSession", { requestId: options?.requestId ?? crypto.randomUUID() });
    this.#change({ add: session });
    return session;
  }

  async startSession({ text, requestId = crypto.randomUUID() }: StartSessionInput): Promise<StartSessionResult> {
    const session = await this.createSession({ requestId });
    const { submissionId } = await this.submit(session.id, { text, requestId });
    return { session, submissionId };
  }

  async listSessions(): Promise<SessionInfo[]> {
    const sentAt = this.#changes.length;
    const listing = this.#listingsSent++;
    this.#listings += 1;
    this.#setSessions({ loading: true });
    let answered: Partial<MotokoSessionsState> = {};
    try {
      const sessions = await this.#call("listSessions", {});
      if (listing > this.#shownListing) {
        this.#shownListing = listing;
        const shown = this.#changes.slice(sentAt).reduce<readonly SessionInfo[]>(changed, sessions);
        answered = { sessions: shown, error: undefined };
      }
      return sessions;
    } catch (error) {
      if (listing > this.#shownListing) {
        this.#shownListing = listing;
        answered = { error: error instanceof MotokoError ? error : new MotokoError("internal", String(error)) };
      }
      throw error;
    } finally {
      this.#listings -= 1;
      if (this.#listings === 0) this.#changes = [];
      this.#setSessions({ ...answered, loading: this.#listings > 0 });
    }
  }

  getSession(sessionId: string): Promise<SessionInfo> {
    return this.#call("getSession", { sessionId });
  }

  watchSessions(listener: (state: MotokoSessionsState) => void): () => void {
    const entry = (state: MotokoSessionsState) => listener(state);
    this.#sessionWatchers.add(entry);
    if (this.#sessionWatchers.size === 1 && this.#listings === 0) this.listSessions().catch(() => undefined);
    return () => void this.#sessionWatchers.delete(entry);
  }

  sessionsState(): MotokoSessionsState {
    return this.#sessions;
  }

  async submit(sessionId: string, input: SubmitInput): Promise<SubmitResult> {
    const result = await this.#call("submit", { sessionId, ...input });
    if (result.title !== undefined) this.#change({ titled: sessionId, title: result.title });
    return result;
  }

  continue(sessionId: string, options?: Partial<ContinueOptions>): Promise<SubmitResult> {
    return this.#call("continue", { sessionId, requestId: options?.requestId ?? crypto.randomUUID() });
  }

  withdraw(sessionId: string, submissionId: string): Promise<WithdrawResult> {
    return this.#call("withdraw", { sessionId, submissionId });
  }

  approve(sessionId: string, decisions: readonly ApprovalDecision[]): Promise<ApprovalOutcome[]> {
    return this.#call("approve", { sessionId, decisions: [...decisions] });
  }

  reply(sessionId: string, input: ReplyInput): Promise<ReplyResult> {
    return this.#call("reply", { sessionId, ...input });
  }

  abort(sessionId: string): Promise<AbortResult> {
    return this.#call("abort", { sessionId });
  }

  usage(sessionId: string): Promise<Spent> {
    return this.#call("usage", { sessionId });
  }

  contextTokens(sessionId: string): Promise<number> {
    return this.#call("contextTokens", { sessionId });
  }

  image(sessionId: string, { mimeType, ref }: ImageRef): Promise<Image | undefined> {
    const key = `${sessionId}/${ref}`;
    const kept = this.#images.get(key);
    if (kept !== undefined) {
      this.#images.delete(key);
      this.#images.set(key, kept);
      return Promise.resolve(kept.image);
    }
    const reading = this.#reading.get(key);
    if (reading !== undefined) return reading.read;
    // A read that `deleteSession` or `close` dropped while it was under way keeps nothing.
    const current = () => this.#reading.get(key)?.read === read;
    const read = this.#call("image", { sessionId, ref })
      .then((result) => {
        if (result === null) return undefined;
        const image = { mimeType, data: result.data };
        if (current()) this.#keepImage(key, sessionId, image);
        return image;
      })
      .finally(() => {
        if (current()) this.#reading.delete(key);
      });
    this.#reading.set(key, { sessionId, read });
    return read;
  }

  /** Keeps `image`, then drops the images read longest ago until what the client keeps fits `imageCacheBytes`. */
  #keepImage(key: string, sessionId: string, image: Image) {
    if (image.data.length > this.#imageCacheBytes) return;
    this.#images.set(key, { sessionId, image });
    this.#imageBytes += image.data.length;
    for (const [oldest, kept] of this.#images) {
      if (this.#imageBytes <= this.#imageCacheBytes) break;
      this.#images.delete(oldest);
      this.#imageBytes -= kept.image.data.length;
    }
  }

  /** Drops the images the client keeps or is reading, `sessionId`'s alone if given. */
  #dropImages(sessionId?: string) {
    for (const [key, kept] of this.#images) {
      if (sessionId !== undefined && kept.sessionId !== sessionId) continue;
      this.#images.delete(key);
      this.#imageBytes -= kept.image.data.length;
    }
    for (const [key, reading] of this.#reading) {
      if (sessionId === undefined || reading.sessionId === sessionId) this.#reading.delete(key);
    }
  }

  async compact(sessionId: string, instructions?: string): Promise<void> {
    await this.#call("compact", { sessionId, ...(instructions !== undefined && { instructions }) });
  }

  async renameSession(sessionId: string, title: string | null): Promise<SessionInfo> {
    const session = await this.#call("renameSession", { sessionId, title });
    this.#change({ update: session });
    return session;
  }

  async deleteSession(sessionId: string): Promise<void> {
    await this.#call("deleteSession", { sessionId });
    this.#dropImages(sessionId);
    this.#change({ remove: sessionId });
  }

  close(): void {
    if (clients.get(this.#transport) === this) clients.delete(this.#transport);
    this.#closing.abort();
    this.#dropImages();
    for (const follow of this.#follows.values()) {
      clearTimeout(follow.linger);
      follow.stop();
    }
    this.#follows.clear();
  }

  #isCurrent(sessionId: string, follow: Follow): boolean {
    return this.#follows.get(sessionId) === follow;
  }

  #change(change: SessionChange) {
    if (this.#listings > 0) this.#changes.push(change);
    const { sessions } = this.#sessions;
    if (sessions !== undefined) this.#setSessions({ sessions: changed(sessions, change) });
  }

  #setSessions(change: Partial<MotokoSessionsState>) {
    this.#sessions = { ...this.#sessions, ...change };
    tell(this.#sessionWatchers, this.#sessions);
  }

  #drop(sessionId: string, follow: Follow) {
    clearTimeout(follow.linger);
    this.#follows.delete(sessionId);
    follow.stop();
  }

  #start(sessionId: string, follow: Follow) {
    const update = (change: Partial<MotokoSessionState>) => {
      follow.state = { ...follow.state, ...change };
      tell(follow.listeners, follow.state);
    };
    const stop = this.#transport.follow(sessionId, () => follow.state.cursor, {
      live: () => update({ status: "live" }),
      event: ({ cursor, event }) => update({ view: applyEvent(follow.state.view, event), cursor }),
      ended: (error) => {
        update({ status: "ended", error });
        if (follow.listeners.size === 0 && this.#isCurrent(sessionId, follow)) this.#drop(sessionId, follow);
      },
      dropped: () => update({ status: "connecting" }),
    });
    if (this.#isCurrent(sessionId, follow)) follow.stop = stop;
    else stop();
  }

  async #call<M extends CallMethod>(method: M, params: CallParams<M>): Promise<CallResult<M>> {
    const answer = await this.#transport.call(method, params, this.#closing.signal);
    const result = callSchemas[method].result.safeParse(answer);
    if (!result.success) throw new MotokoError("internal", `Malformed result of ${method}`);
    return result.data;
  }
}

const clients = new WeakMap<MotokoTransport, TransportClient>();

/**
 * The transport's Motoko client, made at first use and shared by everyone who asks for the same transport:
 * `motokoClient(webSocketTransport(socket))` or `motokoClient(httpTransport({ baseUrl }))`. `options` make the client,
 * so only the first call's count; a later call gets the client as it was made. Throws a TypeError for an option out of
 * range.
 */
export function motokoClient(transport: MotokoTransport, options: MotokoClientOptions = {}): MotokoClient {
  let client = clients.get(transport);
  if (client === undefined) {
    client = new TransportClient(transport, options);
    clients.set(transport, client);
  }
  return client;
}
