/**
 * Minimal ACP client: newline-delimited JSON-RPC 2.0 over a child process's stdio.
 * Only what the Vibe host needs: outgoing requests and notifications, incoming
 * requests (permission prompts) and notifications (session updates).
 */
import { spawn } from "node:child_process";

export type IncomingRequestHandler = (method: string, params: unknown) => Promise<unknown>;
export type NotificationHandler = (method: string, params: unknown) => void;

/** A line-oriented duplex channel: the vibe-acp process, or a test double. */
export interface LineTransport {
  write(line: string): void;
  onLine(listener: (line: string) => void): void;
  /** Called once when the channel can no longer carry messages. */
  onClose(listener: (reason: string) => void): void;
  close(): void;
}

/** A JSON-RPC error answered by the agent. */
export class AcpRequestError extends Error {
  constructor(readonly code: number, message: string, readonly data?: unknown) {
    super(message);
    this.name = "AcpRequestError";
  }
}

type Pending = { resolve(value: unknown): void; reject(error: Error): void };

export class AcpConnection {
  readonly #transport: LineTransport;
  readonly #pending = new Map<number, Pending>();
  #next = 0;
  #closedReason: string | undefined;
  readonly #closeListeners = new Set<(reason: string) => void>();

  constructor(
    transport: LineTransport,
    readonly handlers: { request: IncomingRequestHandler; notification: NotificationHandler },
  ) {
    this.#transport = transport;
    transport.onLine(line => this.#receive(line));
    transport.onClose(reason => this.#closed(reason));
  }

  /** Set once the channel closed; requests then fail immediately. */
  get closedReason(): string | undefined {
    return this.#closedReason;
  }

  onClose(listener: (reason: string) => void): void {
    if (this.#closedReason !== undefined) listener(this.#closedReason);
    else this.#closeListeners.add(listener);
  }

  request<T>(method: string, params: unknown): Promise<T> {
    if (this.#closedReason !== undefined) return Promise.reject(new Error(`Mistral Vibe connection closed: ${this.#closedReason}`));
    const id = this.#next++;
    const { promise, resolve, reject } = Promise.withResolvers<T>();
    this.#pending.set(id, { resolve: resolve as (value: unknown) => void, reject });
    this.#send({ jsonrpc: "2.0", id, method, params });
    return promise;
  }

  notify(method: string, params: unknown): void {
    if (this.#closedReason === undefined) this.#send({ jsonrpc: "2.0", method, params });
  }

  close(): void {
    this.#transport.close();
    this.#closed("closed by host");
  }

  #send(message: object): void {
    try {
      this.#transport.write(`${JSON.stringify(message)}\n`);
    } catch (error) {
      this.#closed(error instanceof Error ? error.message : "write failed");
    }
  }

  #receive(line: string): void {
    let message: unknown;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    if (!message || typeof message !== "object") return;
    const { id, method, params, result, error } = message as Record<string, unknown>;
    if (typeof method === "string") {
      if (id === undefined) {
        try {
          this.handlers.notification(method, params);
        } catch {
          // A faulty handler must not take the connection down.
        }
        return;
      }
      void this.handlers.request(method, params).then(
        value => this.#send({ jsonrpc: "2.0", id, result: value ?? null }),
        (failure: unknown) => this.#send({
          jsonrpc: "2.0",
          id,
          error: failure instanceof AcpRequestError
            ? { code: failure.code, message: failure.message }
            : { code: -32603, message: failure instanceof Error ? failure.message : "Internal error" },
        }),
      );
      return;
    }
    if (typeof id !== "number") return;
    const pending = this.#pending.get(id);
    if (!pending) return;
    this.#pending.delete(id);
    if (error && typeof error === "object") {
      const { code, message: text, data } = error as Record<string, unknown>;
      pending.reject(new AcpRequestError(typeof code === "number" ? code : -32603, typeof text === "string" ? text : "ACP error", data));
    } else {
      pending.resolve(result);
    }
  }

  #closed(reason: string): void {
    if (this.#closedReason !== undefined) return;
    this.#closedReason = reason;
    for (const pending of this.#pending.values()) pending.reject(new Error(`Mistral Vibe connection closed: ${reason}`));
    this.#pending.clear();
    for (const listener of this.#closeListeners) listener(reason);
    this.#closeListeners.clear();
  }
}

const STDERR_TAIL = 4_000;

/** Spawn `binary` and expose its stdio as a line transport. stderr is kept only for diagnostics. */
export function spawnTransport(binary: string, options: { cwd: string; env: NodeJS.ProcessEnv }): LineTransport {
  const child = spawn(binary, [], { cwd: options.cwd, env: options.env, stdio: ["pipe", "pipe", "pipe"] });
  const lineListeners: ((line: string) => void)[] = [];
  const closeListeners: ((reason: string) => void)[] = [];
  let buffer = "";
  let stderr = "";
  let closed = false;
  const finish = (reason: string) => {
    if (closed) return;
    closed = true;
    const tail = stderr.trim().split("\n").slice(-3).join(" | ");
    for (const listener of closeListeners) listener(tail ? `${reason}: ${tail}` : reason);
  };
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    buffer += chunk;
    let newline = buffer.indexOf("\n");
    while (newline >= 0) {
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (line) for (const listener of lineListeners) listener(line);
      newline = buffer.indexOf("\n");
    }
  });
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => {
    stderr = (stderr + chunk).slice(-STDERR_TAIL);
  });
  child.on("error", error => finish(`failed to start ${binary}: ${error.message}`));
  child.on("exit", (code, signal) => finish(`vibe-acp exited (${signal ?? code})`));
  child.stdin.on("error", () => undefined);
  return {
    write: line => {
      child.stdin.write(line);
    },
    onLine: listener => {
      lineListeners.push(listener);
    },
    onClose: listener => {
      closeListeners.push(listener);
    },
    close: () => {
      child.stdin.end();
      child.kill("SIGTERM");
      const force = setTimeout(() => child.kill("SIGKILL"), 5_000);
      force.unref();
      child.once("exit", () => clearTimeout(force));
    },
  };
}
