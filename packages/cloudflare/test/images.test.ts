// Each test expects what the cloudflare docs' "The store" says of r2ImageStore.

import { env } from "cloudflare:workers";
import { describe, it } from "vite-plus/test";

import { registerImageStoreConformance } from "@chia1104/motoko-core/testing";

import { r2ImageStore } from "../src/index.ts";

registerImageStoreConformance({ describe, it }, "r2ImageStore on an R2 binding", (use) =>
  use(r2ImageStore(env.IMAGES)),
);
