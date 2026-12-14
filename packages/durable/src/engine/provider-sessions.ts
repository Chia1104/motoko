import { cleanupSessionResources } from "@earendil-works/pi-ai/session-resources";

import type { SessionRef } from "../driver.ts";
import type { DurableReport } from "../options.ts";
import { topicOf } from "../store.ts";

/**
 * How many provider sessions the runtimes of a process keep a record of with no request in flight, past which they free
 * the least recently used: as many as pi-ai keeps Anthropic thread states for.
 */
export const PROVIDER_SESSIONS_KEPT = 10_000;

/** What a runtime is to the provider sessions it holds: whether it closes, and where it reports a failed cleanup. */
export interface ProviderHolder {
  readonly closing: AbortController;
  report(report: DurableReport): void;
}

/** A provider session that a runtime of this process sent model requests for. */
interface ProviderUse {
  readonly id: string;
  /**
   * Where a failed cleanup is reported: the runtime that sent its latest request, or once that one closes, another
   * that holds it. With the session the request was sent for.
   */
  owner: ProviderHolder;
  ref: SessionRef;
  /** The runtimes that sent its requests and have not closed. */
  readonly holders: Set<ProviderHolder>;
  /** Its requests in flight, of every runtime. */
  requests: number;
  /** Whether its session is deleted. */
  deleted: boolean;
}

/**
 * The provider sessions that the runtimes of this process sent model requests for, by provider session id, least
 * recently used first. pi-ai keeps a provider session's resources by its id, once for the whole process, so the
 * process's runtimes share this record. A provider session is freed with `cleanupSessionResources` once no request of
 * any runtime is in flight for it and either its session is deleted or no runtime that sent its requests is still open.
 * Past `kept`, the least recently used with no request in flight are freed, as a request goes and as one returns. A
 * cleanup that throws is reported to the runtime that sent the provider session's latest request, or once that one
 * closes, to another runtime that holds it, so the record keeps no closed runtime but for its request in flight.
 */
export class ProviderSessions {
  readonly #kept: number;
  readonly #uses = new Map<string, ProviderUse>();

  constructor(kept: number) {
    this.#kept = kept;
  }

  /**
   * Counts a model request that `holder` sends for the session `ref` with its provider session id `id` as in flight,
   * until the function it returns is called once the request returns. A runtime that closes holds nothing and takes no
   * reports from a runtime that holds it, so a request it sends then is freed once it returns, unless another runtime
   * holds it.
   */
  sending(holder: ProviderHolder, ref: SessionRef, id: string): () => void {
    const use = this.#uses.get(id) ?? { id, owner: holder, ref, holders: new Set(), requests: 0, deleted: false };
    this.#uses.delete(id);
    this.#uses.set(id, use);
    use.requests += 1;
    if (!holder.closing.signal.aborted) {
      use.owner = holder;
      use.ref = ref;
      use.holders.add(holder);
    }
    this.#trim();
    return () => {
      use.requests -= 1;
      this.#settle(use);
      this.#trim();
    };
  }

  /**
   * Frees the provider session of a deleted session, at once or once its requests in flight return, whatever runtime
   * holds it. Without `id`, as when the session's document is gone, it frees the one `holder` sent the session's
   * requests under, if any.
   */
  deleted(holder: ProviderHolder, ref: SessionRef, id?: string): void {
    const topic = topicOf(ref.scope, ref.sessionId);
    const use =
      id === undefined
        ? [...this.#uses.values()].find(
            (held) => held.holders.has(holder) && topicOf(held.ref.scope, held.ref.sessionId) === topic,
          )
        : this.#uses.get(id);
    if (use === undefined) return;
    use.deleted = true;
    this.#settle(use);
  }

  /** Lets go of every provider session `holder` holds, as it closes, handing its reports to another holder. */
  closed(holder: ProviderHolder): void {
    for (const use of [...this.#uses.values()]) {
      if (!use.holders.delete(holder)) continue;
      if (use.owner === holder) use.owner = use.holders.values().next().value ?? holder;
      this.#settle(use);
    }
  }

  #settle(use: ProviderUse): void {
    if (use.requests === 0 && (use.deleted || use.holders.size === 0)) this.#free(use);
  }

  #trim(): void {
    for (const use of this.#uses.values()) {
      if (this.#uses.size <= this.#kept) return;
      if (use.requests === 0) this.#free(use);
    }
  }

  #free(use: ProviderUse): void {
    if (this.#uses.get(use.id) !== use) return;
    this.#uses.delete(use.id);
    try {
      // A cleanup given no id frees every session's, so it is given the session's, which is never empty.
      cleanupSessionResources(use.id);
    } catch (error) {
      use.owner.report({ ...use.ref, kind: "cleanup_failed", error });
    }
  }
}

/** The record the runtimes of this process share. */
export const providerSessions = new ProviderSessions(PROVIDER_SESSIONS_KEPT);
