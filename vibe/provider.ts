/**
 * The `mistral-vibe` omp provider: Vibe's models through the official vibe-acp,
 * billed to the Vibe allowance. Before a new prompt it checks the cached Vibe
 * budget against omp's reserve margin and answers with a usage-limit error when the
 * allowance is (nearly) spent, so omp's fallback chain moves to `mistral/*` API
 * models and returns after the monthly reset.
 */
import { type AssistantMessageEventStream, type Context, createAssistantMessageEventStream, type Model, type SimpleStreamOptions } from "@oh-my-pi/pi-ai";
import { ProviderHttpError } from "@oh-my-pi/pi-ai/error";
import type { ProviderConfigInput } from "@oh-my-pi/pi-coding-agent";
import { AcpRequestError } from "./acp.ts";
import { VIBE_API, VibeHost, type VibeHostOptions, type VibeLaunch } from "./host.ts";
import { McpBridge } from "./mcp-bridge.ts";
import { findVibeAcp, installDisabled, installVibe, prepareLaunch, type SetupNotifier } from "./setup.ts";

export const VIBE_PROVIDER = "mistral-vibe";
const SESSION_KEY = `${VIBE_PROVIDER}:`;
/** Vibe reports this as the session's context size: its auto-compaction threshold. */
const CONTEXT_WINDOW = 400_000;
const MAX_TOKENS = 32_768;
const EFFORT_ORDER = ["minimal", "low", "medium", "high", "xhigh", "max"] as const;

interface VibeModel {
  id: string;
  name: string;
  /** Thinking levels the model offers in Vibe, least to most. */
  thinking: readonly string[];
  /** Vibe's value for reasoning off, when the model has one. */
  off?: string;
  image: boolean;
}

/** The models vibe-acp offers on a Vibe plan (its `model` session option). */
export const VIBE_MODELS: readonly VibeModel[] = [
  { id: "mistral-large-4-0", name: "Mistral Large 4 (Vibe)", thinking: ["low", "medium", "high"], image: true },
  { id: "zai-glm-5-3", name: "GLM 5.3 (Vibe)", thinking: ["low", "high", "max"], image: false },
  { id: "zai-glm-5-3-flash", name: "GLM 5.3 Flash (Vibe)", thinking: ["low", "high", "max"], image: true },
  { id: "deepseek-v4-1-flash-1017", name: "DeepSeek V4.1 Flash (Vibe)", thinking: ["low", "high", "max"], off: "none", image: true },
];

type ModelInput = NonNullable<ProviderConfigInput["models"]>[number];

export function modelInputs(): ModelInput[] {
  return VIBE_MODELS.map(model => ({
    id: model.id,
    name: model.name,
    api: VIBE_API,
    reasoning: true,
    thinking: { mode: "effort", efforts: model.thinking } as unknown as NonNullable<ModelInput["thinking"]>,
    input: model.image ? ["text", "image"] : ["text"],
    supportsTools: true,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: CONTEXT_WINDOW,
    maxTokens: MAX_TOKENS,
  }));
}

/** The Vibe thinking value nearest to omp's effort; undefined keeps Vibe's default. */
export function vibeThinking(modelId: string, options: Pick<SimpleStreamOptions, "reasoning" | "disableReasoning"> | undefined): string | undefined {
  const model = VIBE_MODELS.find(candidate => candidate.id === modelId);
  if (!model) return undefined;
  if (options?.disableReasoning) return model.off ?? model.thinking[0];
  const wanted = options?.reasoning as string | undefined;
  if (!wanted) return undefined;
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
  remaining(): Promise<{ fraction: number; resetsAt?: number } | undefined>;
  /** omp's reserve margin in percent (retry.usageReservePct). */
  reservePct(): Promise<number>;
}

/** A usage-limit error omp's fallback recognises; the hint suppresses Vibe until the reset. */
export function exhaustedError(message: string, resetsAt: number | undefined, now = Date.now()): ProviderHttpError {
  const hint = resetsAt !== undefined && resetsAt > now ? ` retry-after-ms=${Math.ceil(resetsAt - now)}` : "";
  return new ProviderHttpError(`${message}${hint}`, 429);
}

export async function checkBudget(budget: VibeBudget | undefined): Promise<void> {
  if (!budget) return;
  const state = await budget.remaining();
  if (!state) return;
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

export interface VibeProviderOptions {
  notify: SetupNotifier;
  budget?: VibeBudget;
  clientVersion: string;
  /** Test seams. */
  launch?: VibeHostOptions["launch"];
  transport?: VibeHostOptions["transport"];
}

export class VibeProvider {
  readonly #options: VibeProviderOptions;
  #binary: string | undefined;
  #installing: Promise<string | undefined> | undefined;
  #installFailed = false;
  #bridge: Promise<McpBridge> | undefined;

  constructor(options: VibeProviderOptions) {
    this.#options = options;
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

  #bridgeFor(): Promise<McpBridge> {
    this.#bridge ??= McpBridge.start().catch(error => {
      this.#bridge = undefined;
      throw error;
    });
    return this.#bridge;
  }

  #host(ephemeral: boolean): VibeHost {
    return new VibeHost({
      launch: this.#options.launch ?? (() => this.#launch()),
      bridge: () => this.#bridgeFor(),
      thinking: vibeThinking,
      clientVersion: this.#options.clientVersion,
      ...(this.#options.transport ? { transport: this.#options.transport } : {}),
      beforePrompt: () => checkBudget(this.#options.budget),
      mapError: withResetHint,
      ephemeral,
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
        host = this.#host(false);
        state.set(key, host);
      }
    } else {
      host = this.#host(true);
    }
    host.stream(model, context, options, stream);
    return stream;
  }

  close(): void {
    void this.#bridge?.then(bridge => bridge.close(), () => undefined);
    this.#bridge = undefined;
  }
}
