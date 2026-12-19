/**
 * One vibe-acp process and one Vibe session per omp session.
 *
 * Vibe runs its own agent loop; omp runs the tools. When Vibe wants an omp tool it
 * asks for permission first. The host holds that permission request open, hands the
 * call to omp as the step's tool call, and approves it once omp sends the result back
 * on the next step. Vibe then calls the MCP bridge, which answers from that result at
 * once. While the approval is pending Vibe's tool deadlines are paused, so an omp tool
 * may run as long as it needs.
 */
import type { AssistantMessageEventStream, Context, Message, Model, SimpleStreamOptions, ToolCall, ToolResultMessage } from "@oh-my-pi/pi-ai";
import { finalize, ProviderHttpError } from "@oh-my-pi/pi-ai/error";
import { AcpConnection, AcpRequestError, type LineTransport, spawnTransport } from "./acp.ts";
import type { McpBridge, McpToolDefinition, McpToolOutput } from "./mcp-bridge.ts";
import { StepWriter } from "./step-writer.ts";
import {
  type InputMessage,
  inputBlocks,
  isInputMessage,
  type LedgerEntry,
  ledgerEntry,
  matchLedger,
  mcpTools,
  type PromptBlock,
  replayBlocks,
  toolResultOutput,
} from "./transcript.ts";

export const VIBE_API = "mistral-vibe-acp";
const MCP_SERVER = "omp";
const MCP_PREFIX = `mcp_${MCP_SERVER}.`;
const IDLE_MS = 10 * 60_000;
const PARKED_IDLE_MS = 60 * 60_000;
const ACP_PROTOCOL = 1;

export interface VibeLaunch {
  binary: string;
  env: NodeJS.ProcessEnv;
}

export interface VibeHostOptions {
  /** Resolve the vibe-acp binary and its environment (isolated VIBE_HOME and so on). */
  launch(): Promise<VibeLaunch>;
  bridge(): Promise<McpBridge>;
  /** The Vibe thinking value for an omp effort, or undefined to leave Vibe's default. */
  thinking(modelId: string, options: SimpleStreamOptions | undefined): string | undefined;
  clientVersion: string;
  /** Test seam: replaces spawning vibe-acp. */
  transport?(launch: VibeLaunch, cwd: string): LineTransport;
  /** A vibe-acp started ahead of time for `cwd`, handed over once; undefined when there is none. */
  spare?(cwd: string): LineTransport | undefined;
  idleMs?: number;
  /** A throwaway host for a request without session state: closes once it is idle. */
  ephemeral?: boolean;
  /** The omp session this host serves. `releaseSession` for any other session leaves the host running. */
  sessionId?: string;
  /** Runs before a new prompt (not before a tool result is delivered); throw to refuse the step. */
  beforePrompt?(): Promise<void>;
  /** Rewrites an error before omp classifies it; {@link vibeError} runs after it. */
  mapError?(error: unknown): unknown;
}

interface Parked {
  call: ToolCall;
  wire: string;
  respond(outcome: unknown): void;
  emitted: boolean;
}

type Settled = { ok: true; stopReason: string } | { ok: false; error: unknown };

interface Turn {
  parked: Parked[];
  settled?: Settled;
  cancelled: boolean;
}

interface Totals {
  prompt: number;
  completion: number;
  cached: number;
}

const ZERO: Totals = { prompt: 0, completion: 0, cached: 0 };

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function num(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function selectOption(options: unknown, wanted: string): unknown {
  const list = Array.isArray(options) ? options.map(record) : [];
  const match = list.find(option => option.optionId === wanted) ?? list.find(option => option.kind === wanted);
  return match ? { outcome: { outcome: "selected", optionId: match.optionId } } : { outcome: { outcome: "cancelled" } };
}

/** Vibe's ACP errors in the shapes omp's retry and fallback logic recognise. */
function vibeError(error: unknown): unknown {
  if (!(error instanceof AcpRequestError)) return error;
  const data = record(error.data);
  switch (error.code) {
    case -31001:
      return data.reason === "usage_limit"
        ? new ProviderHttpError(`Mistral Vibe usage limit reached. ${error.message}`, 429, { cause: error })
        : new ProviderHttpError(`Mistral Vibe rate limit: ${error.message}`, 429, { cause: error });
    case -31004:
      return new Error(`context_length_exceeded: ${error.message}`, { cause: error });
    case -32000:
      return new ProviderHttpError(`Mistral Vibe is not signed in (${error.message}). Run \`vibe\` once in a terminal to sign in.`, 401, { cause: error });
    case -31009:
      return new ProviderHttpError(`Mistral Vibe could not check the sign-in: ${error.message}`, 503, { cause: error });
    default:
      return new Error(`Mistral Vibe: ${error.message}`, { cause: error });
  }
}

export class VibeHost {
  readonly #options: VibeHostOptions;
  #connection: AcpConnection | undefined;
  #starting: Promise<AcpConnection> | undefined;
  #loadSession = false;
  #sessionId: string | undefined;
  #sessionLoaded = false;
  #cwd: string | undefined;
  #route: { url: string; remove(): void } | undefined;
  #modelId: string | undefined;
  #thinking: string | undefined;
  #ledger: LedgerEntry[] = [];
  #turn: Turn | undefined;
  #writer: StepWriter | undefined;
  #loading = false;
  #tools: McpToolDefinition[] = [];
  #byWire = new Map<string, string>();
  #approved: { wire: string; output: McpToolOutput }[] = [];
  #calls = new Map<string, { name: string; input: unknown }>();
  #totals: Totals = { ...ZERO };
  #base: Totals = { ...ZERO };
  #used = 0;
  #changed = Promise.withResolvers<void>();
  #queue: Promise<void> = Promise.resolve();
  #idle: ReturnType<typeof setTimeout> | undefined;
  #closed = false;

  constructor(options: VibeHostOptions) {
    this.#options = options;
  }

  /** Run one omp step. Steps are serialized: omp never overlaps them for one session. */
  stream(model: Model, context: Context, options: SimpleStreamOptions | undefined, stream: AssistantMessageEventStream): void {
    const writer = new StepWriter(model, stream);
    const run = this.#queue.then(() => this.#step(model, context, options, writer));
    this.#queue = run.catch(() => undefined);
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#clearIdle();
    this.#abandonTurn();
    this.#forgetSession();
    this.#stopProcess();
  }

  /**
   * omp releases one routing session after its final request, and it asks every provider state of the
   * conversation to do so: after each side turn (a subagent's completion probe, /btw, …) it calls this on
   * the main session's host too, with the side session's id. Only the host's own session closes it;
   * closing on any id would end the main turn mid-step ("Mistral Vibe turn is gone").
   */
  releaseSession(sessionId?: string): void {
    if (sessionId !== undefined && sessionId !== this.#options.sessionId) return;
    this.close();
  }

  get closed(): boolean {
    return this.#closed;
  }

  // ── step planning ────────────────────────────────────────────────────────

  async #step(model: Model, context: Context, options: SimpleStreamOptions | undefined, writer: StepWriter): Promise<void> {
    const signal = options?.signal;
    this.#clearIdle();
    try {
      if (this.#closed) throw new Error("Mistral Vibe host is closed");
      if (signal?.aborted) throw signal.reason ?? new Error("aborted");
      const tools = mcpTools(context.tools ?? []);
      this.#tools = tools.defs;
      this.#byWire = tools.byWire;
      const messages = context.messages;
      const cwd = options?.cwd ?? process.cwd();

      const resumed = this.#turn ? this.#resume(messages, writer) : false;
      if (!resumed) {
        if (this.#turn) await this.#cancelTurn();
        await this.#options.beforePrompt?.();
        await this.#startPrompt(model, context.systemPrompt?.join("\n\n") ?? "", messages, cwd, options, writer);
      }
      await this.#drive(writer, signal);
      if (!writer.done) throw new Error("Mistral Vibe step ended without a result");
    } catch (error) {
      this.#writer = undefined;
      if (signal?.aborted) {
        // Like a cancel in Vibe itself: the session keeps the turn so far, and the
        // next step continues it if omp's transcript still extends the ledger.
        await this.#cancelTurn();
      } else {
        // The session saw input the transcript may not keep: the next step replays.
        this.#abandonTurn();
        this.#forgetSession();
      }
      const mapped = this.#options.mapError ? this.#options.mapError(error) : error;
      writer.fail(await finalize(vibeError(mapped), { api: model.api, provider: model.provider, model: model.id, ...(signal ? { signal } : {}) }));
    } finally {
      this.#scheduleIdle();
    }
  }

  /** Deliver omp's result for the parked call. False when the transcript went elsewhere. */
  #resume(messages: readonly Message[], writer: StepWriter): boolean {
    const turn = this.#turn;
    const head = turn?.parked[0];
    if (!turn || turn.settled || !head?.emitted || this.#closed) return false;
    const rest = matchLedger(messages, this.#ledger);
    if (!rest) return false;
    let result: ToolResultMessage | undefined;
    const steer: InputMessage[] = [];
    for (const message of rest) {
      if (message.role === "toolResult" && message.toolCallId === head.call.id && !result) result = message;
      else if (isInputMessage(message)) steer.push(message);
      else return false;
    }
    if (!result) return false;
    this.#ledger = messages.map(ledgerEntry);
    this.#approved.push({ wire: head.wire, output: toolResultOutput(result, steer) });
    turn.parked.shift();
    this.#attach(writer);
    head.respond({ outcome: { outcome: "selected", optionId: "allow_once" } });
    return true;
  }

  async #startPrompt(
    model: Model,
    system: string,
    messages: readonly Message[],
    cwd: string,
    options: SimpleStreamOptions | undefined,
    writer: StepWriter,
  ): Promise<void> {
    const connection = await this.#connect(cwd);
    let blocks: PromptBlock[] | undefined;
    const rest = this.#sessionId && this.#cwd === cwd ? matchLedger(messages, this.#ledger) : undefined;
    if (rest?.length && rest.every(isInputMessage)) {
      if (await this.#ensureSession(connection, cwd)) blocks = rest.flatMap(inputBlocks);
    }
    if (!blocks) {
      await this.#newSession(connection, cwd);
      blocks = replayBlocks(system, messages);
    }
    await this.#configure(connection, model.id, this.#options.thinking(model.id, options));
    this.#ledger = messages.map(ledgerEntry);
    this.#attach(writer);
    const turn: Turn = { parked: [], cancelled: false };
    this.#turn = turn;
    connection.request<{ stopReason?: string }>("session/prompt", { sessionId: this.#sessionId, prompt: blocks }).then(
      result => {
        turn.settled = { ok: true, stopReason: result?.stopReason ?? "end_turn" };
      },
      (error: unknown) => {
        turn.settled = { ok: false, error };
      },
    ).finally(() => {
      for (const parked of turn.parked) parked.respond({ outcome: { outcome: "cancelled" } });
      this.#notify();
    });
  }

  /** Wait for the step's end: a parked tool call, the end of Vibe's turn, or an abort. */
  async #drive(writer: StepWriter, signal: AbortSignal | undefined): Promise<void> {
    const aborted = signal ? new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), { once: true })) : undefined;
    for (;;) {
      if (signal?.aborted) throw signal.reason ?? new Error("aborted");
      const turn = this.#turn;
      if (!turn) throw new Error("Mistral Vibe turn is gone");
      if (turn.settled) {
        this.#turn = undefined;
        this.#writer = undefined;
        if (!turn.settled.ok) throw turn.settled.error;
        this.#flushUsage(writer);
        writer.finish(turn.settled.stopReason === "max_tokens" ? "length" : "stop");
        this.#ledger.push(ledgerEntry(writer.output));
        return;
      }
      const head = turn.parked[0];
      if (head && !head.emitted) {
        head.emitted = true;
        this.#flushUsage(writer);
        writer.toolCall(head.call);
        writer.finish("toolUse");
        this.#ledger.push(ledgerEntry(writer.output));
        this.#writer = undefined;
        return;
      }
      const changed = this.#changed.promise;
      await (aborted ? Promise.race([changed, aborted]) : changed);
    }
  }

  // ── session and process ──────────────────────────────────────────────────

  async #connect(cwd: string): Promise<AcpConnection> {
    if (this.#connection && this.#connection.closedReason === undefined) return this.#connection;
    this.#starting ??= this.#spawn(cwd).finally(() => {
      this.#starting = undefined;
    });
    return this.#starting;
  }

  async #spawn(cwd: string): Promise<AcpConnection> {
    let transport = this.#options.spare?.(cwd);
    if (!transport) {
      const launch = await this.#options.launch();
      transport = this.#options.transport ? this.#options.transport(launch, cwd) : spawnTransport(launch.binary, { cwd, env: launch.env });
    }
    const connection = new AcpConnection(transport, {
      request: (method, params) => this.#onRequest(method, params),
      notification: (method, params) => this.#onNotification(method, params),
    });
    connection.onClose(() => {
      if (this.#connection !== connection) return;
      this.#connection = undefined;
      this.#sessionLoaded = false;
      this.#notify();
    });
    try {
      const init = record(await connection.request("initialize", {
        protocolVersion: ACP_PROTOCOL,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
        clientInfo: { name: "omp-mistral", title: "omp-mistral", version: this.#options.clientVersion },
      }));
      const capabilities = record(init.agentCapabilities);
      if (record(capabilities.mcpCapabilities).http !== true) throw new Error("This vibe-acp does not accept HTTP MCP servers; update Mistral Vibe.");
      this.#loadSession = capabilities.loadSession === true;
    } catch (error) {
      connection.close();
      throw error;
    }
    this.#connection = connection;
    this.#sessionLoaded = false;
    return connection;
  }

  /** The session exists in this process; after a restart, load it. False when it cannot be restored. */
  async #ensureSession(connection: AcpConnection, cwd: string): Promise<boolean> {
    if (!this.#sessionId) return false;
    if (this.#sessionLoaded) return true;
    if (!this.#loadSession) return false;
    this.#loading = true;
    try {
      await connection.request("session/load", { sessionId: this.#sessionId, cwd, mcpServers: this.#mcpServers() });
      this.#sessionLoaded = true;
      this.#modelId = undefined;
      this.#thinking = undefined;
      return true;
    } catch {
      return false;
    } finally {
      this.#loading = false;
    }
  }

  async #newSession(connection: AcpConnection, cwd: string): Promise<void> {
    const previous = this.#sessionLoaded ? this.#sessionId : undefined;
    this.#forgetSession();
    if (previous) connection.request("session/close", { sessionId: previous }).catch(() => undefined);
    const bridge = await this.#options.bridge();
    this.#route = bridge.add({
      tools: () => this.#tools,
      call: async name => {
        const index = this.#approved.findIndex(entry => entry.wire === name);
        if (index < 0) return { content: [{ type: "text", text: `omp has no approved result for ${name}.` }], isError: true };
        return this.#approved.splice(index, 1)[0]!.output;
      },
    });
    const created = record(await connection.request("session/new", { cwd, mcpServers: this.#mcpServers() }));
    if (typeof created.sessionId !== "string") throw new Error("vibe-acp returned no session id");
    this.#sessionId = created.sessionId;
    this.#sessionLoaded = true;
    this.#cwd = cwd;
  }

  #mcpServers(): unknown[] {
    return this.#route ? [{ type: "http", name: MCP_SERVER, url: this.#route.url, headers: [] }] : [];
  }

  async #configure(connection: AcpConnection, modelId: string, thinking: string | undefined): Promise<void> {
    const sessionId = this.#sessionId;
    if (this.#modelId !== modelId) {
      await connection.request("session/set_config_option", { sessionId, configId: "model", value: modelId });
      this.#modelId = modelId;
      this.#thinking = undefined;
    }
    if (thinking && this.#thinking !== thinking) {
      try {
        await connection.request("session/set_config_option", { sessionId, configId: "thinking", value: thinking });
        this.#thinking = thinking;
      } catch {
        // A level this model does not offer keeps Vibe's default rather than failing the turn.
      }
    }
  }

  /** Drop the Vibe session; the next step replays the transcript into a new one. */
  #forgetSession(): void {
    this.#route?.remove();
    this.#route = undefined;
    this.#sessionId = undefined;
    this.#sessionLoaded = false;
    this.#modelId = undefined;
    this.#thinking = undefined;
    this.#ledger = [];
    this.#approved = [];
    this.#calls.clear();
    this.#totals = { ...ZERO };
    this.#base = { ...ZERO };
  }

  #stopProcess(): void {
    const connection = this.#connection;
    this.#connection = undefined;
    this.#sessionLoaded = false;
    connection?.close();
  }

  // ── turn control ─────────────────────────────────────────────────────────

  /** Cancel Vibe's turn and wait until it has stopped. */
  async #cancelTurn(): Promise<void> {
    const turn = this.#turn;
    if (!turn) return;
    if (!turn.settled && !turn.cancelled) {
      turn.cancelled = true;
      for (const parked of turn.parked) parked.respond({ outcome: { outcome: "cancelled" } });
      this.#connection?.notify("session/cancel", { sessionId: this.#sessionId });
      const deadline = Date.now() + 10_000;
      while (!turn.settled && this.#connection && Date.now() < deadline) {
        await Promise.race([this.#changed.promise, new Promise(resolve => setTimeout(resolve, 500))]);
      }
      if (!turn.settled) this.#stopProcess();
    }
    if (this.#turn === turn) this.#turn = undefined;
  }

  /** Stop following the turn without waiting; used when the step failed for another reason. */
  #abandonTurn(): void {
    const turn = this.#turn;
    if (!turn) return;
    this.#turn = undefined;
    if (!turn.settled) {
      turn.cancelled = true;
      for (const parked of turn.parked) parked.respond({ outcome: { outcome: "cancelled" } });
      this.#connection?.notify("session/cancel", { sessionId: this.#sessionId });
    }
  }

  #attach(writer: StepWriter): void {
    this.#writer = writer;
    this.#base = { ...this.#totals };
  }

  #flushUsage(writer: StepWriter): void {
    const cached = Math.max(0, this.#totals.cached - this.#base.cached);
    const prompt = Math.max(0, this.#totals.prompt - this.#base.prompt);
    writer.usage({
      input: Math.max(0, prompt - cached),
      cacheRead: cached,
      output: Math.max(0, this.#totals.completion - this.#base.completion),
      context: this.#used,
    });
    this.#base = { ...this.#totals };
  }

  #notify(): void {
    const changed = this.#changed;
    this.#changed = Promise.withResolvers<void>();
    changed.resolve();
  }

  #scheduleIdle(): void {
    this.#clearIdle();
    if (this.#closed) return;
    const parked = this.#turn !== undefined;
    if (this.#options.ephemeral && !parked) {
      this.close();
      return;
    }
    const delay = parked ? PARKED_IDLE_MS : this.#options.idleMs ?? IDLE_MS;
    this.#idle = setTimeout(() => {
      this.#idle = undefined;
      if (this.#options.ephemeral) return this.close();
      // A parked turn left alone this long is abandoned; the session is kept for session/load.
      if (this.#turn) {
        this.#abandonTurn();
        this.#forgetSession();
      }
      this.#stopProcess();
    }, delay);
    this.#idle.unref?.();
  }

  #clearIdle(): void {
    if (this.#idle) clearTimeout(this.#idle);
    this.#idle = undefined;
  }

  // ── incoming ACP traffic ─────────────────────────────────────────────────

  async #onRequest(method: string, params: unknown): Promise<unknown> {
    if (method !== "session/request_permission") throw new AcpRequestError(-32601, `Method not found: ${method}`);
    const request = record(params);
    const toolCall = record(request.toolCall);
    const id = typeof toolCall.toolCallId === "string" ? toolCall.toolCallId : "";
    const known = this.#calls.get(id);
    const name = known?.name ?? (typeof toolCall.title === "string" ? toolCall.title : "");
    const turn = this.#turn;
    const wire = name.startsWith(MCP_PREFIX) ? name.slice(MCP_PREFIX.length) : "";
    const ompName = this.#byWire.get(wire);
    if (!turn || turn.settled || turn.cancelled || request.sessionId !== this.#sessionId || !ompName || !id) {
      return selectOption(request.options, "reject_once");
    }
    const input = record(known?.input ?? toolCall.rawInput);
    const { promise, resolve } = Promise.withResolvers<unknown>();
    const outcome = (value: unknown) => resolve(value === undefined ? { outcome: { outcome: "cancelled" } } : value);
    turn.parked.push({ call: { type: "toolCall", id, name: ompName, arguments: input }, wire, respond: outcome, emitted: false });
    this.#notify();
    return promise;
  }

  #onNotification(method: string, params: unknown): void {
    if (method !== "session/update" || this.#loading) return;
    const payload = record(params);
    if (payload.sessionId !== this.#sessionId) return;
    const update = record(payload.update);
    switch (update.sessionUpdate) {
      case "agent_message_chunk": {
        const content = record(update.content);
        if (content.type === "text" && typeof content.text === "string") this.#writer?.text(content.text);
        return;
      }
      case "agent_thought_chunk": {
        const content = record(update.content);
        if (content.type === "text" && typeof content.text === "string") this.#writer?.thinking(content.text);
        return;
      }
      case "tool_call":
      case "tool_call_update": {
        const id = typeof update.toolCallId === "string" ? update.toolCallId : undefined;
        if (!id) return;
        const status = update.status;
        if (status === "completed" || status === "failed") {
          this.#calls.delete(id);
          return;
        }
        const meta = record(update._meta);
        const previous = this.#calls.get(id);
        const name = typeof meta.tool_name === "string" ? meta.tool_name : typeof update.title === "string" && update.title ? update.title : previous?.name;
        if (!name) return;
        this.#calls.set(id, { name, input: update.rawInput ?? previous?.input });
        return;
      }
      case "usage_update": {
        const meta = record(update._meta);
        const next: Totals = { prompt: num(meta.promptTokens), completion: num(meta.completionTokens), cached: num(meta.cachedTokens) };
        if (next.prompt < this.#totals.prompt || next.completion < this.#totals.completion) this.#base = { ...ZERO };
        this.#totals = next;
        this.#used = num(update.used);
        return;
      }
      default:
        return;
    }
  }
}
