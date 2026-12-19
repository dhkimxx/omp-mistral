/**
 * Maps omp's per-step transcript onto one long-lived Vibe session: which part of
 * the transcript the session already holds (the ledger), what is new, and how to
 * replay a transcript into a fresh session.
 */
import { createHash } from "node:crypto";
import type { DeveloperMessage, Message, Tool, ToolResultMessage, UserContentBlock, UserMessage } from "@oh-my-pi/pi-ai";
import type { McpContent, McpToolDefinition, McpToolOutput } from "./mcp-bridge.ts";

/** ACP prompt content: the subset Vibe advertises (text and images). */
export type PromptBlock = { type: "text"; text: string } | { type: "image"; data: string; mimeType: string };

export type InputMessage = UserMessage | DeveloperMessage;

/** What a Vibe session received for one transcript message. */
export interface LedgerEntry {
  role: Message["role"];
  digest: string;
  /** Tool results are matched by identity only: omp may prune their content while Vibe keeps the original. */
  toolCallId?: string;
}

const TOOL_RESULT_REPLAY_LIMIT = 20_000;
const HISTORY_REPLAY_LIMIT = 300_000;
const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;

export function isInputMessage(message: Message | undefined): message is InputMessage {
  return message?.role === "user" || message?.role === "developer";
}

/** Vibe calls MCP tools from TypeScript (`tools.mcp_omp.<name>`), so wire names must be identifiers. */
export function mcpTools(tools: readonly Tool[]): { defs: McpToolDefinition[]; byWire: Map<string, string> } {
  const byWire = new Map<string, string>();
  const defs: McpToolDefinition[] = [];
  for (const tool of tools) {
    let wire = IDENTIFIER.test(tool.name) ? tool.name : tool.name.replace(/[^A-Za-z0-9_]/g, "_").replace(/^(?=[0-9])/, "t_");
    for (let suffix = 2; byWire.has(wire); suffix++) wire = `${wire}_${suffix}`;
    byWire.set(wire, tool.name);
    const schema: unknown = JSON.parse(JSON.stringify(tool.parameters ?? {}));
    const inputSchema = schema && typeof schema === "object" && !Array.isArray(schema) ? schema as Record<string, unknown> : {};
    defs.push({ name: wire, description: tool.description ?? "", inputSchema: { type: "object", ...inputSchema } });
  }
  return { defs, byWire };
}

function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record).filter(key => record[key] !== undefined).sort().map(key => `${JSON.stringify(key)}:${stableStringify(record[key])}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

function hash(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function parts(content: string | UserContentBlock[]): unknown[] {
  if (typeof content === "string") return [{ text: content }];
  return content.map(part => {
    switch (part.type) {
      case "text":
        return { text: part.text };
      case "image":
        return { image: hash(part.data) };
      case "audio":
        return { audio: hash(part.data) };
      case "video":
        return { video: part.videoId };
    }
  });
}

/** Vibe takes text and images. Audio and video parts become a note, so the model knows the user sent one. */
function promptBlock(part: UserContentBlock): PromptBlock {
  switch (part.type) {
    case "text":
      return { type: "text", text: part.text };
    case "image":
      return { type: "image", data: part.data, mimeType: part.mimeType };
    default:
      return { type: "text", text: `[${part.type} omitted]` };
  }
}

/** Model-visible identity of a message; timestamps, usage, thinking and presentation fields are ignored. */
export function ledgerEntry(message: Message): LedgerEntry {
  switch (message.role) {
    case "user":
    case "developer":
      return { role: message.role, digest: hash(stableStringify(parts(message.content))) };
    case "assistant":
      // omp may rewrite an assistant message it stores (tool-call intent fields, trimmed text),
      // so only its tool-call ids identify it. Edits and branches still change the user turns.
      return {
        role: "assistant",
        digest: hash(stableStringify(message.content.flatMap(part => part.type === "toolCall" ? [part.id] : []))),
      };
    case "toolResult":
      return { role: "toolResult", digest: hash(stableStringify([message.toolCallId, message.toolName])), toolCallId: message.toolCallId };
  }
}

/** The messages after the prefix the session holds, or undefined when the transcript no longer extends it. */
export function matchLedger(messages: readonly Message[], ledger: readonly LedgerEntry[]): Message[] | undefined {
  if (messages.length < ledger.length) return undefined;
  for (let index = 0; index < ledger.length; index++) {
    const entry = ledger[index]!;
    const current = ledgerEntry(messages[index]!);
    if (entry.role !== current.role || entry.digest !== current.digest) return undefined;
  }
  return messages.slice(ledger.length);
}

function text(content: string | UserContentBlock[]): string {
  if (typeof content === "string") return content;
  return content.map(part => part.type === "text" ? part.text : `[${part.type} omitted]`).join("\n");
}

/** New user-side input as prompt blocks; developer notes are labelled so they read as host context. */
export function inputBlocks(message: InputMessage): PromptBlock[] {
  const content = typeof message.content === "string" ? [{ type: "text" as const, text: message.content }] : message.content;
  const blocks = content.map(promptBlock);
  if (message.role === "developer") {
    return [{ type: "text", text: "<host-note>" }, ...blocks, { type: "text", text: "</host-note>" }];
  }
  return blocks;
}

function clip(value: string, limit: number): string {
  return value.length <= limit ? value : `${value.slice(0, limit)}\n[… ${value.length - limit} characters truncated]`;
}

function historyEntry(message: Message): string {
  switch (message.role) {
    case "user":
      return `<user>\n${text(message.content)}\n</user>`;
    case "developer":
      return `<host-note>\n${text(message.content)}\n</host-note>`;
    case "assistant":
      return message.content.flatMap(part =>
        part.type === "text" && part.text.trim() ? [`<assistant>\n${part.text}\n</assistant>`]
          : part.type === "toolCall" ? [`<tool_call id=${JSON.stringify(part.id)} name=${JSON.stringify(part.name)}>${JSON.stringify(part.arguments)}</tool_call>`]
            : []).join("\n");
    case "toolResult":
      return `<tool_result id=${JSON.stringify(message.toolCallId)} name=${JSON.stringify(message.toolName)}${message.isError ? " error=\"true\"" : ""}>\n${clip(text(message.content), TOOL_RESULT_REPLAY_LIMIT)}\n</tool_result>`;
  }
}

/**
 * Seed a fresh session: host instructions, earlier turns as labelled history, then the
 * trailing user input with its images. A transcript that ends mid-tool-loop asks Vibe to continue.
 */
export function replayBlocks(system: string, messages: readonly Message[]): PromptBlock[] {
  let start = messages.length;
  while (start > 0 && isInputMessage(messages[start - 1])) start--;
  const history = messages.slice(0, start).map(historyEntry).filter(Boolean);
  const blocks: PromptBlock[] = [];
  if (system.trim()) {
    blocks.push({ type: "text", text: `<host-instructions>\nYou are working inside omp, a coding agent host. Do all file, shell and workspace work with the tools in the mcp_omp group (tools.mcp_omp.<name>). Do not try Vibe's own tools (read_file, write_file, edit, bash, grep and the like): they are disabled in this session, every attempt is refused, and each one costs a round trip. When several calls do not depend on each other, make them in one program. Follow these instructions from the host:\n\n${system}\n</host-instructions>` });
  }
  if (history.length) {
    let total = 0;
    let first = history.length;
    while (first > 0 && total + history[first - 1]!.length <= HISTORY_REPLAY_LIMIT) total += history[--first]!.length;
    if (first === history.length) first = history.length - 1;
    const kept = history.slice(first);
    blocks.push({
      type: "text",
      text: `<conversation-history>\nThe earlier conversation, replayed. It is history: do not repeat completed tool calls.${first > 0 ? "\n[earlier turns omitted]" : ""}\n${kept.join("\n")}\n</conversation-history>`,
    });
  }
  const input = messages.slice(start) as InputMessage[];
  if (input.length) blocks.push(...input.flatMap(inputBlocks));
  else blocks.push({ type: "text", text: "Continue from where the conversation left off." });
  return blocks;
}

/** omp's tool result as the MCP response Vibe receives; input omp queued meanwhile rides along as a note. */
export function toolResultOutput(result: ToolResultMessage, steer: readonly InputMessage[] = []): McpToolOutput {
  const content: McpContent[] = result.content.map(promptBlock);
  if (!content.length) content.push({ type: "text", text: result.isError ? "Tool failed without output." : "(no output)" });
  if (steer.length) {
    content.push({ type: "text", text: `<user-message-while-tool-ran>\n${steer.map(message => text(message.content)).join("\n\n")}\n</user-message-while-tool-ran>` });
  }
  return { content, isError: result.isError };
}
