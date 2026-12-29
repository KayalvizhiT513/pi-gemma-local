import { appendFileSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { createRequire } from "node:module";
import { randomUUID } from "node:crypto";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { AssistantMessageEvent, Tool, ToolCall } from "@earendil-works/pi-ai";

// Resolve the same adapter and schema compiler used by the managed Pi install.
const home = homedir() + "/.pi/agent";
const version = readFileSync(home + "/install/current-version", "utf8").trim();
const load = createRequire(home + "/install/releases/" + version + "/index.js");
const root = home + "/install/releases/" + version + "/node_modules/@earendil-works/";
const { streamSimple } = load(root + "pi-ai/dist/api/openai-completions.js");
const { lazyStream, getCurrentTools } = load(root + "pi-ai/dist/index.js");
const { compile } = load(root + "pi-schema/dist/index.js");
const { formats } = load(root + "pi-schema/dist/formats/index.js");

const start = "<|tool_call>";
const quote = '<|"|>';

class CallError extends Error {
  offset: number;
  tool: string;
  constructor(reason: string, offset: number, tool: string) {
    super(reason + " at offset " + offset);
    this.offset = offset;
    this.tool = tool;
  }
}

const positions = new WeakMap<ToolCall, number>();

function readCall(text: string, pos: number) {
  const begin = pos - start.length;
  let name = "";
  function fail(reason = "Malformed Gemma call"): never { throw new CallError(reason, pos, name); }
  function space() { while (/\s/.test(text[pos] ?? "")) pos++; }
  function take(s: string) {
    space();
    if (!text.startsWith(s, pos)) return false;
    pos += s.length;
    return true;
  }
  function word() {
    space();
    const token = /^[\w.-]+/.exec(text.slice(pos))?.[0] ?? fail();
    pos += token.length;
    return token;
  }
  function value(depth: number): any {
    if (depth > 64) fail();
    if (take(quote)) {
      const end = text.indexOf(quote, pos);
      if (end < 0) fail("Missing Gemma string delimiter");
      const str = text.slice(pos, end);
      pos = end + quote.length;
      return str;
    }
    // LM Studio replay: ls{path:"."}. Accept one complete JSON string
    // in value position only. Never unescape canonical Gemma strings.
    if (text[pos] === '"') {
      const begin = pos++;
      while (pos < text.length) {
        const c = text[pos++];
        if (c === "\\") pos++;
        else if (c === '"') {
          try { return JSON.parse(text.slice(begin, pos)); }
          catch { pos = begin; fail("Invalid JSON string"); }
        }
      }
      pos = begin;
      fail("Unterminated JSON string");
    }
    if (take("{")) {
      const obj: Record<string, unknown> = {};
      if (!take("}")) {
        do {
          const key = word();
          if (Object.hasOwn(obj, key) || key === "__proto__" || !take(":")) fail();
          obj[key] = value(depth + 1);
        } while (take(","));
        if (!take("}")) fail();
      }
      return obj;
    }
    if (take("[")) {
      const items = [];
      if (!take("]")) {
        do { items.push(value(depth + 1)); } while (take(","));
        if (!take("]")) fail();
      }
      return items;
    }
    space();
    const token = /^(?:true|false|null|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?)/.exec(text.slice(pos))?.[0] ?? fail();
    pos += token.length;
    const scalar = JSON.parse(token);
    if (typeof scalar === "number" && !Number.isFinite(scalar)) fail();
    return scalar;
  }

  if (!take("call:")) fail();
  name = word();
  space();
  if (text[pos] !== "{") fail();
  const args = value(0);
  if (!take("<tool_call|>")) fail("Missing tool call terminator");
  const call: ToolCall = { type: "toolCall", id: "call_" + randomUUID(), name, arguments: args };
  positions.set(call, begin);
  return { call, end: pos };
}

// Treat ambiguous presentation as literal text for the entire turn. Check only
// prose, never command strings (which often contain quotes and backticks).
function ambiguous(prose: string) {
  // Remove only complete, simple spans inside this prose segment. A span
  // crossing a marker leaves an unmatched delimiter and vetoes the turn.
  if (/[<>\\]|``/.test(prose)) return true;
  const outside = prose.replace(/`[^`"\n]+`|"[^"`\n]+"/g, " ");
  return /["`“”‘«»「」『』\\]|(?<!\w)['’]|['’](?!\w)|~~~|^ {4}|^\t|&(?:quot|apos|gt|#34|#39);/mu.test(outside)
    || /\b(?:examples?|samples?|illustrat\w*|syntax|literal|hypothetical|quoted?|quoting|demonstrat\w*|would|could|might|if|never|not|instead|pretend|simulate|looks like|don['’]t|won['’]t|should|imagine|format|documentation|transcript|printed|verbatim|shown|display|explains?)\b|\?/i.test(prose);
}

type Part = ToolCall | { type: "text"; text: string };
function splitCalls(text: string): Part[] | null {
  const parts: Part[] = [];
  let pos = 0;
  while (pos < text.length) {
    const next = text.indexOf(start, pos);
    const prose = text.slice(pos, next < 0 ? text.length : next);
    if (ambiguous(prose) || (next >= 0 && /[:=]$/.test(prose.trimEnd()))) return null;
    if (prose) parts.push({ type: "text", text: prose });
    if (next < 0) break;
    const { call, end } = readCall(text, next + start.length);
    parts.push(call);
    pos = end;
  }
  return parts;
}

function validate(calls: ToolCall[], tools: Tool[]) {
  for (const call of calls) {
    const schema = tools.find(t => t.name === call.name)?.parameters;
    if (!schema) throw new CallError("Unknown Gemma tool " + call.name, positions.get(call)!, call.name);
    const closed = schema.properties && schema.additionalProperties === undefined
      ? { ...schema, additionalProperties: false } : schema;
    if (!compile(closed, { formats, coerce: false, unresolvedRefs: "reject" }).check(call.arguments))
      throw new CallError("Invalid arguments for " + call.name, positions.get(call)!, call.name);
  }
}

export function parseCalls(text: string, tools: Tool[]): ToolCall[] | null {
  const parts = splitCalls(text);
  if (!parts || parts.some(p => p.type === "text" && p.text.trim())) return null;
  const calls = parts.filter(p => p.type === "toolCall");
  validate(calls, tools);
  return calls.length ? calls : null;
}

// Stream plain text until a possible marker. Delay dispatch until the final
// message so trailing explanations and structured calls can veto conversion.
export async function* normalize(source: AsyncIterable<AssistantMessageEvent>, tools: Tool[]): AsyncGenerator<AssistantMessageEvent> {
  const held: AssistantMessageEvent[] = [];
  let first = -1;
  let sent = 0;
  let opening: AssistantMessageEvent | undefined;
  for await (const event of source) {
    if (event.type === "error") { yield event; return; }
    if (event.type !== "done") {
      if (first < 0) {
        if (event.type === "text_start") {
          opening = event;
          sent = 0;
          continue;
        }
        if (event.type === "text_delta" && event.delta.includes("<")) {
          first = event.contentIndex;
          if (opening) held.push(opening);
        } else {
          if (opening) { yield opening; opening = undefined; }
          if (event.type === "text_delta") sent += event.delta.length;
          yield event;
          continue;
        }
      }
      held.push(event);
      continue;
    }
    const msg = event.message;
    if (first < 0 || !msg.content.some(c => c.type === "text" && c.text.includes(start))) {
      if (opening && first < 0) yield opening;
      yield* held;
      yield event;
      return;
    }
    const native = msg.content.some(c => c.type === "toolCall");
    const replacements = new Map<number, Part[]>();
    const calls: ToolCall[] = [];
    let raw = "";
    try {
      for (const [i, block] of msg.content.entries()) {
        if (block.type !== "text") continue;
        raw = block.text;
        const parts = splitCalls(raw);
        if (!parts) { yield* held; yield event; return; }
        replacements.set(i, parts.filter(p => p.type === "text" || !native));
        for (const part of parts) if (part.type === "toolCall") calls.push(part);
        if (!native) validate(parts.filter(p => p.type === "toolCall"), tools);
      }
      if (!native && event.reason !== "stop" && event.reason !== "toolUse")
        throw new CallError("Truncated Gemma call", raw.length, calls[0]?.name ?? "");
    } catch (error) {
      if (!(error instanceof CallError)) throw error;
      const schema = tools.find(t => t.name === error.tool)?.parameters;
      if (process.env.PI_GEMMA_DEBUG === "1") {
        try {
          appendFileSync(home + "/gemma-errors.jsonl", JSON.stringify({
            raw, offset: error.offset, reason: error.message, tool: error.tool,
            expectedSchema: schema ?? null, availableTools: tools.map(t => t.name)
          }) + "\n", { mode: 0o600 });
        } catch { /* Diagnostics must never prevent recovery. */ }
      }
      yield* held;
      if (native) { yield event; return; }
      // Reject the batch atomically. Only an isolated call to a known tool
      // may request regeneration. Mixed/quoted examples stay literal.
      const retry = schema && event.reason === "stop" &&
        msg.content.filter(c => c.type === "text").length === 1 &&
        raw.trim().startsWith(start) && raw.indexOf(start, raw.indexOf(start) + start.length) < 0 &&
        raw.trimEnd().endsWith("<tool_call|>") && raw.indexOf("<tool_call|>") === raw.lastIndexOf("<tool_call|>");
      yield { type: "done", reason: "stop", message: { ...msg, stopReason: "stop",
        rawStopReason: retry ? "gemma_invalid_call" : "gemma_rejected" } };
      return;
    }
    const message = { ...msg, content: msg.content.slice(0, first),
      stopReason: "toolUse" as const, rawStopReason: "tool_calls" };
    const indices = new Map<number, number>();
    for (let i = first; i < msg.content.length; i++) {
      indices.set(i, message.content.length);
      message.content.push(...(replacements.get(i) ?? [msg.content[i]]));
    }
    const emitted = new Set<number>();
    for (const pending of held) {
      if (!("contentIndex" in pending)) continue;
      const i = pending.contentIndex;
      let contentIndex = indices.get(i)!;
      const parts = replacements.get(i);
      if (!parts) {
        yield { ...pending, partial: message, contentIndex };
        continue;
      }
      if (emitted.has(i)) continue;
      emitted.add(i);
      for (const part of parts) {
        const common = { contentIndex: contentIndex++, partial: message };
        if (part.type === "text") {
          const skip = i === first && common.contentIndex === first ? sent : 0;
          if (!skip) yield { type: "text_start", ...common };
          if (part.text.length > skip) yield { type: "text_delta", ...common, delta: part.text.slice(skip) };
          yield { type: "text_end", ...common, content: part.text };
        } else {
          yield { type: "toolcall_start", ...common };
          yield { type: "toolcall_delta", ...common, delta: JSON.stringify(part.arguments) };
          yield { type: "toolcall_end", ...common, toolCall: part };
        }
      }
    }
    yield { type: "done", reason: "toolUse", message };
    return;
  }
}

export default function register(pi: ExtensionAPI) {
  const config = JSON.parse(readFileSync(home + "/models.json", "utf8")).providers.lmstudio;
  const models = config.models.filter((m: { id: string }) => m.id === "google/gemma-4-12b-qat");
  if (!models.length) throw new Error("Gemma 4 12B QAT missing from lmstudio");
  let retried = false;
  pi.on("agent_start", () => { retried = false; });
  pi.on("turn_end", (event, ctx) => {
    const msg = event.message;
    if (retried || event.outcome !== "completed" || event.toolResults.length || ctx.signal?.aborted ||
        msg.role !== "assistant" || msg.provider !== "gemma-local" ||
        msg.rawStopReason !== "gemma_invalid_call" || msg.content.some(c => c.type === "toolCall")) return;
    retried = true;
    return {
      entries: [...event.entries,
        { type: "context_edit", targetId: event.messageEntryId, replacement: null },
        { type: "custom_message", customType: "gemma-retry", display: false,
          content: "The preceding tool call was invalid and nothing ran. Continue the original request using only registered tools and their exact schemas. Use <|\"|> delimiters for string values. If unsure, answer in prose." }
      ],
      continue: true
    };
  });
  pi.registerProvider("gemma-local", {
    ...config, models, api: "gemma-normalized",
    streamSimple(model, context, options) {
      return lazyStream(model, async () => normalize(
        streamSimple(model, context, options), getCurrentTools(context.messages)
      ), undefined, options?.signal);
    },
  });
}
