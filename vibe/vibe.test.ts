import test from "node:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import assert from "node:assert/strict";
import type { AssistantMessage, Context, Message, Model, SimpleStreamOptions, ToolResultMessage } from "@oh-my-pi/pi-ai";
import { Flag, is } from "@oh-my-pi/pi-ai/error";
import type { LineTransport } from "./acp.ts";
import { VIBE_API } from "./host.ts";
import { McpBridge } from "./mcp-bridge.ts";
import { checkBudget, loadModels, modelInputs, VIBE_PROVIDER, VibeProvider, vibeThinking } from "./provider.ts";
import { inputBlocks, ledgerEntry, matchLedger, mcpTools, replayBlocks } from "./transcript.ts";

type Json = Record<string, unknown>;

class AgentError extends Error {
  constructor(readonly code: number, message: string, readonly data?: Json) {
    super(message);
  }
}

interface PromptCall {
  sessionId: string;
  text: string;
  agent: FakeAgent;
}

/** An in-process stand-in for vibe-acp, scripted per prompt. */
class FakeAgent {
  readonly received: { method: string; params: Json }[] = [];
  readonly prompts: string[] = [];
  sessions = 0;
  spawned = 0;
  closes = 0;
  mcpUrl = "";
  cancelled = false;
  #send: ((line: string) => void) | undefined;
  #pending = new Map<number, (value: Json) => void>();
  #next = 1000;
  #onCancel: (() => void) | undefined;

  constructor(readonly script: ((call: PromptCall) => Promise<Json>)[]) {}

  transport(): LineTransport {
    this.spawned++;
    const listeners: ((line: string) => void)[] = [];
    this.#send = line => queueMicrotask(() => listeners.forEach(listener => listener(line)));
    return {
      write: line => void this.#receive(JSON.parse(line) as Json),
      onLine: listener => listeners.push(listener),
      onClose: () => undefined,
      close: () => {
        this.closes++;
      },
    };
  }

  update(sessionId: string, update: Json): void {
    this.#send?.(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update } }));
  }

  ask(method: string, params: Json): Promise<Json> {
    const id = this.#next++;
    const { promise, resolve } = Promise.withResolvers<Json>();
    this.#pending.set(id, resolve);
    this.#send?.(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
    return promise;
  }

  async mcp(method: string, params: Json): Promise<Json> {
    const response = await fetch(this.mcpUrl, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
    return (await response.json() as { result: Json }).result;
  }

  /** Text, a usage report, then a permission request for an omp tool; resolves with the MCP result if approved. */
  async callTool(sessionId: string, id: string, tool: string, args: Json, usage: Json): Promise<Json | undefined> {
    this.update(sessionId, { sessionUpdate: "usage_update", used: num(usage.used), size: 400000, _meta: usage });
    this.update(sessionId, { sessionUpdate: "tool_call", toolCallId: id, title: `mcp_omp.${tool}`, kind: "other", status: "in_progress", rawInput: args, _meta: { tool_name: `mcp_omp.${tool}` } });
    const answer = await this.ask("session/request_permission", {
      sessionId,
      toolCall: { toolCallId: id },
      options: [{ optionId: "allow_once", kind: "allow_once" }, { optionId: "reject_once", kind: "reject_once" }],
    });
    const outcome = answer.outcome as Json;
    if (outcome.outcome !== "selected" || outcome.optionId !== "allow_once") return undefined;
    const result = await this.mcp("tools/call", { name: tool, arguments: args });
    this.update(sessionId, { sessionUpdate: "tool_call_update", toolCallId: id, status: "completed" });
    return result;
  }

  waitForCancel(): Promise<void> {
    if (this.cancelled) return Promise.resolve();
    return new Promise(resolve => {
      this.#onCancel = resolve;
    });
  }

  async #receive(message: Json): Promise<void> {
    const { id, method } = message;
    const params = (message.params ?? {}) as Json;
    if (typeof method !== "string") {
      this.#pending.get(id as number)?.((message.result ?? {}) as Json);
      this.#pending.delete(id as number);
      return;
    }
    this.received.push({ method, params });
    if (id === undefined) {
      if (method === "session/cancel") {
        this.cancelled = true;
        this.#onCancel?.();
      }
      return;
    }
    const reply = (body: Json) => this.#send?.(JSON.stringify({ jsonrpc: "2.0", id, ...body }));
    try {
      reply({ result: await this.#handle(method, params) });
    } catch (error) {
      const failure = error as AgentError;
      reply({ error: { code: failure.code ?? -32603, message: failure.message, data: failure.data } });
    }
  }

  async #handle(method: string, params: Json): Promise<Json> {
    switch (method) {
      case "initialize":
        return { protocolVersion: 1, agentCapabilities: { loadSession: true, mcpCapabilities: { http: true, sse: false } } };
      case "session/new": {
        this.sessions++;
        this.mcpUrl = String(((params.mcpServers as Json[])[0] ?? {}).url ?? "");
        return { sessionId: `vibe-${this.sessions}` };
      }
      case "session/set_config_option":
      case "session/close":
        return {};
      case "session/prompt": {
        const blocks = params.prompt as { type: string; text?: string }[];
        const text = blocks.map(block => block.text ?? `[${block.type}]`).join("\n");
        this.prompts.push(text);
        const step = this.script.shift();
        if (!step) throw new AgentError(-32603, "no scripted prompt left");
        return step({ sessionId: String(params.sessionId), text, agent: this });
      }
      default:
        throw new AgentError(-32601, `Method not found: ${method}`);
    }
  }
}

function num(value: unknown): number {
  return typeof value === "number" ? value : 0;
}

const MODEL = {
  id: "zai-glm-5-3-flash",
  name: "GLM 5.3 Flash (Vibe)",
  api: VIBE_API,
  provider: VIBE_PROVIDER,
  baseUrl: "acp://vibe-acp",
  reasoning: true,
  input: ["text"],
  cost: { input: 1.4, output: 4.4, cacheRead: 0.14, cacheWrite: 0 },
  contextWindow: 400_000,
  maxTokens: 32_768,
} as unknown as Model;

const TOOLS = [{ name: "read", description: "Read a file", parameters: { type: "object", properties: { path: { type: "string" } } } }] as unknown as NonNullable<Context["tools"]>;

function user(text: string, timestamp = 1): Message {
  return { role: "user", content: text, timestamp };
}

function toolResult(id: string, text: string): ToolResultMessage {
  return { role: "toolResult", toolCallId: id, toolName: "read", content: [{ type: "text", text }], isError: false, timestamp: 2 };
}

function harness(script: FakeAgent["script"], extra: Partial<ConstructorParameters<typeof VibeProvider>[0]> = {}) {
  const agent = new FakeAgent(script);
  const provider = new VibeProvider({
    notify: () => undefined,
    clientVersion: "test",
    launch: async () => ({ binary: "vibe-acp", env: {} }),
    transport: () => agent.transport(),
    ...extra,
  });
  const state = new Map();
  const run = (messages: Message[], options: Partial<SimpleStreamOptions> = {}): Promise<AssistantMessage> =>
    provider.streamSimple(MODEL, { systemPrompt: ["You are omp."], messages, tools: TOOLS }, {
      providerSessionState: state,
      sessionId: "session-1",
      cwd: process.cwd(),
      ...options,
    } as SimpleStreamOptions).result();
  return { agent, provider, state, run };
}

test("a plain turn streams text and Vibe's token usage", async () => {
  const { agent, run, state } = harness([async ({ sessionId, agent: a }) => {
    a.update(sessionId, { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "thinking" } });
    a.update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Hello" } });
    a.update(sessionId, { sessionUpdate: "usage_update", used: 6000, size: 400000, _meta: { promptTokens: 6000, completionTokens: 20, cachedTokens: 4000 } });
    return { stopReason: "end_turn" };
  }]);
  const message = await run([user("hi")]);
  assert.equal(message.stopReason, "stop");
  assert.deepEqual(message.content.map(part => part.type), ["thinking", "text"]);
  assert.equal((message.content[1] as { text: string }).text, "Hello");
  assert.deepEqual([message.usage.input, message.usage.cacheRead, message.usage.output, message.usage.contextTokens], [2000, 4000, 20, 6000]);
  // 2000 uncached input, 4000 cached and 20 output tokens at GLM's per-million prices.
  assert.deepEqual(
    [message.usage.cost.input, message.usage.cost.output, message.usage.cost.cacheRead, message.usage.cost.cacheWrite].map(value => Number(value.toFixed(9))),
    [0.0028, 0.000088, 0.00056, 0],
  );
  assert.equal(Number(message.usage.cost.total.toFixed(9)), 0.003448);
  assert.equal(agent.sessions, 1);
  assert.match(agent.prompts[0]!, /<host-instructions>[\s\S]*You are omp\.[\s\S]*<\/host-instructions>\nhi$/);
  const init = agent.received.find(entry => entry.method === "initialize")!;
  assert.deepEqual((init.params.clientInfo as Json).name, "omp-mistral");
  for (const host of state.values()) host.close();
});

test("an omp tool call parks Vibe's approval, and the next step delivers omp's result through MCP", async () => {
  let mcpResult = undefined as Json | undefined;
  const { agent, run, state } = harness([
    async ({ sessionId, agent: a }) => {
      a.update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Reading." } });
      mcpResult = await a.callTool(sessionId, "effect-1", "read", { path: "a.txt" }, { promptTokens: 100, completionTokens: 5, cachedTokens: 0, used: 105 });
      a.update(sessionId, { sessionUpdate: "usage_update", used: 220, size: 400000, _meta: { promptTokens: 300, completionTokens: 25, cachedTokens: 100 } });
      a.update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "It says hello." } });
      return { stopReason: "end_turn" };
    },
    async ({ sessionId, agent: a }) => {
      a.update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "You're welcome." } });
      return { stopReason: "end_turn" };
    },
  ]);
  const transcript: Message[] = [user("read a.txt")];
  const first = await run(transcript);
  assert.equal(first.stopReason, "toolUse");
  const call = first.content.find(part => part.type === "toolCall");
  assert.deepEqual(call && { id: call.id, name: call.name, arguments: call.arguments }, { id: "effect-1", name: "read", arguments: { path: "a.txt" } });
  assert.equal(first.usage.input, 100);
  assert.equal(mcpResult, undefined, "Vibe waits for approval while omp runs the tool");

  transcript.push(first, toolResult("effect-1", "hello"), user("(also check b.txt)", 3));
  const second = await run(transcript);
  assert.equal(second.stopReason, "stop");
  assert.equal((second.content.find(part => part.type === "text") as { text: string }).text, "It says hello.");
  assert.deepEqual([second.usage.input, second.usage.cacheRead, second.usage.output], [100, 100, 20]);
  const content = ((mcpResult as Json | undefined)?.content ?? []) as { text: string }[];
  assert.equal(content[0]?.text, "hello");
  assert.match(content[1]?.text ?? "", /<user-message-while-tool-ran>\n\(also check b\.txt\)/);

  transcript.push(second, user("thanks", 4));
  const third = await run(transcript);
  assert.equal(third.stopReason, "stop");
  assert.equal(agent.sessions, 1, "the same Vibe session continues");
  assert.equal(agent.prompts.at(-1), "thanks", "only the new input is sent");
  for (const host of state.values()) host.close();
});

test("a transcript that no longer extends the session replays into a fresh one", async () => {
  const reply = (text: string) => async ({ sessionId, agent: a }: PromptCall) => {
    a.update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
    return { stopReason: "end_turn" };
  };
  const { agent, run, state } = harness([reply("one"), reply("two")]);
  const first = await run([user("first question")]);
  await run([user("edited question"), first, user("follow-up", 5)]);
  assert.equal(agent.sessions, 2);
  assert.match(agent.prompts[1]!, /<conversation-history>[\s\S]*<user>\nedited question\n<\/user>[\s\S]*<\/conversation-history>\nfollow-up$/);
  for (const host of state.values()) host.close();
});

test("Vibe's usage limit becomes omp's usage-limit error with a retry hint until the reset", async () => {
  const resetAt = new Date(Date.now() + 5 * 86_400_000).toISOString();
  const { run, state } = harness([async () => {
    throw new AgentError(-31001, "You're out of Vibe allowance.", { reason: "usage_limit", resetAt });
  }]);
  const message = await run([user("hi")]);
  assert.equal(message.stopReason, "error");
  assert.match(message.errorMessage ?? "", /usage limit reached/i);
  assert.match(message.errorMessage ?? "", /retry-after-ms=\d+/);
  assert.ok(is(message.errorId, Flag.UsageLimit));
  for (const host of state.values()) host.close();
});

test("a rate limit stays a transient error, not a usage limit", async () => {
  const { run, state } = harness([async () => {
    throw new AgentError(-31001, "Rate limit exceeded.");
  }]);
  const message = await run([user("hi")]);
  assert.equal(message.stopReason, "error");
  assert.ok(!is(message.errorId, Flag.UsageLimit));
  for (const host of state.values()) host.close();
});

test("the reserve check refuses a new prompt before Vibe starts, and allows unknown budgets", async () => {
  const resetsAt = Date.now() + 86_400_000;
  const { agent, run } = harness([], {
    budget: { remaining: async () => ({ fraction: 0.05, resetsAt }), reservePct: async () => 10 },
  });
  const message = await run([user("hi")]);
  assert.equal(message.stopReason, "error");
  assert.ok(is(message.errorId, Flag.UsageLimit));
  assert.match(message.errorMessage ?? "", /5% of the monthly Vibe allowance left/);
  assert.equal(agent.spawned, 0);
  await checkBudget({ remaining: async () => undefined, reservePct: async () => 10 });
  await checkBudget({ remaining: async () => ({ fraction: 0.5 }), reservePct: async () => 10 });
  // Nowhere to fall back to: the API allowance is spent as well, so the reserve does not stop Vibe.
  await checkBudget({ remaining: async () => ({ fraction: 0.05, apiExhausted: true }), reservePct: async () => 10 });
  await assert.rejects(checkBudget({ remaining: async () => ({ fraction: 0.05, apiExhausted: false }), reservePct: async () => 10 }));
});

test("an abort cancels Vibe's turn and keeps the session for the next prompt", async () => {
  const controller = new AbortController();
  const { agent, run, state } = harness([
    async ({ sessionId, agent: a }) => {
      a.update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Working" } });
      setTimeout(() => controller.abort(), 10);
      await a.waitForCancel();
      return { stopReason: "cancelled" };
    },
    async () => ({ stopReason: "end_turn" }),
  ]);
  const message = await run([user("long task")], { signal: controller.signal });
  assert.equal(message.stopReason, "aborted");
  assert.ok(agent.cancelled);
  await run([user("long task"), user("never mind", 2)]);
  assert.equal(agent.sessions, 1);
  assert.equal(agent.prompts.at(-1), "never mind");
  for (const host of state.values()) host.close();
});

test("a request without session state uses a throwaway host", async () => {
  const { agent, provider } = harness([async ({ sessionId, agent: a }) => {
    a.update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Title" } });
    return { stopReason: "end_turn" };
  }]);
  const message = await provider.streamSimple(MODEL, { messages: [user("name this")] }).result();
  assert.equal(message.stopReason, "stop");
  assert.equal(agent.spawned, 1);
});

/** An environment with no Vibe catalog: the built-in model list. */
const NO_CATALOG = { OMP_MISTRAL_VIBE_DIR: "/nonexistent/omp-mistral", VIBE_HOME: "/nonexistent/vibe" };

test("audio and video parts reach Vibe as a note, never as an image", () => {
  const blocks = inputBlocks({
    role: "user",
    content: [
      { type: "text", text: "look" },
      { type: "audio", data: "AAAA", mimeType: "audio/wav" },
      { type: "video", videoId: "v1", sourcePath: "/tmp/v.mp4", mimeType: "video/mp4" },
      { type: "image", data: "QQ==", mimeType: "image/png" },
    ],
    timestamp: 1,
  });
  assert.deepEqual(blocks, [
    { type: "text", text: "look" },
    { type: "text", text: "[audio omitted]" },
    { type: "text", text: "[video omitted]" },
    { type: "image", data: "QQ==", mimeType: "image/png" },
  ]);
  assert.notDeepEqual(
    ledgerEntry({ role: "user", content: [{ type: "audio", data: "AAAA", mimeType: "audio/wav" }], timestamp: 1 }),
    ledgerEntry({ role: "user", content: [{ type: "audio", data: "BBBB", mimeType: "audio/wav" }], timestamp: 1 }),
  );
});

test("a prewarmed vibe-acp is taken by the first host for the same directory", async () => {
  const { agent, provider, run, state } = harness([async ({ sessionId, agent: a }) => {
    a.update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Hi" } });
    return { stopReason: "end_turn" };
  }]);
  await provider.prewarm(process.cwd());
  await provider.prewarm(process.cwd());
  assert.equal(agent.spawned, 1);
  const message = await run([user("hi")]);
  assert.equal(message.stopReason, "stop");
  assert.equal(agent.spawned, 1);
  for (const host of state.values()) host.close();
  provider.close();
});

test("a prewarmed vibe-acp for another directory is not used, and stops with the provider", async () => {
  const { agent, provider, run, state } = harness([async ({ sessionId, agent: a }) => {
    a.update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Hi" } });
    return { stopReason: "end_turn" };
  }]);
  await provider.prewarm("/somewhere/else");
  const message = await run([user("hi")]);
  assert.equal(message.stopReason, "stop");
  assert.equal(agent.spawned, 2);
  provider.close();
  assert.equal(agent.closes, 1);
  for (const host of state.values()) host.close();
});

test("thinking maps omp efforts to the nearest level the Vibe model offers", () => {
  const models = loadModels(NO_CATALOG);
  assert.equal(vibeThinking(models, "mistral-large-4-0", { reasoning: "medium" as never }), "medium");
  assert.equal(vibeThinking(models, "zai-glm-5-3", { reasoning: "medium" as never }), "low");
  assert.equal(vibeThinking(models, "zai-glm-5-3", { reasoning: "xhigh" as never }), "high");
  assert.equal(vibeThinking(models, "zai-glm-5-3", { reasoning: "max" as never }), "max");
  assert.equal(vibeThinking(models, "deepseek-v4-1-flash-1017", { disableReasoning: true }), "none");
  assert.equal(vibeThinking(models, "zai-glm-5-3", undefined), undefined);
});

test("models take their window, reasoning levels and vision from Vibe's own catalog, and fall back to the built-in list", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-mistral-catalog-"));
  const userHome = path.join(root, "user-vibe");
  await fs.mkdir(userHome);
  const env = { OMP_MISTRAL_VIBE_DIR: path.join(root, "state"), VIBE_HOME: userHome };
  const row = (id: string, extra: Json = {}) => ({
    id, label: id, aliases: [], max_context_length: 262_144,
    parameters: { reasoning: ["low", "high"] },
    capabilities: { completion_chat: true, function_calling: true, vision: true },
    ...extra,
  });
  const catalog = (at: number, models: Json[]) => JSON.stringify({ hash: { stored_at_timestamp: at, payload: { models } } });
  try {
    assert.deepEqual(modelInputs(loadModels(env)).map(model => [model.id, model.contextWindow]),
      [["mistral-large-4-0", 1_048_576], ["zai-glm-5-3", 1_048_576], ["zai-glm-5-3-flash", 1_048_576], ["deepseek-v4-1-flash-1017", 1_048_576]]);

    await fs.writeFile(path.join(userHome, "model_catalog_cache.json"), catalog(1, [row("stale")]));
    await fs.mkdir(path.join(root, "state", "home"), { recursive: true });
    await fs.writeFile(path.join(root, "state", "home", "model_catalog_cache.json"), catalog(2, [
      row("zai-glm-5-3-flash", { label: "GLM 5.3 Flash (Mistral Hosted)", max_context_length: 1_048_576, parameters: { reasoning: ["low", "high", "max"] } }),
      // A plan variant that aliases another listed model is that model, not a second one.
      row("zai-glm-5-3-flash-vibe-free", { aliases: ["zai-glm-5-3-flash"] }),
      row("mistral-medium-latest", { label: "Mistral Medium 3.5", parameters: { reasoning: ["none", "high"] } }),
      row("text-only", { parameters: { reasoning: [] }, capabilities: { completion_chat: true, function_calling: true, vision: false } }),
      row("no-tools", { capabilities: { completion_chat: true, function_calling: false, vision: false } }),
      row("no-window", { max_context_length: null }),
    ]));
    const offered = loadModels(env);
    const models = modelInputs(offered);
    assert.deepEqual(models.map(model => [model.id, model.name, model.contextWindow, model.reasoning, model.input.join("+")]), [
      ["zai-glm-5-3-flash", "GLM 5.3 Flash (Vibe)", 1_048_576, true, "text+image"],
      ["mistral-medium-latest", "Mistral Medium 3.5 (Vibe)", 262_144, true, "text+image"],
      ["text-only", "text-only (Vibe)", 262_144, false, "text"],
    ]);
    assert.equal(models[0].maxTokens, 131_072);
    assert.equal(models[1].maxTokens, 262_144);
    // A catalog model the API does not list keeps a conservative default output limit.
    assert.equal(models[2].maxTokens, 32_768);
    assert.deepEqual(models.map(model => model.cost), [
      { input: 0.15, output: 0.5, cacheRead: 0.03, cacheWrite: 0 },
      { input: 1.5, output: 7.5, cacheRead: 0.15, cacheWrite: 0 },
      { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    ]);
    assert.equal(vibeThinking(offered, "mistral-medium-latest", { disableReasoning: true }), "none");
    assert.equal(vibeThinking(offered, "mistral-medium-latest", { reasoning: "low" as never }), "high");
    assert.equal(vibeThinking(offered, "text-only", { reasoning: "high" as never }), undefined);

    await fs.writeFile(path.join(root, "state", "home", "model_catalog_cache.json"), "not json");
    assert.deepEqual(loadModels(env).map(model => model.id), ["stale"]);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("tool names become identifiers for Vibe's code mode and map back", () => {
  const { defs, byWire } = mcpTools([
    { name: "read", description: "", parameters: {} },
    { name: "web-search", description: "", parameters: {} },
    { name: "web_search", description: "", parameters: {} },
    { name: "2fa", description: "", parameters: {} },
  ] as unknown as NonNullable<Context["tools"]>);
  assert.deepEqual(defs.map(def => def.name), ["read", "web_search", "web_search_2", "t_2fa"]);
  assert.equal(byWire.get("web_search"), "web-search");
  assert.equal(byWire.get("web_search_2"), "web_search");
});

test("the ledger ignores pruned tool output and rewritten assistant text", () => {
  const assistant = { role: "assistant", content: [{ type: "text", text: "a" }, { type: "toolCall", id: "c1", name: "read", arguments: { path: "x" } }] } as unknown as Message;
  const ledger = [user("q"), assistant, toolResult("c1", "long output")].map(ledgerEntry);
  const rewritten = { ...assistant, content: [{ type: "text", text: "a (edited)" }, { type: "toolCall", id: "c1", name: "read", arguments: {} }] } as unknown as Message;
  const pruned = { ...toolResult("c1", "[pruned]") };
  assert.deepEqual(matchLedger([user("q"), rewritten, pruned, user("next")], ledger), [user("next")]);
  assert.equal(matchLedger([user("other"), rewritten, pruned], ledger), undefined);
});

test("a replay of a transcript cut mid-tool-loop asks Vibe to continue", () => {
  const last = replayBlocks("", [user("q"), toolResult("c1", "out")]).at(-1);
  assert.equal(last?.type === "text" ? last.text : undefined, "Continue from where the conversation left off.");
});

test("the MCP bridge serves only known routes on loopback", async () => {
  const bridge = await McpBridge.start();
  const route = bridge.add({ tools: () => [], call: async () => ({ content: [], isError: false }) });
  assert.match(route.url, /^http:\/\/127\.0\.0\.1:\d+\/mcp\/[0-9a-f]{48}$/);
  const post = (url: string) => fetch(url, { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) });
  assert.equal((await post(route.url)).status, 200);
  assert.equal((await post(route.url.replace(/[0-9a-f]{48}$/, "0".repeat(48)))).status, 404);
  route.remove();
  assert.equal((await post(route.url)).status, 404);
  bridge.close();
});

test("the managed Vibe home keeps Vibe's own additions, restores missing settings, and drops VIBE_* overrides", async () => {
  const fs = await import("node:fs/promises");
  const os = await import("node:os");
  const path = await import("node:path");
  const { prepareLaunch, MANAGED_CONFIG } = await import("./setup.ts");
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-mistral-vibe-"));
  const userHome = path.join(root, "user-vibe");
  await fs.mkdir(userHome);
  await fs.writeFile(path.join(userHome, "auth_mechanism.json"), "{\"mechanism\":\"api_key\"}");
  await fs.writeFile(path.join(userHome, ".env"), "MISTRAL_API_KEY=secret\n");
  const env = { OMP_MISTRAL_VIBE_DIR: path.join(root, "state"), VIBE_HOME: userHome, VIBE_ACTIVE_MODEL: "x", PATH: "/usr/bin" };
  try {
    const launch = await prepareLaunch("/bin/vibe-acp", env);
    const home = path.join(root, "state", "home");
    assert.equal(launch.env.VIBE_HOME, home);
    assert.equal(launch.env.VIBE_ACTIVE_MODEL, undefined);
    assert.equal(launch.env.PATH, "/usr/bin");
    assert.equal(await fs.readFile(path.join(home, "config.toml"), "utf8"), MANAGED_CONFIG);
    assert.equal(await fs.readFile(path.join(home, "auth_mechanism.json"), "utf8"), "{\"mechanism\":\"api_key\"}");
    assert.equal(await fs.readlink(path.join(home, ".env")), path.join(userHome, ".env"));
    const withVibe = `${MANAGED_CONFIG}active_model = "zai-glm-5-3-flash"\n`;
    await fs.writeFile(path.join(home, "config.toml"), withVibe);
    await prepareLaunch("/bin/vibe-acp", env);
    assert.equal(await fs.readFile(path.join(home, "config.toml"), "utf8"), withVibe);
    await fs.writeFile(path.join(home, "config.toml"), "default_approval_policy = \"auto-approve\"\n");
    await prepareLaunch("/bin/vibe-acp", env);
    assert.equal(await fs.readFile(path.join(home, "config.toml"), "utf8"), MANAGED_CONFIG);
    await fs.rm(path.join(userHome, ".env"));
    await prepareLaunch("/bin/vibe-acp", env);
    await assert.rejects(fs.lstat(path.join(home, ".env")));
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("a side turn's release leaves the main session's turn running; only its own session closes the host", async () => {
  const { promise: started, resolve: start } = Promise.withResolvers<void>();
  const { promise: released, resolve: release } = Promise.withResolvers<void>();
  const { run, state } = harness([
    async ({ sessionId, agent: a }) => {
      start();
      await released;
      a.update(sessionId, { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Done" } });
      return { stopReason: "end_turn" };
    },
  ]);
  const pending = run([user("long task")]);
  await started;
  // What omp does after every side turn (a subagent's completion probe, /btw): release the side session on every state.
  for (const host of state.values()) host.releaseSession("session-1:side:7");
  release();
  const message = await pending;
  assert.equal(message.stopReason, "stop", message.errorMessage);
  assert.deepEqual(message.content, [{ type: "text", text: "Done" }]);
  const [host] = [...state.values()];
  assert.equal(host.closed, false);
  host.releaseSession("session-1");
  assert.equal(host.closed, true);
});

test("Vibe's own layout of the managed settings is kept, and parallel launches never collide on the config file", async () => {
  const { prepareLaunch, MANAGED_CONFIG, topLevelSettings } = await import("./setup.ts");
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "omp-mistral-vibe-"));
  const env = { OMP_MISTRAL_VIBE_DIR: path.join(root, "state"), VIBE_HOME: path.join(root, "no-user-vibe"), PATH: "/usr/bin" };
  const file = path.join(root, "state", "home", "config.toml");
  const launchAll = (count: number) => Promise.all(Array.from({ length: count }, () => prepareLaunch("/bin/vibe-acp", env)));
  try {
    // Parallel subagents in one omp process: each launch writes through its own temp file.
    await launchAll(8);
    assert.equal(await fs.readFile(file, "utf8"), MANAGED_CONFIG);
    assert.deepEqual((await fs.readdir(path.dirname(file))).filter(name => name.endsWith(".tmp")), []);
    // What Vibe writes back: one array item per line, plus its own model lines. Not a change.
    const vibeLayout = 'default_approval_policy = "ask"\nenabled_tools = [\n    "omp_*",\n]\nenable_connectors = false\nenable_subagents = false\nenable_background_processes = false\nactive_model = "deepseek-v4-1-flash-1017"\n\n[[models]]\nthinking = "none"\nalias = "deepseek-v4-1-flash-1017"\n';
    await fs.writeFile(file, vibeLayout);
    await launchAll(4);
    assert.equal(await fs.readFile(file, "utf8"), vibeLayout);
    // A managed setting that really changed, in the same layout, is still restored.
    await fs.writeFile(file, vibeLayout.replace('"omp_*",', '"omp_*",\n    "bash",'));
    await launchAll(1);
    assert.equal(await fs.readFile(file, "utf8"), MANAGED_CONFIG);
    assert.deepEqual(
      topLevelSettings('a = [ "x # y" , ] # note\nb = "two words"\n[table]\nc = 1\n'),
      new Map([["a", '["x # y"]'], ["b", '"two words"']]),
    );
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});
