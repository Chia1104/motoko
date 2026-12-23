import * as z from "zod";

import { defineAgent, defineDelegate } from "@chia1104/motoko-core";

const vote = z.object({ vote: z.enum(["approve", "reject"]), reason: z.string() });

const member = (kind: string, instructions: string) => defineAgent({ kind, instructions, tools: [], output: vote });

const engineer = member("engineer", "You judge whether a proposal can be built and run safely.");
const lawyer = member("lawyer", "You judge whether a proposal breaks a law or a contract.");
const customer = member("customer", "You judge whether a proposal helps the people who pay for it.");

const council = defineDelegate({
  name: "council",
  description: "Put a proposal to the council, which votes on it.",
  tier: "read",
  parameters: z.object({ proposal: z.string() }),
  agents: [engineer, lawyer, customer],
  async start({ proposal }) {
    if (proposal.trim() === "") return { text: "The council votes on no blank proposal." };
    return {
      // A vote needs no thinking, and a member whose answers don't fit `vote` stops after three tries.
      tasks: [engineer, lawyer, customer].map((agent) => ({
        agent,
        task: `Vote on this proposal:\n${proposal}`,
        thinkingLevel: "off" as const,
        maxTurns: 3,
      })),
      // What `finish` gets back as `state`, however long the votes take.
      state: { needed: 2 },
    };
  },
  async finish(_args, { answers, state }) {
    const votes = answers.map(({ key, data, text }) => {
      const cast = vote.safeParse(data);
      // A member whose run ended without an answer has no `data`, and its `text` says why.
      return cast.success ? { key, ...cast.data } : { key, vote: "none", reason: text };
    });
    const approved = votes.filter((each) => each.vote === "approve").length >= state.needed;
    return {
      text: [approved ? "Approved." : "Rejected.", ...votes.map((v) => `${v.key}: ${v.vote}. ${v.reason}`)].join("\n"),
      details: { approved, votes },
    };
  },
});

export const deskAgent = defineAgent({
  kind: "desk",
  instructions: "You prepare proposals and put them to the council before you recommend one.",
  tools: [council],
});
