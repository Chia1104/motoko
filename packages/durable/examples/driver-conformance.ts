import { describe, it } from "vite-plus/test";

import { memoryDriver } from "@chia1104/motoko-durable";
import { registerDriverConformance } from "@chia1104/motoko-durable/testing";

// A driver's test: the provider makes the driver for the `advance` it is given, hands `use` what starts a session, and
// stops the driver once the case is done. This package runs it on its own `memoryDriver`.
registerDriverConformance({ describe, it }, "memoryDriver", async (advance, use) => {
  const driver = memoryDriver(advance);
  try {
    await use((ref) => driver.start(ref));
  } finally {
    await driver.close();
  }
});
