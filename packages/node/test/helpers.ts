import { createServer } from "node:http";
import type { AddressInfo } from "node:net";

import { onTestFinished, vi } from "vite-plus/test";

import type { MotokoSession } from "@chia1104/motoko-core";
import { foldEvents } from "@chia1104/motoko-wire";
import type { MotokoSessionView, StreamItem } from "@chia1104/motoko-wire";

import { nodeListener } from "../src/index.ts";
import type { FetchHandler } from "../src/index.ts";

export function follow(session: MotokoSession, from?: string) {
  const controller = new AbortController();
  const items: StreamItem[] = [];
  const done = (async () => {
    for await (const item of session.events({ ...(from !== undefined && { from }), signal: controller.signal })) {
      items.push(item);
    }
  })();
  return {
    items,
    async stop(): Promise<void> {
      controller.abort();
      await done;
    },
  };
}

/** Serves `handler` until the test finishes, and gives its base URL. */
export async function listen(handler: FetchHandler, onError?: (error: unknown) => void): Promise<string> {
  const server = createServer(nodeListener(handler, { onError }));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  onTestFinished(() => {
    server.closeAllConnections();
    return new Promise((resolve) => server.close(() => resolve()));
  });
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

export const eventually = (condition: () => boolean, timeout = 10_000) =>
  vi.waitUntil(condition, { timeout, interval: 5 });

export const settle = () => new Promise((resolve) => setTimeout(resolve, 50));

export const fold = (...lists: (readonly StreamItem[])[]): MotokoSessionView =>
  foldEvents(lists.flat().map((item) => item.event));

export const has = (items: readonly StreamItem[], type: string) => items.some((item) => item.event.type === type);

export const runEnds = (items: readonly StreamItem[]) => items.filter((item) => item.event.type === "run:end").length;
