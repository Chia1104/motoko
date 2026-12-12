import type { Id } from "@earendil-works/pi-durable";

// SAFETY: pi-durable does not export `idFromNumber`, and its ids are plain numbers at runtime.
export const idFromNumber = <I extends Id<string>>(value: number): I => value as I;

const NUMERIC_ID = /^[1-9]\d{0,15}$/;

/** The pi-durable id that an id of the app's names, or `undefined` for a string that names none. */
export const idFromString = <I extends Id<string>>(value: string): I | undefined =>
  NUMERIC_ID.test(value) ? idFromNumber<I>(Number(value)) : undefined;
