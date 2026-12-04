import { describe, it } from "vite-plus/test";

import { memoryDriver } from "@chia1104/motoko-durable";
import { registerDriverConformance } from "@chia1104/motoko-durable/testing";

registerDriverConformance({ describe, it }, "memoryDriver", async (advance, use) => {
  const driver = memoryDriver(advance);
  try {
    await use((ref) => driver.start(ref));
  } finally {
    await driver.close();
  }
});
