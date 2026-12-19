import * as z from "zod";

import { defineAgent, defineTool } from "@chia1104/motoko-core";
import type { MotokoSession, ToolContext } from "@chia1104/motoko-core";

interface InvoicePorts {
  readonly invoices: Map<string, string>;
}

const readInvoice = defineTool({
  name: "read_invoice",
  description: "Read an invoice's text by its ID",
  tier: "read",
  replay: "safe",
  parameters: z.object({ id: z.string() }),
  async execute({ id }, { ports }: ToolContext<InvoicePorts>) {
    return { text: ports.invoices.get(id) ?? "(no such invoice)" };
  },
});

export const extractor = defineAgent({
  kind: "extractor",
  instructions: "You read invoices.",
  tools: [readInvoice],
  output: z.object({ vendor: z.string(), amount: z.number(), currency: z.string() }),
});

/** A session of an `extractor` instance, on any runtime. */
export async function extractInvoice(session: MotokoSession): Promise<void> {
  const { submissionId } = await session.submit({ text: "Extract the invoice", requestId: crypto.randomUUID() });
  const outcome = await session.wait(submissionId);
  if (outcome.status === "answered" && outcome.data !== undefined) {
    const invoice = extractor.output.parse(outcome.data); // typed by the schema
    console.log(invoice.amount);
  }
}
