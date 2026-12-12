import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createRegistry } from "@earendil-works/pi-durable";
import type {
  AgentChange,
  Conversation,
  ConversationId,
  Harness,
  Registry,
  Storage,
  ToolRegistration,
} from "@earendil-works/pi-durable";

import { SessionNotFoundError, SessionOwnedError, storedRule } from "@chia1104/motoko-core";
import type { AgentDefinition, ApprovalRule, StoredApprovalRule } from "@chia1104/motoko-core";

import type { Lease } from "../host.ts";
import { idFromString } from "../ids.ts";

import type { Courier } from "./asks.ts";
import type { AppExtensions } from "./extensions.ts";
import type { ModelAccess } from "./models.ts";
import { SessionsDoc } from "./sessions.ts";
import type { SessionsState } from "./sessions.ts";

const context = BACKGROUND_CONTEXT;

type Parts = Pick<
  Opened,
  "harness" | "storage" | "lease" | "models" | "detach" | "tools" | "registry" | "app" | "courier"
>;

/** What an instance holds while it is open: its Harness over the scope's storage, under the scope's lease. */
export class Opened {
  readonly harness: Harness;
  readonly storage: Storage;
  readonly lease: Lease;
  readonly models: ModelAccess | undefined;
  readonly detach: AbortController;
  /** The tools of the instance's own agent, by name. */
  readonly tools: ReadonlyMap<string, ToolRegistration>;
  readonly registry: Registry;
  /** The app's extensions in place now, which `install` replaces. */
  readonly app: { current: AppExtensions };
  readonly courier: Courier;
  /** The refresh of the app's extensions under way, so that refreshes take effect one at a time. */
  refreshing: Promise<void> = Promise.resolve();
  /** The sessions document as last read. A call reads it again before it relies on it. */
  sessions: SessionsState | undefined;
  failed = false;

  constructor(parts: Parts) {
    this.harness = parts.harness;
    this.storage = parts.storage;
    this.lease = parts.lease;
    this.models = parts.models;
    this.detach = parts.detach;
    this.tools = parts.tools;
    this.registry = parts.registry;
    this.app = parts.app;
    this.courier = parts.courier;
  }

  async readSessions(): Promise<SessionsState | undefined> {
    this.sessions = await this.harness.snapshot(SessionsDoc, context);
    return this.sessions;
  }

  /** The conversation of a session the instance lists. Throws `SessionNotFoundError` for any other id. */
  async conversation(sessionId: string): Promise<Conversation> {
    const sessions = await this.readSessions();
    const id = sessions?.sessions[sessionId] === undefined ? undefined : idFromString<ConversationId>(sessionId);
    const conversation = id === undefined ? undefined : await this.harness.conversation(id, context);
    if (!conversation) throw new SessionNotFoundError(sessionId);
    return conversation;
  }

  /** Throws `SessionOwnedError` for a session a delegate's call owns, by the sessions document as last read. */
  refuseOwned(sessionId: string): void {
    if (this.sessions?.sessions[sessionId]?.parent !== undefined) throw new SessionOwnedError(sessionId);
  }

  /**
   * The change to pi-durable's agent that leaves a session only the named tools of its agent's, or `null` all. The
   * agent's `answer` is no tool a selection names, and stays.
   */
  toolsChange(agent: AgentDefinition, names: readonly string[] | null): Pick<AgentChange, "tools"> {
    if (names === null) return { tools: null };
    const enabled = new Set([...names, ...(agent.answer === undefined ? [] : [agent.answer.name])]);
    return { tools: { remove: [...this.tools.values()].filter((tool) => !enabled.has(tool.name)) } };
  }

  /** An approval rule checked against the tiers the agent's tools have now, app extensions' included. */
  storedRule(agent: AgentDefinition, rule: ApprovalRule): StoredApprovalRule {
    return storedRule(agent.kind, this.app.current.catalog.tiers(agent.kind), rule);
  }

  /** Puts the app's extensions in place. Throws first, and changes nothing, where an open would fail on their names. */
  install(app: AppExtensions): void {
    const trial = createRegistry();
    for (const extension of [...this.registry.snapshot().installed(), ...app.installed]) trial.install(extension);
    this.app.current = app;
    for (const extension of app.installed) this.registry.install(extension);
  }
}
