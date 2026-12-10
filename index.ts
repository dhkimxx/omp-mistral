import type { UsageFetchContext, UsageFetchParams, UsageLimit, UsageProvider, UsageReport } from "@oh-my-pi/pi-ai";
import { ProviderHttpError } from "@oh-my-pi/pi-ai/error";
import { clearInterval, setInterval } from "node:timers";
import type { ExtensionAPI, ExtensionContext } from "@oh-my-pi/pi-coding-agent";
import { VIBE_API } from "./vibe/host.ts";
import { modelInputs, VIBE_PROVIDER, type VibeBudget, VibeProvider } from "./vibe/provider.ts";
import { once } from "./vibe/setup.ts";

const ORIGIN = "https://api.mistral.ai";
const PROVIDER = "mistral";
const CLIENT_VERSION = "0.3.0";
/** Both budgets of the account, Vibe first. Since 2026-12-01 a key used by omp bills the API budget. */
const POOLS = ["vibe", "api"] as const;
type Pool = (typeof POOLS)[number];
type RecordValue = Record<string, unknown>;

function isRecord(value: unknown): value is RecordValue {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Control characters and lone surrogates would let API text reach the terminal as escape sequences. */
function plainText(value: unknown, max: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const text = value.replace(/[\p{Cc}\p{Cs}\u2028\u2029]+/gu, " ").replace(/\s+/g, " ").trim();
  return text ? Array.from(text).slice(0, max).join("") : undefined;
}

function canonical(value: string | undefined): boolean {
  if (value === undefined || value.trim() === "") return true;
  try {
    const url = new URL(value);
    return url.origin === ORIGIN && !url.username && !url.password;
  } catch {
    return false;
  }
}

/**
 * A key bills against one budget, but nothing in the credential says which. Both are reported by
 * default; `MISTRAL_USAGE_POOLS=vibe` (or `api`) keeps only the budget the key draws from, so an
 * unrelated drained budget cannot make omp treat the key as depleted.
 */
function selectedPools(): readonly Pool[] {
  const requested = (process.env.MISTRAL_USAGE_POOLS ?? "").split(",").map(name => name.trim().toLowerCase());
  const chosen = POOLS.filter(name => requested.includes(name));
  return chosen.length ? chosen : POOLS;
}

async function getJson(path: string, key: string, params: UsageFetchParams, ctx: UsageFetchContext, required: boolean): Promise<RecordValue | null> {
  try {
    // The Vibe CLI and inference both use the bearer form; the billing routes also accept x-api-key.
    const response = await ctx.fetch(`${ORIGIN}${path}`, {
      headers: { Authorization: `Bearer ${key}`, Accept: "application/json" },
      redirect: "error",
      ...(params.signal ? { signal: params.signal } : {}),
    });
    if (!response.ok) {
      if (required && (response.status === 401 || response.status === 403)) {
        throw new ProviderHttpError(response.status === 403
          ? "Mistral billing budget access forbidden; see_org_inference_usage permission may be required"
          : "Mistral billing budget authentication failed", response.status);
      }
      ctx.logger?.warn("Mistral billing request failed", { endpoint: path, status: response.status });
      return null;
    }
    const body: unknown = await response.json();
    return isRecord(body) ? body : null;
  } catch (error) {
    if (error instanceof ProviderHttpError) throw error;
    ctx.logger?.warn("Mistral billing request failed", { endpoint: path, error: error instanceof Error ? error.name : "UnknownError" });
    return null;
  }
}

function resetTimestamp(value: unknown): number | undefined {
  if (typeof value !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/i.test(value)) return undefined;
  const time = Date.parse(value);
  return Number.isFinite(time) && time > 0 ? time : undefined;
}

/**
 * Pay-as-you-go flag of one budget. The API documents the budget's own `payg_enabled` as meaningful
 * only for Vibe (it defaults to false for the API budget), so the API budget follows the subscription.
 */
function payAsYouGo(name: Pool, data: RecordValue, subscription: RecordValue | null): boolean | undefined {
  if (name === "vibe" && typeof data.payg_enabled === "boolean") return data.payg_enabled;
  const flag = name === "vibe" ? subscription?.vibe_payg_enabled : subscription?.payg_enabled;
  return typeof flag === "boolean" ? flag : undefined;
}

function pool(provider: string, name: Pool, value: unknown, accountId: string | undefined, subscription: RecordValue | null): UsageLimit | null {
  if (!isRecord(value)) return null;
  const data = value;
  const percentage = data.usage_percentage;
  const budget = data.initial_budget;
  if (typeof percentage !== "number" || !Number.isFinite(percentage) || percentage < 0 ||
      typeof budget !== "number" || !Number.isFinite(budget) || budget < 0) return null;
  const currency = typeof data.currency === "string" && /^[A-Za-z]{3}$/.test(data.currency) ? data.currency.toUpperCase() : undefined;
  const notes: string[] = [];
  if (currency) notes.push(`Monthly budget: ${budget} ${currency}`);
  else notes.push(`Monthly budget: ${budget} (currency unavailable)`);
  const payg = payAsYouGo(name, data, subscription);
  if (typeof payg === "boolean") notes.push(`Pay-as-you-go overage: ${payg ? "enabled" : "disabled"}`);
  const resetsAt = resetTimestamp(data.reset_at);
  const fraction = percentage / 100;
  if (budget === 0) notes.push("Zero budget; percentage is not a usable allowance.");
  // With pay-as-you-go, usage past the allowance is billed rather than stopped.
  const overage = payg === true ? "warning" : "exhausted";
  return {
    id: `mistral:${name}:monthly`,
    label: name === "api" ? "API monthly budget" : "Vibe monthly budget",
    scope: { provider, ...(accountId ? { accountId } : {}), windowId: "monthly" },
    window: { id: "monthly", label: "Monthly", ...(resetsAt !== undefined ? { resetsAt } : {}) },
    amount: budget === 0 ? { unit: "unknown" } : currency === "USD" && Number.isFinite(budget * fraction) ? {
      unit: "usd", used: budget * fraction, limit: budget, remaining: Math.max(0, budget - budget * fraction),
      usedFraction: fraction, remainingFraction: Math.max(0, 1 - fraction),
    } : {
      unit: "percent", used: percentage, limit: 100, remaining: Math.max(0, 100 - percentage),
      usedFraction: fraction, remainingFraction: Math.max(0, 1 - fraction),
    },
    status: budget === 0 ? "unknown" : percentage >= 100 ? overage : percentage >= 80 ? "warning" : "ok",
    notes,
  };
}

/** One billing report for `provider`, holding the named budgets. `key` must belong to api.mistral.ai. */
async function fetchReport(provider: string, pools: readonly Pool[], key: string, params: UsageFetchParams, ctx: UsageFetchContext): Promise<UsageReport | null> {
  const budget = await getJson("/v1/billing/budget", key, params, ctx, true);
  if (!budget) return null;
  const subscription = await getJson("/v1/billing/subscription", key, params, ctx, false);
  const limits = pools.map(name => pool(provider, name, budget[`${name}_budget`], params.credential.accountId, subscription)).filter((limit): limit is UsageLimit => limit !== null);
  if (!limits.length) return null;
  const planType = plainText(subscription?.plan_name, 40);
  return {
    provider,
    fetchedAt: Date.now(),
    limits,
    ...(subscription?.enterprise === true ? { notes: ["Enterprise subscription"] } : {}),
    ...(planType ? { metadata: { planType } } : {}),
  };
}

/**
 * Usage for the `mistral` provider. With the `mistral-vibe` provider registered, the Vibe budget
 * is reported there instead (`hideVibe`), so each provider shows the budget it bills.
 */
export function createUsageProvider(options: { hideVibe?: boolean } = {}): UsageProvider {
  return {
    id: PROVIDER,
    cacheVersion: options.hideVibe ? 2026121001 : 2026111901,
    supports: params => params.provider === PROVIDER && params.credential.type === "api_key" && !!params.credential.apiKey?.trim(),
    async fetchUsage(params, ctx) {
      if (params.provider !== PROVIDER || params.credential.type !== "api_key" || !params.credential.apiKey?.trim()) return null;
      if (!canonical(params.baseUrl) || !canonical(params.credential.apiEndpoint)) {
        ctx.logger?.warn("Mistral billing skipped for noncanonical API origin");
        return null;
      }
      const pools = selectedPools().filter(name => !options.hideVibe || name !== "vibe");
      return pools.length ? fetchReport(PROVIDER, pools, params.credential.apiKey, params, ctx) : null;
    },
  };
}

export const usageProvider: UsageProvider = createUsageProvider();

/**
 * Usage for `mistral-vibe`: the Vibe budget, read with the `mistral` provider's key (Vibe's own
 * sign-in is not available to omp). `key` returns undefined until that key is known.
 */
export function createVibeUsageProvider(key: () => string | undefined): UsageProvider {
  return {
    id: VIBE_PROVIDER,
    cacheVersion: 2026121001,
    supports: params => params.provider === VIBE_PROVIDER,
    async fetchUsage(params, ctx) {
      const apiKey = params.provider === VIBE_PROVIDER ? key() : undefined;
      if (!apiKey) return null;
      return fetchReport(VIBE_PROVIDER, ["vibe"], apiKey, { ...params, credential: { type: "api_key", apiKey } }, ctx);
    },
  };
}

/** Plan names the billing API documents, in the words Mistral's pricing page uses. */
const PLAN_NAMES: Record<string, string> = { FREE: "Free", INDIVIDUAL: "Pro", EDU: "Education", TEAM: "Team" };
const POOL_LABELS: Record<Pool, string> = { vibe: "Vibe", api: "API" };

/** `11d`, `2d5h`, `2h30m`, `40m`: two units at most, like omp's own reset countdowns. */
function compactDuration(ms: number): string {
  const minutes = Math.max(1, Math.round(ms / 60_000));
  const days = Math.floor(minutes / 1440);
  const hours = Math.floor((minutes % 1440) / 60);
  const rest = minutes % 60;
  if (days) return hours ? `${days}d${hours}h` : `${days}d`;
  if (hours) return rest ? `${hours}h${rest}m` : `${hours}h`;
  return `${rest}m`;
}

/**
 * One status-bar line: the plan, every budget that has an allowance, and the nearest reset.
 * Zero-allowance budgets (a plan without that kind of usage) are left out rather than shown as 0%.
 */
export function statusText(report: UsageReport, now: number, pools: readonly Pool[] = POOLS): string | undefined {
  const parts: string[] = [];
  let reset: number | undefined;
  for (const name of pools) {
    const limit = report.limits.find(candidate => candidate.id === `mistral:${name}:monthly`);
    const fraction = limit?.amount.usedFraction;
    if (!limit || limit.amount.unit === "unknown" || fraction === undefined) continue;
    parts.push(`${POOL_LABELS[name]} ${Math.round(fraction * 100)}%`);
    const at = limit.window?.resetsAt;
    if (at !== undefined && at > now && (reset === undefined || at < reset)) reset = at;
  }
  if (!parts.length) return undefined;
  const plan = report.metadata?.planType;
  const head = typeof plan === "string" && plan ? `Mistral ${PLAN_NAMES[plan.toUpperCase()] ?? plan}` : "Mistral";
  return [head, ...parts, ...(reset === undefined ? [] : [`resets ${compactDuration(reset - now)}`])].join(" · ");
}

const STATUS_KEY = "mistral-usage";
const REFRESH_MS = 5 * 60_000;
const FAILURE_RETRY_MS = 60_000;
const REQUEST_TIMEOUT_MS = 10_000;
const TICK_MS = 60_000;
const DEFAULT_RESERVE_PCT = 10;
const NOTICE_MARKER = "notice-2026-12-billing";

function vibeEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return !/^(0|false|no|off)$/i.test(env.OMP_MISTRAL_VIBE?.trim() ?? "");
}

/** omp's `retry.usageReservePct`, read from its settings when this omp exposes them. */
async function reservePct(): Promise<number> {
  try {
    const [{ settings }, retry] = await Promise.all([
      import("@oh-my-pi/pi-coding-agent"),
      import("@oh-my-pi/pi-coding-agent/session/settings"),
    ]);
    const value: unknown = retry.cfgRetryUsageReservePct.get(settings);
    if (typeof value === "number" && Number.isFinite(value) && value >= 0 && value < 100) return value;
  } catch {
    // Older or newer omp without this setting: omp's documented default.
  }
  return DEFAULT_RESERVE_PCT;
}

const MODEL_PROVIDERS: readonly string[] = [PROVIDER, VIBE_PROVIDER];

/**
 * Where omp goes when a Vibe model reports its allowance spent: the same model on the API where
 * the ids match (`provider/*` keeps the id), and the API's GLM for the Vibe-hosted GLM models.
 */
export const DEFAULT_FALLBACK_CHAINS: Readonly<Record<string, readonly string[]>> = {
  "mistral-vibe/*": ["mistral/*"],
  "mistral-vibe/zai-glm-5-3": ["mistral/glm-5-latest"],
  "mistral-vibe/zai-glm-5-3-flash": ["mistral/glm-5-latest"],
};

/** `chains` plus the default Vibe chains it lacks, or undefined when nothing is missing. A configured key always wins. */
export function withDefaultFallbackChains(chains: Readonly<Record<string, readonly string[]>>): Record<string, string[]> | undefined {
  const missing = Object.entries(DEFAULT_FALLBACK_CHAINS).filter(([key]) => !Object.hasOwn(chains, key));
  if (!missing.length) return undefined;
  const merged: Record<string, string[]> = {};
  for (const [key, chain] of [...Object.entries(chains), ...missing]) merged[key] = [...chain];
  return merged;
}

/**
 * Install the default chains as a runtime-only setting, the way omp itself adds chains: never
 * written to config.yml, and never over a chain the user configured for the same key.
 */
async function installFallbackChains(): Promise<void> {
  if (/^(0|false|no|off)$/i.test(process.env.OMP_MISTRAL_VIBE_FALLBACK?.trim() ?? "")) return;
  try {
    const [{ settings }, retry] = await Promise.all([
      import("@oh-my-pi/pi-coding-agent"),
      import("@oh-my-pi/pi-coding-agent/session/settings"),
    ]);
    const chains = withDefaultFallbackChains(retry.cfgRetryFallbackChains.get(settings));
    if (chains) retry.cfgRetryFallbackChains.override(settings, chains);
  } catch {
    // An omp without these settings, or not initialised yet: a later session start tries again.
  }
}

export default function mistralUsage(pi: ExtensionAPI): void {
  const vibeOn = vibeEnabled();

  // omp's own `usage` status-line segment drops monthly windows from providers it does not know,
  // so Mistral gets a status entry of its own. Hook statuses render without any configuration.
  let latest: ExtensionContext | undefined;
  let text: string | undefined;
  let report: UsageReport | undefined;
  let reportAt = 0;
  let nextFetchAt = 0;
  let pending: Promise<void> | undefined;
  let timer: NodeJS.Timeout | undefined;
  /** The `mistral` provider's key, kept only when that provider talks to api.mistral.ai. */
  let mistralKey: string | undefined;

  const publish = (ctx: ExtensionContext): void => {
    ctx.ui.setStatus(STATUS_KEY, MODEL_PROVIDERS.includes(ctx.model?.provider ?? "") ? text : undefined);
  };

  /** Base URL of the `mistral` provider, also when the active model is a Vibe one. */
  const mistralBaseUrl = (ctx: ExtensionContext): string | undefined => {
    const model = ctx.model;
    if (model?.provider === PROVIDER) return model.baseUrl;
    const registry = ctx.modelRegistry as { getAll?: () => readonly { provider: string; baseUrl?: string }[] };
    return registry.getAll?.().find(candidate => candidate.provider === PROVIDER)?.baseUrl;
  };

  /** Fetch the account's budgets once for the status entry and the Vibe budget check. */
  function update(ctx: ExtensionContext | undefined): Promise<void> {
    if (pending) return pending;
    pending = (async () => {
      try {
        if (ctx) {
          mistralKey = canonical(mistralBaseUrl(ctx)) ? (await ctx.modelRegistry.getApiKeyForProvider(PROVIDER))?.trim() || undefined : undefined;
        }
        const apiKey = mistralKey;
        report = apiKey
          ? await fetchReport(
              PROVIDER, POOLS, apiKey,
              { provider: PROVIDER, credential: { type: "api_key", apiKey }, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) },
              { fetch: globalThis.fetch.bind(globalThis) },
            ) ?? undefined
          : undefined;
      } catch {
        report = undefined;
      } finally {
        text = report ? statusText(report, Date.now(), selectedPools()) : undefined;
        reportAt = Date.now();
        nextFetchAt = reportAt + (text ? REFRESH_MS : FAILURE_RETRY_MS);
      }
    })().finally(() => {
      // Cleared asynchronously, also when no request was needed, so the next refresh can start.
      pending = undefined;
    });
    return pending;
  }

  async function refresh(ctx: ExtensionContext): Promise<void> {
    if (!ctx.hasUI) return;
    latest = ctx;
    if (!timer) {
      timer = setInterval(() => { if (latest) void refresh(latest); }, TICK_MS);
      timer.unref();
    }
    publish(ctx);
    if (!MODEL_PROVIDERS.includes(ctx.model?.provider ?? "") || pending || Date.now() < nextFetchAt) return;
    await update(ctx);
    publish(ctx);
  }

  const budget: VibeBudget = {
    async remaining() {
      if (mistralKey && Date.now() - reportAt >= REFRESH_MS) await update(undefined);
      const limit = report?.limits.find(candidate => candidate.id === "mistral:vibe:monthly");
      const fraction = limit?.amount.remainingFraction;
      if (!limit || limit.status === "unknown" || fraction === undefined) return undefined;
      return { fraction, ...(limit.window?.resetsAt !== undefined ? { resetsAt: limit.window.resetsAt } : {}) };
    },
    reservePct,
  };

  pi.registerProvider(PROVIDER, { usage: vibeOn ? createUsageProvider({ hideVibe: true }) : usageProvider });

  let vibe: VibeProvider | undefined;
  if (vibeOn) {
    void installFallbackChains();
    vibe = new VibeProvider({
      notify: (message, type) => {
        if (latest?.hasUI) latest.ui.notify(message, type);
      },
      budget,
      clientVersion: CLIENT_VERSION,
    });
    const provider = vibe;
    pi.registerProvider(VIBE_PROVIDER, {
      // Not contacted: requests go through vibe-acp, which signs in with Vibe's own credentials.
      baseUrl: "acp://vibe-acp",
      // An environment variable name that is normally unset, so omp sees a non-secret placeholder key.
      apiKey: "OMP_MISTRAL_VIBE_PLACEHOLDER_KEY",
      api: VIBE_API,
      streamSimple: (model, context, options) => provider.streamSimple(model, context, options),
      models: modelInputs(),
      usage: createVibeUsageProvider(() => mistralKey),
    });
  }

  const onActivity = (_event: unknown, ctx: ExtensionContext): void => { void refresh(ctx); };
  pi.on("session_start", (event, ctx) => {
    onActivity(event, ctx);
    if (!vibe) return;
    void installFallbackChains();
    if (!ctx.hasUI) return;
    void once(NOTICE_MARKER, () => ctx.ui.notify(
      "omp-mistral: since 2026-12-01 Mistral bills omp's mistral/* models to your API allowance. "
        + "The mistral-vibe/* models run through Mistral's own Vibe agent (vibe-acp) and use your Vibe allowance; "
        + "see the omp-mistral README to fall back to mistral/* when it runs out.",
      "info",
    )).catch(() => undefined);
    void vibe.ensureInstalled().catch(() => undefined);
  });
  pi.on("session_switch", onActivity);
  pi.on("agent_start", onActivity);
  pi.on("turn_end", onActivity);
  pi.on("agent_end", onActivity);
  pi.on("session_shutdown", (_event, ctx) => {
    clearInterval(timer);
    timer = undefined;
    latest = undefined;
    text = undefined;
    nextFetchAt = 0;
    if (ctx.hasUI) ctx.ui.setStatus(STATUS_KEY, undefined);
  });
}
