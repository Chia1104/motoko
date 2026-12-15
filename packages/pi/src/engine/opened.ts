import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { configure, createRegistry } from "@earendil-works/pi-durable";
import type {
  AgentChange,
  Conversation,
  ConversationId,
  Harness,
  Registry,
  Storage,
  ToolRegistration,
} from "@earendil-works/pi-durable";

import { enabledTools, SessionNotFoundError, SessionOwnedError, storedRule } from "@chia1104/motoko-core";
import type { AgentDefinition, ApprovalRule, StoredApprovalRule, StoredToolSelection } from "@chia1104/motoko-core";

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

  /**
   * The conversation of a session the instance lists. Throws `SessionNotFoundError` for any other id, and for a session
   * whose import has yet to write its history.
   */
  async conversation(sessionId: string): Promise<Conversation> {
    const record = (await this.readSessions())?.sessions[sessionId];
    const id = record === undefined || record.importing === true ? undefined : idFromString<ConversationId>(sessionId);
    const conversation = id === undefined ? undefined : await this.harness.conversation(id, context);
    if (!conversation) throw new SessionNotFoundError(sessionId);
    return conversation;
  }

  /** Throws `SessionOwnedError` for a session a delegate's call owns, by the sessions document as last read. */
  refuseOwned(sessionId: string): void {
    if (this.sessions?.sessions[sessionId]?.parent !== undefined) throw new SessionOwnedError(sessionId);
  }

  /** The names of the tools of the instance's own agent. */
  toolNames(): string[] {
    return [...this.tools.keys()];
  }

  /**
   * The change to pi-durable's agent that leaves a session the tools of its agent's that its selection enables now, or
   * `null` all of them. It removes the agent's other tools by name, so the tools of app extensions stay. The agent's
   * `answer` is no tool a selection names, and stays.
   */
  toolsChange(agent: AgentDefinition, selection: StoredToolSelection | null): Pick<AgentChange, "tools"> {
    if (selection === null) return { tools: null };
    const enabled = new Set([
      ...enabledTools(agent, selection),
      ...(agent.answer === undefined ? [] : [agent.answer.name]),
    ]);
    return { tools: { remove: [...this.tools.values()].filter((tool) => !enabled.has(tool.name)) } };
  }

  /**
   * Applies each session's selection of tools to pi-durable's filter again once the agent's tools have changed since
   * they were applied: a list leaves out a tool the agent gained, and `{ remove }` removes a tool it names that the agent
   * has now, as one an imported session removed while the agent it moved to lacked it. The instance calls it as it
   * opens, before anything of it runs, since an agent's tools change only with a runtime made from new definitions.
   */
  async matchTools(agent: AgentDefinition): Promise<void> {
    const names = this.toolNames();
    const applied = (await this.readSessions())?.agentTools;
    if (applied === undefined || (applied.length === names.length && applied.every((name, i) => name === names[i]))) {
      return;
    }
    await this.harness.commit(async (tx) => {
      const doc = await tx.doc(SessionsDoc);
      for (const [sessionId, record] of Object.entries(doc.sessions)) {
        const id = idFromString<ConversationId>(sessionId);
        // A child session runs its sub-agent, whose tools are not the instance's agent's.
        if (id !== undefined && record.tools !== undefined && record.agent === undefined) {
          await configure(tx, id, this.toolsChange(agent, record.tools));
        }
      }
      doc.agentTools = names;
    }, context);
    await this.readSessions();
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
