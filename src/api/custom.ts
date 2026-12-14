import { requestUrl } from "obsidian";
import type {
  ChatSettings,
  UnifiedMessage,
  UnifiedToolDef,
  UnifiedResponse,
  ContentBlock,
} from "../types";
import { resolveModel } from "../types";
import { splitCachedInput } from "./usage";
import { summariesAsText } from "./compaction";
import { logApi, loggable } from "./debug";
import { dataUrl, missingAttachmentText, type LoadedAttachment } from "../attachments";

/**
 * Servers and models that turned images down this session. Whether a model
 * behind a custom endpoint has vision can't be known ahead, so images are sent
 * until one is refused; after that the chat goes on with notes in their place
 * rather than failing on every request.
 */
const noImages = new Set<string>();

/**
 * A message's images as Chat Completions parts. PDFs have no common format
 * across these servers, so a note stands in for each, as for a file that's gone
 * or an image this model refused.
 */
function fileParts(attachments: LoadedAttachment[] | undefined, images: boolean): Record<string, unknown>[] {
  return (attachments ?? []).filter((a) => a.kind !== "text").map((a) => {
    if (!a.data) return { type: "text", text: missingAttachmentText(a) };
    if (a.kind === "pdf") return { type: "text", text: `[The PDF "${a.name}" is attached, but this provider can't read PDFs.]` };
    if (!images) return { type: "text", text: `[The image "${a.name}" is attached, but this model doesn't take images.]` };
    return { type: "image_url", image_url: { url: dataUrl(a) } };
  });
}

/**
 * Sends a message to any OpenAI Chat Completions-compatible API (DeepSeek,
 * Ollama, Together, OpenRouter, etc.) via requestUrl().
 *
 * This adapter uses the /v1/chat/completions endpoint with function calling,
 * which is the most widely supported format across third-party providers.
 */
export async function sendCustomMessage(
  settings: ChatSettings,
  messages: UnifiedMessage[],
  tools: UnifiedToolDef[],
  systemPrompt: string
): Promise<UnifiedResponse> {
  const baseUrl = (settings.baseUrl || "https://api.deepseek.com").replace(/\/+$/, "");
  const model = resolveModel(settings);
  const target = `${baseUrl}|${model}`;
  const hasImages = messages.some(
    (m) =>
      m.attachments?.some((a) => a.kind === "image") ||
      (Array.isArray(m.content) && m.content.some((b) => b.attachments?.some((a) => a.kind === "image")))
  );
  const images = hasImages && !noImages.has(target);

  try {
    return await send(settings, baseUrl, model, buildMessages(messages, systemPrompt, images), tools);
  } catch (e) {
    // A request refused (not rate-limited) with images in it: most likely a model
    // without vision. Once more without them: if that works, the chat carries on.
    if (!images || !/\(4(?!29)\d\d\)/.test(e instanceof Error ? e.message : "")) throw e;
    const response = await send(settings, baseUrl, model, buildMessages(messages, systemPrompt, false), tools);
    noImages.add(target);
    return response;
  }
}

function buildMessages(
  messages: UnifiedMessage[],
  systemPrompt: string,
  images: boolean
): Record<string, unknown>[] {
  const apiMessages: Record<string, unknown>[] = [];

  // System prompt as the first message
  if (systemPrompt) {
    apiMessages.push({ role: "system", content: systemPrompt });
  }

  // Convert unified messages to OpenAI Chat Completions format. An Anthropic
  // summary from earlier in the chat goes as text.
  for (const msg of summariesAsText(messages)) {
    if (typeof msg.content === "string") {
      const files = msg.role === "user" ? fileParts(msg.attachments, images) : [];
      apiMessages.push({
        role: msg.role,
        content: files.length > 0 ? [{ type: "text", text: msg.content }, ...files] : msg.content,
      });
    } else {
      // Content blocks: tool_use (assistant) and tool_result (user)
      const textParts: string[] = [];
      const toolCalls: Record<string, unknown>[] = [];
      const toolFiles: Record<string, unknown>[] = [];

      for (const block of msg.content) {
        if (block.type === "text" && block.text) {
          textParts.push(block.text);
        } else if (block.type === "tool_use") {
          toolCalls.push({
            id: block.id,
            type: "function",
            function: {
              name: block.name,
              arguments: JSON.stringify(block.input),
            },
          });
        } else if (block.type === "tool_result") {
          apiMessages.push({
            role: "tool",
            tool_call_id: block.tool_use_id,
            content: block.content || "",
          });
          toolFiles.push(...fileParts(block.attachments, images));
        }
      }
      // A tool message carries text only, so files a tool read follow in a user message.
      if (toolFiles.length > 0) {
        apiMessages.push({
          role: "user",
          content: [{ type: "text", text: "[The files the tool results above read.]" }, ...toolFiles],
        });
      }

      if (msg.role === "assistant") {
        const hasText = textParts.length > 0;
        const hasToolCalls = toolCalls.length > 0;
        // Skip fully empty assistant turns. Emitting { content: null } with no
        // tool_calls is rejected by some OpenAI-compatible servers; when tool
        // calls are present we send "" rather than null for broad compatibility.
        if (hasText || hasToolCalls) {
          const entry: Record<string, unknown> = {
            role: "assistant",
            content: hasText ? textParts.join("") : "",
          };
          if (hasToolCalls) {
            entry.tool_calls = toolCalls;
          }
          apiMessages.push(entry);
        }
      } else if (textParts.length > 0) {
        apiMessages.push({ role: "user", content: textParts.join("") });
      }
    }
  }
  return apiMessages;
}

async function send(
  settings: ChatSettings,
  baseUrl: string,
  model: string,
  apiMessages: Record<string, unknown>[],
  tools: UnifiedToolDef[]
): Promise<UnifiedResponse> {
  const body: Record<string, unknown> = {
    model,
    messages: apiMessages,
    stream: false,
  };

  // Tools as OpenAI function calling format
  if (tools.length > 0) {
    body.tools = tools.map((t) => ({
      type: "function",
      function: {
        name: t.name,
        description: t.description,
        parameters: t.inputSchema,
      },
    }));
  }

  logApi(settings, "request", body);
  let response;
  try {
    response = await requestUrl({
      url: `${baseUrl}/v1/chat/completions`,
      method: "POST",
      headers: {
        Authorization: `Bearer ${settings.apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
      throw: false,
    });
  } catch (e: unknown) {
    const err = e as Record<string, unknown>;
    const apiMsg = (err.json as { error?: { message?: string } })?.error?.message;
    if (apiMsg) {
      throw new Error(`API error: ${apiMsg}`);
    }
    throw new Error(`Request failed: ${err.message || String(e)}`);
  }

  if (settings.debugLog) logApi(settings, "response", loggable(response));
  if (response.status !== 200) {
    const errorBody = response.json?.error?.message || `HTTP ${response.status}`;
    throw new Error(`API error (${response.status}): ${errorBody}`);
  }

  const data = response.json;
  const choice = data.choices?.[0];
  if (!choice) {
    throw new Error("No response from API");
  }

  const content: ContentBlock[] = [];

  // Extract text content
  if (choice.message?.content) {
    content.push({ type: "text", text: choice.message.content });
  }

  // Extract tool/function calls
  if (choice.message?.tool_calls) {
    for (const tc of choice.message.tool_calls) {
      let input: Record<string, unknown> = {};
      try {
        input = JSON.parse(tc.function.arguments || "{}");
      } catch {
        input = { _raw: tc.function.arguments };
      }
      content.push({
        type: "tool_use",
        id: tc.id,
        name: tc.function.name,
        input,
      });
    }
  }

  const hasToolCalls = content.some((b) => b.type === "tool_use");
  const stopReason = hasToolCalls ? "tool_use" : "end_turn";

  return {
    content,
    stopReason,
    model: typeof data.model === "string" ? data.model : undefined,
    usage: data.usage
      ? {
          // OpenAI-style servers report cached input in prompt_tokens_details,
          // DeepSeek as prompt_cache_hit_tokens; others don't say. The larger
          // wins, so a placeholder 0 in one can't hide the other.
          ...splitCachedInput(
            data.usage.prompt_tokens,
            largestCount(
              data.usage.prompt_tokens_details?.cached_tokens,
              data.usage.prompt_cache_hit_tokens
            )
          ),
          outputTokens: data.usage.completion_tokens || 0,
        }
      : undefined,
  };
}

/** The larger of the numbers given, or undefined if none is a number. */
function largestCount(...values: unknown[]): number | undefined {
  const counts = values.filter((v): v is number => typeof v === "number");
  return counts.length ? Math.max(...counts) : undefined;
}
