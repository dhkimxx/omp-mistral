/**
 * Emits one omp assistant message (a "step") from Vibe's ACP events: thinking and
 * text deltas, at most one tool call, then a terminal `done` or `error`.
 */
import type { AssistantMessage, AssistantMessageEventStream, Model, ToolCall } from "@oh-my-pi/pi-ai";
import type { FinalizeResult } from "@oh-my-pi/pi-ai/error";

export interface StepUsage {
  input: number;
  cacheRead: number;
  output: number;
  context: number;
}

type Rates = Pick<Model["cost"], "input" | "output" | "cacheRead">;

export class StepWriter {
  readonly output: AssistantMessage;
  readonly #stream: AssistantMessageEventStream;
  /** USD per million tokens, from the registered model. */
  readonly #rates: Rates;
  #textIndex: number | undefined;
  #thinkingIndex: number | undefined;
  #done = false;

  constructor(model: Model, stream: AssistantMessageEventStream) {
    this.#stream = stream;
    this.#rates = model.cost;
    this.output = {
      role: "assistant",
      content: [],
      api: model.api,
      provider: model.provider,
      model: model.id,
      usage: {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 0,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: "stop",
      timestamp: Date.now(),
    };
    stream.push({ type: "start", partial: this.output });
  }

  /** True once `done` or `error` was emitted; later calls are ignored. */
  get done(): boolean {
    return this.#done;
  }

  text(delta: string): void {
    if (!delta || this.#done) return;
    this.#endThinking();
    if (this.#textIndex === undefined) {
      this.output.content.push({ type: "text", text: "" });
      this.#textIndex = this.output.content.length - 1;
      this.#stream.push({ type: "text_start", contentIndex: this.#textIndex, partial: this.output });
    }
    const block = this.output.content[this.#textIndex];
    if (block?.type !== "text") return;
    block.text += delta;
    this.#stream.push({ type: "text_delta", contentIndex: this.#textIndex, delta, partial: this.output });
  }

  thinking(delta: string): void {
    if (!delta || this.#done) return;
    this.#endText();
    if (this.#thinkingIndex === undefined) {
      this.output.content.push({ type: "thinking", thinking: "" });
      this.#thinkingIndex = this.output.content.length - 1;
      this.#stream.push({ type: "thinking_start", contentIndex: this.#thinkingIndex, partial: this.output });
    }
    const block = this.output.content[this.#thinkingIndex];
    if (block?.type !== "thinking") return;
    block.thinking += delta;
    this.#stream.push({ type: "thinking_delta", contentIndex: this.#thinkingIndex, delta, partial: this.output });
  }

  toolCall(call: ToolCall): void {
    if (this.#done) return;
    this.#endText();
    this.#endThinking();
    this.output.content.push(call);
    const contentIndex = this.output.content.length - 1;
    this.#stream.push({ type: "toolcall_start", contentIndex, partial: this.output });
    this.#stream.push({ type: "toolcall_delta", contentIndex, delta: JSON.stringify(call.arguments), partial: this.output });
    this.#stream.push({ type: "toolcall_end", contentIndex, toolCall: call, partial: this.output });
  }

  usage(usage: StepUsage): void {
    if (this.#done) return;
    const target = this.output.usage;
    target.input = usage.input;
    target.cacheRead = usage.cacheRead;
    target.output = usage.output;
    target.totalTokens = usage.input + usage.cacheRead + usage.output;
    if (usage.context > 0) target.contextTokens = usage.context;
    const cost = target.cost;
    cost.input = this.#rates.input * usage.input / 1_000_000;
    cost.output = this.#rates.output * usage.output / 1_000_000;
    cost.cacheRead = this.#rates.cacheRead * usage.cacheRead / 1_000_000;
    cost.cacheWrite = 0;
    cost.total = cost.input + cost.output + cost.cacheRead;
  }

  finish(reason: "stop" | "length" | "toolUse"): void {
    if (this.#done) return;
    this.#endText();
    this.#endThinking();
    this.#done = true;
    this.output.stopReason = reason;
    this.#stream.push({ type: "done", reason, message: this.output });
    this.#stream.end();
  }

  fail(result: FinalizeResult): void {
    if (this.#done) return;
    this.#endText();
    this.#endThinking();
    this.#done = true;
    this.output.stopReason = result.stopReason;
    if (result.status !== undefined) this.output.errorStatus = result.status;
    this.output.errorId = result.id;
    this.output.errorMessage = result.message;
    if (result.modelScoped) this.output.errorModelScoped = true;
    this.#stream.push({ type: "error", reason: result.stopReason, error: this.output });
    this.#stream.end();
  }

  #endText(): void {
    if (this.#textIndex === undefined) return;
    const block = this.output.content[this.#textIndex];
    if (block?.type === "text") this.#stream.push({ type: "text_end", contentIndex: this.#textIndex, content: block.text, partial: this.output });
    this.#textIndex = undefined;
  }

  #endThinking(): void {
    if (this.#thinkingIndex === undefined) return;
    const block = this.output.content[this.#thinkingIndex];
    if (block?.type === "thinking") {
      this.#stream.push({ type: "thinking_end", contentIndex: this.#thinkingIndex, content: block.thinking, partial: this.output });
    }
    this.#thinkingIndex = undefined;
  }
}
