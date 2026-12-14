import { requestUrl, type RequestUrlResponse } from "obsidian";
import type {
  ChatSettings,
  UnifiedMessage,
  UnifiedToolDef,
  UnifiedResponse,
  ContentBlock,
  OpenAIConversationState,
  WebSearch,
  WebSource,
} from "../types";
import { resolveModel, isWebUrl, withoutTracking } from "../types";
import { splitCachedInput } from "./usage";
import { summariesAsText } from "./compaction";
import { logApi, loggable } from "./debug";
import { dataUrl, missingAttachmentText, type LoadedAttachment } from "../attachments";

const DEFAULT_OPENAI_URL = "https://api.openai.com";

/** Clear stored state (call on conversation clear) */
export function clearOpenAIState(state: OpenAIConversationState): void {
  state.previousResponseId = null;
}

/**
 * Sends a message to OpenAI via the Responses API (/v1/responses).
 * Uses the `previous_response_id` field for multi-turn, which lets
 * OpenAI manage conversation state server-side and avoids us having to
 * reconstruct function_call items.
 */
export async function sendOpenAIMessage(
  settings: ChatSettings,
  messages: UnifiedMessage[],
  tools: UnifiedToolDef[],
  systemPrompt: string,
  state: OpenAIConversationState
): Promise<UnifiedResponse> {
  const baseUrl = DEFAULT_OPENAI_URL;
  const model = resolveModel(settings);

  // Build input: only the NEW items for this turn
  const input = buildCurrentTurnInput(messages, state);

  const body: Record<string, unknown> = {
    model,
    input,
  };

  // Chain to previous response for multi-turn context
  if (state.previousResponseId) {
    body.previous_response_id = state.previousResponseId;
  }

  // Reasoning for reasoning-capable models
  if (/^o\d/.test(model) || /^gpt-5/.test(model)) {
    body.reasoning = { effort: "medium" };
  }

  // Tools
  const apiTools: Record<string, unknown>[] = tools.map((t) => ({
    type: "function",
    name: t.name,
    description: t.description,
    parameters: t.inputSchema,
  }));

  if (apiTools.length > 0 || settings.enableWebSearch) {
    body.tools = apiTools;
  }

  // Always send instructions (system prompt) since previous_response_id
  // doesn't carry forward the system prompt
  body.instructions = systemPrompt;

  // A search's result pages come only when asked for, with the newer
  // web_search tool. If OpenAI turns that down, the request goes again the
  // way it always did, and it isn't asked again this session: one wasted
  // request at most, never a broken chat.
  const asksForPages = settings.enableWebSearch && !pagesRefusedBy.has(model);
  let response = await postResponse(settings, baseUrl, withSearch(body, settings.enableWebSearch, asksForPages));
  if (asksForPages && response.status === 400 && refusesPages(response)) {
    const retried = await postResponse(settings, baseUrl, withSearch(body, true, false));
    // Only if that was the trouble: an error the old way too is something else.
    if (retried.status === 200) pagesRefusedBy.add(model);
    response = retried;
  }

  if (response.status !== 200) {
    const errorBody = errorMessage(response) || `HTTP ${response.status}`;
    throw new Error(`OpenAI API error (${response.status}): ${errorBody}`);
  }

  const data = response.json;

  // Store response ID for chaining
  state.previousResponseId = data.id || null;

  return fromResponsesOutput(data);
}

/**
 * The models that turned down the request for a search's result pages (one
 * may not take the newer web_search tool where another does). Not asked
 * again until Obsidian restarts.
 */
const pagesRefusedBy = new Set<string>();

/** Whether a 400 is about the result pages request: the include option or the web_search tool. */
function refusesPages(response: RequestUrlResponse): boolean {
  let param = "";
  try {
    const p = response.json?.error?.param;
    if (typeof p === "string") param = p;
  } catch {
    // Not JSON: judged by nothing, so not this.
  }
  return /include|web_search/i.test(`${errorMessage(response)} ${param}`);
}

/** The request with its web search tool: the newer one asking for result pages, or the older one. */
function withSearch(
  body: Record<string, unknown>,
  search: boolean,
  pages: boolean
): Record<string, unknown> {
  if (!search) return body;
  const tools = [...((body.tools as Record<string, unknown>[]) ?? [])];
  if (!pages) return { ...body, tools: [...tools, { type: "web_search_preview" }] };
  return {
    ...body,
    tools: [...tools, { type: "web_search" }],
    include: ["web_search_call.action.sources"],
  };
}

/** The API's error message from a failed response, if it sent one. */
function errorMessage(response: RequestUrlResponse): string {
  try {
    const message = response.json?.error?.message;
    return typeof message === "string" ? message : "";
  } catch {
    return "";
  }
}

async function postResponse(
  settings: ChatSettings,
  baseUrl: string,
  body: Record<string, unknown>
): Promise<RequestUrlResponse> {
  logApi(settings, "request", body);
  let response: RequestUrlResponse;
  try {
    response = await requestUrl({
      url: `${baseUrl}/v1/responses`,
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
      throw new Error(`OpenAI API error (${err.status}): ${apiMsg}`);
    }
    throw new Error(`OpenAI request failed (${err.status || ""}): ${err.message || String(e)}`);
  }

  if (settings.debugLog) logApi(settings, "response", loggable(response));
  return response;
}

// ─── Input Building ─────────────────────────────────────────────────────────

/** An image or PDF as a Responses API input part, or a note in its place. */
function attachmentPart(a: LoadedAttachment): Record<string, unknown> {
  if (!a.data) return { type: "input_text", text: missingAttachmentText(a) };
  if (a.kind === "pdf") return { type: "input_file", filename: a.name, file_data: dataUrl(a) };
  return { type: "input_image", image_url: dataUrl(a), detail: "auto" };
}

function fileParts(attachments: LoadedAttachment[] | undefined): Record<string, unknown>[] {
  return (attachments ?? []).filter((a) => a.kind !== "text").map(attachmentPart);
}

/** The user's message, with any images or PDFs attached to it. */
function userMessageItem(text: string, attachments: LoadedAttachment[] | undefined): Record<string, unknown> {
  const files = fileParts(attachments);
  return {
    type: "message",
    role: "user",
    content: files.length > 0 ? [{ type: "input_text", text }, ...files] : text,
  };
}

/**
 * Builds input items for the current turn only.
 * When using previous_response_id, we only need to send:
 * - On first call: the messages so far (the system prompt goes in
 *   `instructions` on every call, never into the chain, where a copy would
 *   outlive a change to it)
 * - On tool result calls: function_call_output items
 * - On follow-up user messages: user message
 */
function buildCurrentTurnInput(
  messages: UnifiedMessage[],
  state: OpenAIConversationState
): Record<string, unknown>[] {
  const items: Record<string, unknown>[] = [];

  // If no previous response (first call), include all messages
  if (!state.previousResponseId) {
    // An Anthropic summary from earlier in the chat goes as text.
    for (const msg of summariesAsText(messages)) {
      // Assistant turns are stored as content blocks, never plain strings, so
      // reading only string content would drop every reply. Tool calls and
      // results are left out rather than translated; the text around them
      // carries the conversation.
      if (typeof msg.content === "string" && msg.role === "user") {
        items.push(userMessageItem(msg.content, msg.attachments));
        continue;
      }
      const text =
        typeof msg.content === "string"
          ? msg.content
          : msg.content.filter((b) => b.type === "text").map((b) => b.text).join("");
      if (!text) continue;
      items.push({
        type: "message",
        role: msg.role === "assistant" ? "assistant" : "user",
        content: text,
      });
    }
    return items;
  }

  // For subsequent calls, only send the latest turn's items
  const lastMsg = messages[messages.length - 1];
  if (!lastMsg) return items;

  if (typeof lastMsg.content === "string") {
    items.push(userMessageItem(lastMsg.content, lastMsg.attachments));
    return items;
  }

  // Tool results
  const toolResults = lastMsg.content.filter((b) => b.type === "tool_result");
  if (toolResults.length > 0) {
    for (const tr of toolResults) {
      items.push({
        type: "function_call_output",
        call_id: tr.tool_use_id,
        output: tr.content || "",
      });
    }
    // Images and PDFs a tool read follow its output as a user message, which
    // every model with vision takes, where a file inside the output may not be.
    const files = toolResults.flatMap((tr) => fileParts(tr.attachments));
    if (files.length > 0) {
      items.push({
        type: "message",
        role: "user",
        content: [{ type: "input_text", text: "[The files the tool results above read.]" }, ...files],
      });
    }
    return items;
  }

  // Text content
  const text = lastMsg.content.filter((b) => b.type === "text").map((b) => b.text).join("");
  if (text) {
    items.push({
      type: "message",
      role: lastMsg.role === "assistant" ? "assistant" : "user",
      content: text,
    });
  }

  return items;
}

// ─── Response Parsing ───────────────────────────────────────────────────────

/** What a search action looked for: all its queries when it ran several, else its one. */
function searchQueries(action: Record<string, unknown>): string {
  const many = Array.isArray(action.queries)
    ? action.queries.filter((q): q is string => typeof q === "string" && q.trim() !== "")
    : [];
  if (many.length > 0) return many.join(" · ");
  return typeof action.query === "string" ? action.query : "";
}

function fromResponsesOutput(data: Record<string, unknown>): UnifiedResponse {
  const output = (data.output || []) as Array<Record<string, unknown>>;
  const content: ContentBlock[] = [];
  const searches: WebSearch[] = [];
  const sources = new Map<string, WebSource>();
  let hasToolCalls = false;

  for (const item of output) {
    if (item.type === "message" && Array.isArray(item.content)) {
      for (const part of item.content as Array<Record<string, unknown>>) {
        if (part.type === "output_text" && typeof part.text === "string") {
          content.push({ type: "text", text: part.text });
          // The pages the text cites.
          const annotations = Array.isArray(part.annotations)
            ? (part.annotations as Array<Record<string, unknown>>)
            : [];
          for (const a of annotations) {
            if (a.type !== "url_citation" || !isWebUrl(a.url)) continue;
            const url = withoutTracking(a.url);
            if (sources.has(url)) continue;
            sources.set(url, { title: typeof a.title === "string" && a.title ? a.title : url, url });
          }
        }
      }
    } else if (item.type === "web_search_call") {
      // The query is in `action`; its result pages in `sources`, sent only when
      // the request asks for them (withSearch).
      // Opening a page or finding text in one isn't a search: the row says which.
      const action = (item.action ?? {}) as Record<string, unknown>;
      const listed = Array.isArray(action.sources) ? (action.sources as Array<Record<string, unknown>>) : [];
      const page = isWebUrl(action.url) ? withoutTracking(action.url) : "";
      const query =
        action.type === "open_page" ? `Opened ${page || "a page"}`
        : action.type === "find" ? `Looked for "${typeof action.pattern === "string" ? action.pattern : ""}" in ${page || "a page"}`
        : searchQueries(action);
      // Opening or searching a page: that page is what it looked at.
      const results = listed
        .filter((r): r is Record<string, unknown> & { url: string } => isWebUrl(r.url))
        .map((r) => {
          const url = withoutTracking(r.url);
          return { title: typeof r.title === "string" && r.title ? r.title : url, url };
        });
      if (results.length === 0 && page && (action.type === "open_page" || action.type === "find")) {
        results.push({ title: page, url: page });
      }
      searches.push({
        query,
        results,
        ...(item.status === "failed" ? { error: "failed" } : {}),
      });
    } else if (item.type === "function_call") {
      hasToolCalls = true;
      let input: Record<string, unknown> = {};
      try {
        input = JSON.parse((item.arguments as string) || "{}");
      } catch {
        input = { _raw: item.arguments };
      }
      content.push({
        type: "tool_use",
        id: (item.call_id || item.id) as string,
        name: item.name as string,
        input,
      });
    }
  }

  const stopReason = hasToolCalls ? "tool_use" : "end_turn";
  const usage = data.usage as
    | {
        input_tokens?: number;
        output_tokens?: number;
        input_tokens_details?: { cached_tokens?: number };
      }
    | undefined;
  return {
    content,
    searches,
    sources: [...sources.values()],
    stopReason,
    model: typeof data.model === "string" ? data.model : undefined,
    usage: usage
      ? {
          ...splitCachedInput(usage.input_tokens, usage.input_tokens_details?.cached_tokens),
          outputTokens: usage.output_tokens || 0,
          multiStep: output.some((item) => item.type === "web_search_call"),
        }
      : undefined,
  };
}
