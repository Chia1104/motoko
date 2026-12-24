import type { Context } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import { GenerationTask, ToolTask } from "@earendil-works/pi-durable";
import type {
  Extension,
  GenerationHooks,
  HookApi,
  HookRegistration,
  JsonObject,
  ToolExecutionApi,
  ToolExecutionResult,
  ToolHookCall,
  ToolHooks,
  ToolRegistration,
} from "@earendil-works/pi-durable";

import type { AgentDefinition, JsonObject as MetadataObject, RuntimeImages, StorageScope } from "@chia1104/motoko-core";
import { UNKNOWN_TIER } from "@chia1104/motoko-wire";

import { CallsDoc, startedCall } from "./calls.ts";
import { withReadImages, withStoredImages } from "./images.ts";

/** The session an input or a request belongs to, as the app's context reads it. */
export interface ContextSession {
  readonly id: string;
  /** The app's metadata of the session, as `createSession` or `configure` set it. A delegate's child session has none. */
  readonly metadata?: MetadataObject;
}

/** One input, before its session admits it, as an app extension's `context` gets it. */
export interface ContextInput {
  readonly session: ContextSession;
  /** The input's text: the message submitted, the ask, or the task a delegate hands its sub-agent. */
  readonly text: string;
  /** What the input was submitted with. */
  readonly metadata?: MetadataObject;
}

/** Resolves the context of one input. `undefined` or `""` adds none. */
export type InputContextResolver = (input: ContextInput) => string | undefined | Promise<string | undefined>;

/** What a decision about a call reads of the committed state of the call's session, as pi-durable's `HookApi` reads it. */
export type CallApi = Pick<HookApi, "conversationId" | "snapshot" | "entry" | "entries">;

/** Checks a call before the approval gate: a throw refuses it, a result answers it, and `undefined` lets it go on. */
export type CallCheck = (
  call: ToolHookCall,
  api: CallApi,
  context: Context,
) => ToolExecutionResult | undefined | Promise<ToolExecutionResult | undefined>;

/** One of the app's pi-durable extensions, as `extensionsFor` hands it to an instance. */
export interface AppExtension {
  /** Its tools, prompt sections, hooks, wraps and tasks, as pi-durable runs them. */
  readonly extension: Extension;
  /**
   * The tier of each of its tools, by name. The agent's policy and a session's rule judge it as they judge the tiers of
   * the agent's own tools. A tool it gives no tier is `unknown`, and every call of it waits for approval.
   */
  readonly tier?: (toolName: string) => string | undefined;
  /**
   * The agent kinds whose sessions select it. Default: the instance's own agent alone, so no sub-agent of a delegate
   * runs it unless named here.
   */
  readonly agents?: readonly string[];
  /**
   * The context of each input a session that selects it takes: a message `submit` admits, an ask, or the task a
   * delegate hands its sub-agent. It runs once, before the input is admitted, and what it returns is stored with the
   * input as a text block after the input's own text, so every later request reads it in that place. A throw or
   * rejection admits nothing.
   */
  readonly context?: InputContextResolver;
  /**
   * Checks each call of its tools before the approval gate, so no operator is asked about a call that cannot run or
   * would do nothing. It sees the arguments the app's hooks leave. A throw refuses the call with its message, and a
   * result is the call's, and neither its tool nor a wrap of the tool then runs. `undefined` leaves the call to the
   * gate and its tool. It runs once a call, whether or not the call waits for approval, and again only when it was cut off. The call then runs
   * with the arguments it saw. It does not run for a call an operator already declined, and one
   * declined while it runs stays declined.
   */
  readonly check?: CallCheck;
}

/** The app's extensions for one instance, from its scope. */
export type ExtensionsResolver = (scope: StorageScope) => readonly AppExtension[] | Promise<readonly AppExtension[]>;

export interface GatedTool {
  readonly name: string;
  readonly label: string;
  readonly tier?: string;
  /** The tool's own `check`, or the `check` of the app extension that has the tool. */
  readonly check?: CallCheck;
  /** For a tool of the agent's, why its parameters refuse a call's arguments, or `undefined` when they take them. */
  readonly refusal?: (args: JsonObject) => string | undefined;
}

export interface ToolCatalog {
  tool(kind: string, name: string): GatedTool;
  tiers(kind: string): ReadonlySet<string>;
}

/** An app extension's `context`, by the extension's name. */
export interface SelectedContext {
  readonly name: string;
  readonly context: InputContextResolver;
}

export interface AppExtensions {
  readonly catalog: ToolCatalog;
  readonly installed: readonly Extension[];
  selectionOf(kind: string, own: Extension): [...app: Extension[], ownGateJudgesLast: Extension];
  /** The `context` of each extension that a session of `kind` selects, in selection order. */
  contextsOf(kind: string): readonly SelectedContext[];
}

async function parkedOnItsOwn(api: ToolExecutionApi, context: Context) {
  await api.commit(async (tx) => {
    const calls = await tx.doc(CallsDoc, api.conversationId);
    if (startedCall(calls.calls, api.callId, api.taskId) === undefined) {
      calls.calls[api.callId] = { kind: "app", taskId: api.taskId };
    }
  }, context);
}

const CHECKED = "motoko.check";

/** What a `check` said of a call. */
// This is a type alias, not an interface, because a memo must be a pi `JsonValue`.
// oxlint-disable-next-line typescript/consistent-type-definitions
export type Checked = {
  /** The arguments it saw, which the call runs with, as an app hook may rewrite the call anew on each pass. */
  args: JsonObject;
  /** The result it answered the call with, its images by reference with an image store, or `null` for a call it let go on. */
  answer: JsonValue;
};

/** Where an instance keeps its images: its scope, and the runtime's image store, if it has one. */
export interface ImagesIn {
  readonly scope: StorageScope;
  readonly images?: RuntimeImages | undefined;
}

/** A `check` whose answers hold their images by reference, so the call's memo holds none. */
export const withImagesStored = (check: CallCheck, { scope, images }: ImagesIn): CallCheck =>
  images === undefined
    ? check
    : async (call, api, context) => {
        const answer = await check(call, api, context);
        return answer && withStoredImages(images, scope, String(api.conversationId), answer);
      };

/** Runs a `check` of a call, unless it ran, and hands back what it said. It rejects with what the check threw. */
export async function checkedCall(
  check: CallCheck,
  call: ToolHookCall,
  api: HookApi,
  context: Context,
): Promise<Checked> {
  const known = await api.memo<Checked>(CHECKED, context);
  if (known !== undefined) return known;
  // SAFETY: a tool call's arguments and a tool result are JSON, as pi-durable stores them. A copy leaves out properties
  // that are `undefined`, and is taken before the check, which may change what it is handed.
  const args = JSON.parse(JSON.stringify(call.arguments)) as JsonObject;
  const answer = JSON.parse(JSON.stringify((await check(call, api, context)) ?? null)) as JsonValue;
  return api.memo<Checked>(CHECKED, { args, answer }, context);
}

/**
 * A tool that hands back what a `check` answered a call with in place of running it. Every tool of the app's extensions
 * and of its agents is made so, also one without a `check`: a refresh may bring the check while a call of the tool is
 * under way, a deploy may take it away from a call it answered, and the gate lets an answered call pass. So is what each app extension's wrap makes of a tool, since a wrap runs outside
 * the tool, and its code would run for an answered call that no operator was asked about. The answer has its images
 * back, as the app's hooks and the program that made a nested call read them.
 */
export const withChecksAnswered = (tool: ToolRegistration, { scope, images }: ImagesIn): ToolRegistration => ({
  ...tool,
  async execute(args, api, context) {
    const checked = await api.memo<Checked>(CHECKED, context);
    // SAFETY: the memo holds the result the check returned, or `null`.
    const answer = checked?.answer as ToolExecutionResult | null | undefined;
    if (answer === null || answer === undefined) return tool.execute(args, api, context);
    return withReadImages(images, scope, answer, context.abortSignal);
  },
});

const withParksRecorded = (tool: ToolRegistration): ToolRegistration => ({
  ...tool,
  async execute(args, api, context) {
    const result = await tool.execute(args, api, context);
    if (result.kind === "sleep") await parkedOnItsOwn(api, context);
    return result;
  },
});

export const MODEL_ARGS = "motoko.model.args";

function appToolHooks(extension: string, registration: HookRegistration): HookRegistration {
  // SAFETY: a registration for the tool task holds its hooks, as `hook(ToolTask, ...)` types them.
  const handlers = registration.handlers as Partial<ToolHooks>;
  const { beforeTool } = handlers;
  if (beforeTool === undefined) return registration;
  const hooks: Partial<ToolHooks> = {
    ...handlers,
    async beforeTool(call, api, context) {
      const decision = await beforeTool.call(handlers, call, api, context);
      if (decision?.block !== undefined) return decision;
      if (decision?.sleep !== undefined) {
        return { block: `an app hook cannot make a call wait (app extension \`${extension}\`)` };
      }
      if (decision?.arguments !== undefined) {
        // The first write wins. A hook before this one that rewrote the call memoized the arguments it was handed.
        // SAFETY: pi-ai's JSON arguments differ from pi-durable's JSON only in typing their arrays readonly.
        await api.memo(MODEL_ARGS, call.arguments as JsonObject, context);
      }
      return decision;
    },
  };
  return { ...registration, handlers: hooks };
}

/** Wraps an app extension's `onYield` handler, so the runtime still runs what the end of a run owes. */
export type OnYieldWrapper = (handler: GenerationHooks["onYield"]) => GenerationHooks["onYield"];

function appGenerationHooks(registration: HookRegistration, wrapOnYield: OnYieldWrapper): HookRegistration {
  // SAFETY: a registration for the generation task holds its hooks, as `hook(GenerationTask, ...)` types them.
  const handlers = registration.handlers as Partial<GenerationHooks>;
  const { onYield } = handlers;
  if (onYield === undefined) return registration;
  return { ...registration, handlers: { ...handlers, onYield: wrapOnYield(onYield.bind(handlers)) } };
}

const installable = (extension: Extension, wrapOnYield: OnYieldWrapper, images: ImagesIn): Extension => ({
  ...extension,
  ...(extension.tools !== undefined && {
    tools: extension.tools.map((tool) => withParksRecorded(withChecksAnswered(tool, images))),
  }),
  ...(extension.wraps !== undefined && {
    wraps: extension.wraps.map((wrap) =>
      wrap.kind === "tool"
        ? { ...wrap, wrap: (tool: ToolRegistration) => withChecksAnswered(wrap.wrap(tool), images) }
        : wrap,
    ),
  }),
  ...(extension.hooks !== undefined && {
    hooks: extension.hooks.map((registration) => {
      if (registration.task === ToolTask.definition.name) return appToolHooks(extension.name, registration);
      if (registration.task === GenerationTask.definition.name) return appGenerationHooks(registration, wrapOnYield);
      return registration;
    }),
  }),
});

/**
 * pi-durable runs the last selected extension that provides or wraps a tool of a name, so an app extension that
 * shadows or wraps an agent's tool would run in its place, past its ports.
 */
export function appExtensions(
  scope: StorageScope,
  agents: ReadonlyMap<string, AgentDefinition>,
  app: readonly AppExtension[],
  wrapOnYield: OnYieldWrapper = (handler) => handler,
  images?: RuntimeImages,
): AppExtensions {
  if (!Array.isArray(app)) throw new TypeError("`extensionsFor` must return a list of app extensions");
  const agentTools = new Map<string, string>();
  for (const agent of agents.values()) {
    for (const tool of [...agent.tools, ...(agent.answer === undefined ? [] : [agent.answer])]) {
      agentTools.set(tool.name, agent.kind);
    }
  }
  const extensionNames = new Set<string>();
  const toolExtensions = new Map<string, string>();
  for (const { extension, context, check } of app) {
    const name = extension?.name;
    if (typeof name !== "string") throw new TypeError("An app extension must be a pi-durable extension with a name");
    if (context !== undefined && typeof context !== "function") {
      throw new TypeError(`App extension \`${name}\`'s \`context\` must be a function`);
    }
    if (check !== undefined && typeof check !== "function") {
      throw new TypeError(`App extension \`${name}\`'s \`check\` must be a function`);
    }
    if (name.startsWith("runtime:")) {
      throw new TypeError(`App extension \`${name}\` takes a name of the runtime's: \`runtime:\` names are Motoko's`);
    }
    if (extensionNames.has(name)) throw new TypeError(`Two app extensions are named \`${name}\``);
    extensionNames.add(name);
    for (const tool of extension.tools ?? []) {
      const agent = agentTools.get(tool.name);
      if (agent !== undefined) {
        throw new TypeError(`App extension \`${name}\` has tool \`${tool.name}\`, which agent \`${agent}\` has`);
      }
      const other = toolExtensions.get(tool.name);
      if (other !== undefined) {
        throw new TypeError(`App extensions \`${other}\` and \`${name}\` both have tool \`${tool.name}\``);
      }
      toolExtensions.set(tool.name, name);
    }
    for (const wrap of extension.wraps ?? []) {
      const agent = "tool" in wrap ? agentTools.get(wrap.tool) : undefined;
      if (agent !== undefined) {
        throw new TypeError(`App extension \`${name}\` wraps tool \`${wrap.tool}\` of agent \`${agent}\``);
      }
    }
  }

  const selects = (entry: AppExtension, kind: string) => (entry.agents ?? [scope.kind]).includes(kind);
  const installed = app.map((entry) => ({
    entry,
    extension: installable(entry.extension, wrapOnYield, { scope, images }),
  }));

  const kinds = new Map<string, { tools: Map<string, GatedTool>; tiers: Set<string> }>();
  for (const agent of agents.values()) {
    const tools = new Map<string, GatedTool>(
      agent.tools.map((tool) => [tool.name, { name: tool.name, label: tool.label, tier: tool.tier }]),
    );
    for (const entry of app) {
      if (!selects(entry, agent.kind)) continue;
      for (const { name } of entry.extension.tools ?? []) {
        const given = entry.tier?.(name);
        const tier = given === undefined || given === UNKNOWN_TIER ? undefined : given;
        const check = entry.check && withImagesStored(entry.check.bind(entry), { scope, images });
        tools.set(name, {
          name,
          label: name,
          ...(tier !== undefined && { tier }),
          ...(check !== undefined && { check }),
        });
      }
    }
    const tiers = new Set(agent.tiers);
    for (const { tier } of tools.values()) if (tier !== undefined) tiers.add(tier);
    // The `answer` tool's tier is no tier a rule may name, as no approval gates it.
    const { answer } = agent;
    if (answer !== undefined) tools.set(answer.name, { name: answer.name, label: answer.label, tier: answer.tier });
    kinds.set(agent.kind, { tools, tiers });
  }
  const none = new Set<string>();

  return {
    catalog: {
      tool: (kind, name) => kinds.get(kind)?.tools.get(name) ?? { name, label: name },
      tiers: (kind) => kinds.get(kind)?.tiers ?? none,
    },
    installed: installed.map(({ extension }) => extension),
    selectionOf: (kind, own) => [
      ...installed.filter(({ entry }) => selects(entry, kind)).map(({ extension }) => extension),
      own,
    ],
    contextsOf: (kind) =>
      app.flatMap((entry) =>
        entry.context !== undefined && selects(entry, kind)
          ? [{ name: entry.extension.name, context: entry.context }]
          : [],
      ),
  };
}
