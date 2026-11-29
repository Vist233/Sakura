import type { Content, LlmRequest, Message } from "@sakura/kernel";
import { thinkingParameters } from "./compat.ts";
import type { ChatCompat } from "./compat.ts";

type Wire = Record<string, unknown>;
export type ResolveImage = (ref: string, mediaType: string) => Promise<string>;

export interface WireContext {
  model: string;
  compat: ChatCompat;
  resolveImage: ResolveImage;
}

const formatName = (mediaType: string): string => mediaType.replace(/^image\//, "");

/** The sentence that stands in for an image the model does not accept. The same history always gives the same sentence, so nothing is asked twice. */
function notSent(ref: string, compat: ChatCompat): string {
  const limit = compat.imageMaxBytes !== undefined ? ` up to ${Math.round((compat.imageMaxBytes / 1_000_000) * 10) / 10} MB` : "";
  return `[image ${ref} not sent: this model accepts ${compat.imageFormats.map(formatName).join(", ")}${limit}; convert it with a command and read it again]`;
}

/** The URL for an image, or a sentence for the model when it cannot be sent (a format or size the model does not accept, the file is gone, or it is on another machine): one bad image must not stop every later request. */
async function imageUrl(context: WireContext, ref: string, mediaType: string): Promise<{ url: string } | { note: string }> {
  if (!context.compat.imageFormats.includes(mediaType)) return { note: notSent(ref, context.compat) };
  try {
    const url = await context.resolveImage(ref, mediaType);
    const limit = context.compat.imageMaxBytes;
    if (limit !== undefined && ((url.length - url.indexOf(",") - 1) * 3) / 4 > limit) return { note: notSent(ref, context.compat) };
    return { url };
  } catch (error) {
    return { note: `[an image could not be read: ${ref} (${error instanceof Error ? error.message : String(error)})]` };
  }
}

const textOf = (content: Content[]): string => content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("");

async function userParts(content: Content[], context: WireContext): Promise<string | Wire[]> {
  const parts: Wire[] = [];
  for (const part of content) {
    if (part.type === "text") parts.push({ type: "text", text: part.text });
    else if (part.type === "image") {
      if (context.compat.images) {
        const resolved = await imageUrl(context, part.ref, part.mediaType);
        parts.push("url" in resolved ? { type: "image_url", image_url: { url: resolved.url } } : { type: "text", text: resolved.note });
      } else {
        parts.push({ type: "text", text: "[an image was attached but this model cannot read images]" });
      }
    }
  }
  if (parts.length === 1 && parts[0]?.type === "text") return parts[0].text as string;
  return parts;
}

/**
 * Arguments as the provider requires them: the text of one JSON object. A log written by an older version can hold other values
 * (text that is not JSON, an array); they are sent as an empty object, because one invalid call makes some providers refuse every later request.
 */
export function wireArguments(args: unknown): string {
  const isObject = (value: unknown) => typeof value === "object" && value !== null && !Array.isArray(value);
  if (typeof args === "string") {
    try {
      return isObject(JSON.parse(args)) ? args : "{}";
    } catch {
      return "{}";
    }
  }
  return isObject(args) ? JSON.stringify(args) : "{}";
}

function assistantMessage(message: Message, compat: ChatCompat): Wire {
  const wire: Wire = { role: "assistant", content: textOf(message.content) };
  const calls = message.content.flatMap((part) => (part.type === "tool_call" ? [{ id: part.id, type: "function", function: { name: part.name, arguments: wireArguments(part.args) } }] : []));
  if (calls.length > 0) wire.tool_calls = calls;
  if (compat.replayReasoning) {
    const reasoning = message.content.flatMap((part) => (part.type === "provider" && part.vendor === compat.vendor ? [String((part.data as { reasoning?: string }).reasoning ?? "")] : []));
    wire.reasoning_content = reasoning.join("");
  }
  return wire;
}

const NO_RESULT = "[No result was recorded for this call.]";

/**
 * The history as providers require it: each assistant message with calls is followed by exactly one result per call, ids are distinct within
 * a message, and no result stands alone. The kernel writes such logs; logs written by older versions can break the rule (ids repeated across
 * turns, a call left open by a cancel), and one break makes some providers refuse every later request. Missing results are filled with a note.
 */
export function pairToolResults(messages: readonly Message[]): Message[] {
  const out: Message[] = [];
  for (let index = 0; index < messages.length; index++) {
    const message = messages[index]!;
    if (message.role === "tool") continue; // a result not right after its call answers nothing the provider can see
    const hasCalls = message.role === "assistant" && message.content.some((part) => part.type === "tool_call");
    if (!hasCalls) {
      out.push(message);
      continue;
    }
    const results: Message[] = [];
    while (messages[index + 1]?.role === "tool") results.push(messages[++index]!);
    const seen = new Map<string, number>();
    const renamed = (id: string): string => {
      const count = (seen.get(id) ?? 0) + 1;
      seen.set(id, count);
      return count === 1 ? id : `${id}~${count}`;
    };
    const content = message.content.map((part) => (part.type === "tool_call" ? { ...part, id: renamed(part.id) } : part));
    const calls = content.flatMap((part) => (part.type === "tool_call" ? [part] : []));
    seen.clear();
    const answers = new Map<string, Message>();
    for (const result of results) {
      const id = renamed(result.toolCallId ?? "");
      if (calls.some((call) => call.id === id) && !answers.has(id)) answers.set(id, { ...result, toolCallId: id });
    }
    out.push({ ...message, content });
    for (const call of calls) {
      out.push(answers.get(call.id) ?? { role: "tool", toolCallId: call.id, toolName: call.name, content: [{ type: "text", text: NO_RESULT }], ts: message.ts });
    }
  }
  return out;
}

/** Turns the internal request into a Chat Completions request body. */
export async function toWireRequest(request: LlmRequest, context: WireContext): Promise<Wire> {
  const { compat } = context;
  const messages: Wire[] = [];
  if (request.system) messages.push({ role: "system", content: request.system });

  let pendingImages: Wire[] = [];
  const flushImages = () => {
    if (pendingImages.length === 0) return;
    messages.push({ role: "user", content: [{ type: "text", text: "Images from the tool results above:" }, ...pendingImages] });
    pendingImages = [];
  };

  for (const message of pairToolResults(request.messages)) {
    if (message.role !== "tool") flushImages();
    if (message.role === "user") {
      messages.push({ role: "user", content: await userParts(message.content, context) });
    } else if (message.role === "system") {
      messages.push({ role: "system", content: textOf(message.content) });
    } else if (message.role === "assistant") {
      messages.push(assistantMessage(message, compat));
    } else {
      // Tool messages carry text only; images move to a user message after the last tool result.
      const images = message.content.filter((part) => part.type === "image");
      let content = textOf(message.content);
      if (images.length > 0) {
        if (compat.images) {
          let attached = 0;
          for (const image of images) {
            if (image.type !== "image") continue;
            const resolved = await imageUrl(context, image.ref, image.mediaType);
            if ("url" in resolved) {
              pendingImages.push({ type: "image_url", image_url: { url: resolved.url } });
              attached++;
            } else content = content ? `${content}\n${resolved.note}` : resolved.note;
          }
          if (attached > 0) content = content ? `${content}\n(see attached image)` : "(see attached image)";
        } else {
          content = content ? `${content}\n[an image was returned but this model cannot read images]` : "[an image was returned but this model cannot read images]";
        }
      }
      const wire: Wire = { role: "tool", tool_call_id: message.toolCallId ?? "", content };
      if (compat.toolResultName && message.toolName) wire.name = message.toolName;
      messages.push(wire);
    }
  }
  flushImages();

  const body: Wire = { model: context.model, messages, stream: true };
  if (compat.streamUsage) body.stream_options = { include_usage: true };
  if (request.tools.length > 0) {
    body.tools = request.tools.map((tool) => ({ type: "function", function: { name: tool.name, description: tool.description, parameters: tool.parameters } }));
  }
  if (request.maxTokens !== undefined) body[compat.maxTokensField] = request.maxTokens;
  Object.assign(body, thinkingParameters(compat, request.thinking));
  return body;
}
