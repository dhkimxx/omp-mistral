/**
 * The `mistral-vibe` omp provider: Vibe's models through the official vibe-acp,
 * billed to the Vibe allowance. Before a new prompt it checks the cached Vibe
 * budget against omp's reserve margin and answers with a usage-limit error when the
 * allowance is (nearly) spent, so omp's fallback chain moves to `mistral/*` API
 * models and returns after the monthly reset.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { type AssistantMessageEventStream, type Context, createAssistantMessageEventStream, type Model, type SimpleStreamOptions } from "@oh-my-pi/pi-ai";
import { ProviderHttpError } from "@oh-my-pi/pi-ai/error";
import type { ProviderConfigInput } from "@oh-my-pi/pi-coding-agent";
import { AcpRequestError, type LineTransport, spawnTransport } from "./acp.ts";
import { VIBE_API, VibeHost, type VibeHostOptions, type VibeLaunch } from "./host.ts";
import { McpBridge } from "./mcp-bridge.ts";
import { findVibeAcp, installDisabled, installVibe, prepareLaunch, type SetupNotifier, stateDir, userVibeHome } from "./setup.ts";

export const VIBE_PROVIDER = "mistral-vibe";
const SESSION_KEY = `${VIBE_PROVIDER}:`;
const DEFAULT_MAX_TOKENS = 32_768;
/** How long a prewarmed vibe-acp waits for its first prompt before it stops. */
const SPARE_MS = 3 * 60_000;
const EFFORT_ORDER = ["minimal", "low", "medium", "high", "xhigh", "max"] as const;

export interface VibeModel {
  id: string;
  name: string;
  /** Thinking levels the model offers in Vibe, least to most. */
  thinking: readonly string[];
  /** Vibe's value for reasoning off, when the model has one. */
  off?: string;
  image: boolean;
  /** The model's own context window, as the `mistral/*` API rows of the same model report it. */
  contextWindow: number;
  maxTokens: number;
}

/** The models vibe-acp offers on a Vibe plan (its `model` session option); used until Vibe's own catalog has been read. */
const VIBE_MODELS: readonly VibeModel[] = [
  { id: "mistral-large-4-0", name: "Mistral Large 4 (Vibe)", thinking: ["low", "medium", "high"], image: true, contextWindow: 1_048_576, maxTokens: 262_144 },
  { id: "zai-glm-5-3", name: "GLM 5.3 (Vibe)", thinking: ["low", "high", "max"], image: false, contextWindow: 1_048_576, maxTokens: 131_072 },
  { id: "zai-glm-5-3-flash", name: "GLM 5.3 Flash (Vibe)", thinking: ["low", "high", "max"], image: true, contextWindow: 1_048_576, maxTokens: 131_072 },
  { id: "deepseek-v4-1-flash-1017", name: "DeepSeek V4.1 Flash (Vibe)", thinking: ["low", "high", "max"], off: "none", image: true, contextWindow: 1_048_576, maxTokens: 128_000 },
];

/** Output limits of the `mistral/*` API row of each model; a catalog model without an entry gets {@link DEFAULT_MAX_TOKENS}. */
const MAX_OUTPUT: Readonly<Record<string, number>> = {
  ...Object.fromEntries(VIBE_MODELS.map(model => [model.id, model.maxTokens])),
  "mistral-medium-latest": 262_144,
  "mistral-5-0-flash": 256_000,
  "mistral-5-0-nano": 256_000,
};

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

/**
 * The models in the freshest `model_catalog_cache.json` Vibe wrote, in the plugin's Vibe home or the
 * user's. Vibe caches the roster of the signed-in account's plan, with each model's context window,
 * reasoning levels and vision support, so reading it keeps the list and its numbers equal to what
 * Vibe itself offers. Undefined when no usable catalog exists.
 */
function readVibeCatalog(env: NodeJS.ProcessEnv): VibeModel[] | undefined {
  let freshest: { at: number; models: unknown[] } | undefined;
  for (const home of [path.join(stateDir(env), "home"), userVibeHome(env)]) {
    let cache: Record<string, unknown>;
    try {
      cache = record(JSON.parse(fs.readFileSync(path.join(home, "model_catalog_cache.json"), "utf8")));
    } catch {
      continue;
    }
    for (const entry of Object.values(cache)) {
      const { stored_at_timestamp: at, payload } = record(entry);
      const models = record(payload).models;
      if (typeof at === "number" && Array.isArray(models) && (!freshest || at > freshest.at)) freshest = { at, models };
    }
  }
  if (!freshest) return undefined;
  const rows = freshest.models.map(record).filter(row => typeof row.id === "string" && row.id);
  // An id outranks an alias: a plan-specific variant that aliases another listed model's id is that model.
  const ids = new Set(rows.map(row => row.id as string));
  const models: VibeModel[] = [];
  for (const row of rows) {
    const id = row.id as string;
    const aliases = Array.isArray(row.aliases) ? row.aliases : [];
    if (aliases.some(alias => alias !== id && ids.has(alias as string))) continue;
    const capabilities = record(row.capabilities);
    const window = row.max_context_length;
    if (capabilities.completion_chat !== true || capabilities.function_calling !== true) continue;
    if (typeof window !== "number" || !Number.isFinite(window) || window <= 0) continue;
    const levels = Array.isArray(record(row.parameters).reasoning) ? record(row.parameters).reasoning as unknown[] : [];
    const label = typeof row.label === "string" && row.label.trim() ? row.label.trim().replace(/\s*\(Mistral Hosted\)$/i, "") : id;
    const off = levels.includes("none") ? "none" : undefined;
    models.push({
      id,
      name: `${label} (Vibe)`,
      thinking: levels.filter((level): level is string => typeof level === "string" && level !== "none"),
      ...(off ? { off } : {}),
      image: capabilities.vision === true,
      contextWindow: Math.floor(window),
      maxTokens: MAX_OUTPUT[id] ?? Math.min(DEFAULT_MAX_TOKENS, Math.floor(window)),
    });
  }
  return models.length ? models : undefined;
}

/**
 * USD per million tokens of the `mistral/*` API row of the same model. Vibe bills a monthly allowance,
 * not tokens, so these are the equivalent API prices: they make omp's session cost and `/stats` mean
 * something, and they match what the model shows under `mistral/*`. A model without an entry stays unpriced.
 */
const PRICES: Readonly<Record<string, { input: number; output: number; cacheRead: number }>> = {
  "mistral-large-4-0": { input: 0.68, output: 2.09, cacheRead: 0.07 },
  "mistral-medium-latest": { input: 1.5, output: 7.5, cacheRead: 0.15 },
  "deepseek-v4-1-flash-1017": { input: 0.3, output: 1.2, cacheRead: 0.007 },
  "mistral-5-0-flash": { input: 0.21, output: 0.6, cacheRead: 0.025 },
  "mistral-5-0-nano": { input: 0.105, output: 0.3, cacheRead: 0.0125 },
  "zai-glm-5-3": { input: 1.4, output: 4.4, cacheRead: 0.14 },
  "zai-glm-5-3-flash": { input: 0.15, output: 0.5, cacheRead: 0.03 },
};
const NO_PRICE = { input: 0, output: 0, cacheRead: 0 };

type ModelInput = NonNullable<ProviderConfigInput["models"]>[number];

/** The models to offer: Vibe's own catalog when it has been written, else the built-in list. */
export function loadModels(env: NodeJS.ProcessEnv = process.env): readonly VibeModel[] {
  return readVibeCatalog(env) ?? VIBE_MODELS;
}

export function modelInputs(models: readonly VibeModel[]): ModelInput[] {
  return models.map(model => ({
    id: model.id,
    name: model.name,
    api: VIBE_API,
    reasoning: model.thinking.length > 0,
    ...(model.thinking.length > 0 ? { thinking: { mode: "effort", efforts: model.thinking } as unknown as NonNullable<ModelInput["thinking"]> } : {}),
    input: model.image ? ["text", "image"] : ["text"],
    supportsTools: true,
    cost: { ...(PRICES[model.id] ?? NO_PRICE), cacheWrite: 0 },
    contextWindow: model.contextWindow,
    maxTokens: model.maxTokens,
  }));
}

/** The Vibe thinking value nearest to omp's effort; undefined keeps Vibe's default. */
export function vibeThinking(models: readonly VibeModel[], modelId: string, options: Pick<SimpleStreamOptions, "reasoning" | "disableReasoning"> | undefined): string | undefined {
  const model = models.find(candidate => candidate.id === modelId);
  if (!model) return undefined;
  if (options?.disableReasoning) return model.off ?? model.thinking[0];
  const wanted = options?.reasoning as string | undefined;
  if (!wanted || !model.thinking.length) return undefined;
  if (model.thinking.includes(wanted)) return wanted;
  const rank = EFFORT_ORDER.indexOf(wanted as (typeof EFFORT_ORDER)[number]);
  if (rank < 0) return undefined;
  let best = model.thinking[0];
  let distance = Number.POSITIVE_INFINITY;
  for (const value of model.thinking) {
    const gap = Math.abs(EFFORT_ORDER.indexOf(value as (typeof EFFORT_ORDER)[number]) - rank);
    if (gap < distance) {
      best = value;
      distance = gap;
    }
  }
  return best;
}

/** The Vibe budget as the usage cache last saw it. */
export interface VibeBudget {
  /** Remaining fraction of the monthly Vibe allowance, or undefined when unknown. */
  remaining(): Promise<{ fraction: number; resetsAt?: number; apiExhausted?: boolean } | undefined>;
  /** omp's reserve margin in percent (retry.usageReservePct). */
  reservePct(): Promise<number>;
}

/** A usage-limit error omp's fallback recognises; the hint suppresses Vibe until the reset. */
function exhaustedError(message: string, resetsAt: number | undefined, now = Date.now()): ProviderHttpError {
  const hint = resetsAt !== undefined && resetsAt > now ? ` retry-after-ms=${Math.ceil(resetsAt - now)}` : "";
  return new ProviderHttpError(`${message}${hint}`, 429);
}

export async function checkBudget(budget: VibeBudget | undefined): Promise<void> {
  if (!budget) return;
  const state = await budget.remaining();
  // The reserve exists to move to the API before Vibe refuses; with no API allowance left that move only
  // trades Vibe for a refusal, so Vibe runs until it refuses by itself.
  if (!state || state.apiExhausted) return;
  const reserve = await budget.reservePct();
  const left = state.fraction * 100;
  if (left > reserve) return;
  throw exhaustedError(
    `Mistral Vibe usage limit reached: ${Math.max(0, Math.round(left))}% of the monthly Vibe allowance left, at or below the ${reserve}% reserve (retry.usageReservePct).`,
    state.resetsAt,
  );
}

/** Vibe's own usage-limit error, with its reset date turned into omp's retry hint. */
function withResetHint(error: unknown): unknown {
  if (!(error instanceof AcpRequestError) || error.code !== -31001) return error;
  const data = error.data && typeof error.data === "object" ? error.data as Record<string, unknown> : {};
  if (data.reason !== "usage_limit") return error;
  const reset = typeof data.resetAt === "string" ? Date.parse(data.resetAt) : Number.NaN;
  return exhaustedError(`Mistral Vibe usage limit reached. ${error.message}`, Number.isFinite(reset) ? reset : undefined);
}

interface VibeProviderOptions {
  notify: SetupNotifier;
  /** The models offered (see {@link loadModels}); thinking levels resolve against them. */
  models?: readonly VibeModel[];
  budget?: VibeBudget;
  clientVersion: string;
  /** Test seams. */
  launch?: VibeHostOptions["launch"];
  transport?: VibeHostOptions["transport"];
}

interface Spare {
  transport: LineTransport;
  cwd: string;
  timer: NodeJS.Timeout;
}

export class VibeProvider {
  readonly #options: VibeProviderOptions;
  readonly #models: readonly VibeModel[];
  #spare: Spare | undefined;
  #prewarming = false;
  #binary: string | undefined;
  #installing: Promise<string | undefined> | undefined;
  #installFailed = false;
  #bridge: Promise<McpBridge> | undefined;

  constructor(options: VibeProviderOptions) {
    this.#options = options;
    this.#models = options.models ?? VIBE_MODELS;
  }

  /** Find vibe-acp, installing it once in the background when it is missing. */
  async ensureInstalled(): Promise<string | undefined> {
    if (this.#binary) return this.#binary;
    const found = await findVibeAcp();
    if (found) return this.#binary = found;
    if (this.#installFailed || installDisabled()) return undefined;
    this.#installing ??= installVibe(this.#options.notify).then(binary => {
      this.#installing = undefined;
      if (binary) this.#binary = binary;
      else this.#installFailed = true;
      return binary;
    });
    return this.#installing;
  }

  async #launch(): Promise<VibeLaunch> {
    const binary = await this.ensureInstalled();
    if (!binary) {
      throw new Error("Mistral Vibe (vibe-acp) is not installed. Run `uv tool install mistral-vibe`, then sign in once with `vibe`.");
    }
    return prepareLaunch(binary);
  }

  /**
   * Start vibe-acp before the first prompt, so its start-up (about 1.5 s) overlaps whatever the user does
   * first. The next host for the same `cwd` takes it; unused, it stops after {@link SPARE_MS}.
   */
  async prewarm(cwd: string): Promise<void> {
    if (this.#spare || this.#prewarming) return;
    this.#prewarming = true;
    try {
      const launch = await (this.#options.launch ?? (() => this.#launch()))();
      const transport = this.#options.transport ? this.#options.transport(launch, cwd) : spawnTransport(launch.binary, { cwd, env: launch.env });
      const spare: Spare = { transport, cwd, timer: setTimeout(() => this.#dropSpare(spare), SPARE_MS) };
      spare.timer.unref?.();
      transport.onClose(() => {
        clearTimeout(spare.timer);
        if (this.#spare === spare) this.#spare = undefined;
      });
      this.#spare = spare;
    } catch {
      // Not installed or not launchable: the first prompt reports why.
    } finally {
      this.#prewarming = false;
    }
  }

  #dropSpare(spare: Spare): void {
    clearTimeout(spare.timer);
    if (this.#spare === spare) this.#spare = undefined;
    spare.transport.close();
  }

  #takeSpare(cwd: string): LineTransport | undefined {
    const spare = this.#spare;
    if (!spare || spare.cwd !== cwd) return undefined;
    this.#spare = undefined;
    clearTimeout(spare.timer);
    return spare.transport;
  }

  #bridgeFor(): Promise<McpBridge> {
    this.#bridge ??= McpBridge.start().catch(error => {
      this.#bridge = undefined;
      throw error;
    });
    return this.#bridge;
  }

  #host(ephemeral: boolean, sessionId?: string): VibeHost {
    return new VibeHost({
      launch: this.#options.launch ?? (() => this.#launch()),
      bridge: () => this.#bridgeFor(),
      thinking: (modelId, options) => vibeThinking(this.#models, modelId, options),
      clientVersion: this.#options.clientVersion,
      ...(this.#options.transport ? { transport: this.#options.transport } : {}),
      spare: cwd => this.#takeSpare(cwd),
      beforePrompt: () => checkBudget(this.#options.budget),
      mapError: withResetHint,
      ephemeral,
      ...(sessionId === undefined ? {} : { sessionId }),
    });
  }

  streamSimple(model: Model, context: Context, options?: SimpleStreamOptions): AssistantMessageEventStream {
    const stream = createAssistantMessageEventStream();
    const state = options?.providerSessionState;
    const sessionId = options?.sessionId;
    let host: VibeHost;
    if (state && sessionId) {
      const key = `${SESSION_KEY}${sessionId}`;
      const existing = state.get(key);
      if (existing instanceof VibeHost && !existing.closed) host = existing;
      else {
        host = this.#host(false, sessionId);
        state.set(key, host);
      }
    } else {
      host = this.#host(true);
    }
    host.stream(model, context, options, stream);
    return stream;
  }

  close(): void {
    if (this.#spare) this.#dropSpare(this.#spare);
    void this.#bridge?.then(bridge => bridge.close(), () => undefined);
    this.#bridge = undefined;
  }
}
