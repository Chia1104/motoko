import { publicEvent } from "@chia1104/motoko-wire";
import type { PresentEvent } from "@chia1104/motoko-wire";

/** For a transport's `present`: users read why a call failed, as its tool wrote it, and nothing of the provider's. */
export const present: PresentEvent = (event) => (event.type === "tool:end" ? event : publicEvent(event));
