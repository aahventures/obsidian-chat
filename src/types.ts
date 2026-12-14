// ─── Settings ───────────────────────────────────────────────────────────────

export type Provider = "anthropic" | "openai" | "custom";

export interface ChatSettings {
  provider: Provider;
  apiKey: string;
  model: string;
  maxIterations: number;
  enableWebSearch: boolean;
  baseUrl: string;
  /** Typing [[ in the chat input suggests vault files and adds the closing ]]. */
  fileLinkMenu: boolean;
  /** Vault folder holding skills as `<name>/SKILL.md`. Empty for none. */
  skillsFolder: string;
  /**
   * Input size in tokens at which the provider summarizes a chat's older
   * context (Anthropic, for now). The context meter fills toward it.
   */
  compactAt: number;
  /** Print each API request and response to the developer console. */
  debugLog: boolean;
}

/** The model a request goes to when the setting is empty (as after a provider change). */
const DEFAULT_MODELS: Record<Provider, string> = {
  anthropic: "claude-sonnet-4-6",
  openai: "gpt-5.3-codex",
  custom: "deepseek-chat",
};

/**
 * The model a request with these settings goes to. Everything that depends on
 * the model (the adapters, the trim, the meter) asks this, so they agree.
 */
export function resolveModel(settings: Pick<ChatSettings, "provider" | "model">): string {
  return settings.model || DEFAULT_MODELS[settings.provider];
}

export const DEFAULT_SETTINGS: ChatSettings = {
  provider: "anthropic",
  apiKey: "",
  model: DEFAULT_MODELS.anthropic,
  maxIterations: 20,
  enableWebSearch: true,
  baseUrl: "",
  fileLinkMenu: true,
  // Off until set: a vault may already have a Skills folder that was never meant as skills.
  skillsFolder: "",
  // Where Codex compacts too. A 1M model could go on, at a cost on every request.
  compactAt: 200_000,
  debugLog: false,
};

// ─── Unified Message Format ─────────────────────────────────────────────────

export interface ContentBlock {
  /** "compaction": Anthropic's summary of everything before it, in `content`. */
  type: "text" | "tool_use" | "tool_result" | "compaction";
  text?: string;
  id?: string;
  name?: string;
  input?: Record<string, unknown>;
  tool_use_id?: string;
  content?: string;
  is_error?: boolean;
  /** On a tool_result: vault images or PDFs the tool read, for the model to see. */
  attachments?: Attachment[];
}

export interface UnifiedMessage {
  role: "user" | "assistant";
  content: string | ContentBlock[];
  /**
   * On the user's own message: the images and PDFs attached to it. Text files
   * aren't here: their contents are in `content`.
   */
  attachments?: Attachment[];
}

/**
 * A file sent with a message or a tool result, by reference: the bytes are read
 * for each request (see attachments.ts), so a saved chat stays small.
 */
export interface Attachment {
  kind: "image" | "pdf" | "text";
  /** The file's name, as shown. */
  name: string;
  mediaType: string;
  size: number;
  /**
   * Where the file is. "chat": a file in the plugin's attachments folder, by
   * name (the folder's own path differs between devices). "vault": a vault
   * path. None for a text file, whose contents went into the message.
   */
  store?: "chat" | "vault";
  path?: string;
}

// ─── Tool Definitions ───────────────────────────────────────────────────────

export interface UnifiedToolDef {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

// ─── API Response ───────────────────────────────────────────────────────────

export interface UnifiedResponse {
  content: ContentBlock[];
  stopReason: "end_turn" | "tool_use" | "max_tokens" | "stop" | string;
  usage?: {
    /** Uncached input only. Total input is this plus the two cache counts. */
    inputTokens: number;
    outputTokens: number;
    /** Input served from cache (Anthropic and OpenAI). */
    cacheReadTokens?: number;
    /** Anthropic only: input written to cache (billed at about 1.25x). */
    cacheWriteTokens?: number;
    /**
     * The response ran server-side web searches, so its input counts add up
     * every internal step and overstate the context.
     */
    multiStep?: boolean;
  };
  /** The model that answered, as the API names it. */
  model?: string;
  /** Web searches the provider ran for this response, in order. */
  searches?: WebSearch[];
  /** Pages the response's text cites, once each, in the order first cited. */
  sources?: WebSource[];
  /**
   * Where the text cites them: each citation names its text block (counting
   * only the non-empty text blocks in `content`, in order), the source by its
   * index in `sources`, and the words quoted from the page, when the provider
   * gives them (Anthropic does; OpenAI's replies link their sources inline).
   */
  citations?: Array<{ textIndex: number; source: number; quote?: string }>;
}

/**
 * A citation marker in a reply as shown: after the character at `at` in its
 * text, pointing at `sources[source]`, with the page's own words if known.
 */
export interface Cite {
  at: number;
  source: number;
  quote?: string;
}

/** What a reply shows besides its text: the pages it cites, and where. */
export interface ReplySources {
  sources: WebSource[];
  cites: Cite[];
}

/** A web page, as a search result or a citation. */
export interface WebSource {
  title: string;
  url: string;
}

/** Only http(s) pages are linked: a URL comes from the provider or a synced file. */
export function isWebUrl(url: unknown): url is string {
  return typeof url === "string" && /^https?:\/\//i.test(url);
}

/**
 * A link without the utm_ tags a provider adds to say a visit came from it
 * (OpenAI adds utm_source=openai), so the same page isn't listed twice and the
 * link opened is the page's own. Unchanged if it doesn't parse.
 */
export function withoutTracking(url: string): string {
  try {
    const parsed = new URL(url);
    const tags = [...parsed.searchParams.keys()].filter((k) => k.toLowerCase().startsWith("utm_"));
    if (tags.length === 0) return url;
    tags.forEach((k) => parsed.searchParams.delete(k));
    return parsed.toString();
  } catch {
    return url;
  }
}

/** One server-side web search: what was searched and what came back. */
export interface WebSearch {
  query: string;
  results: WebSource[];
  /** The search failed (the provider's error code), so `results` is empty. */
  error?: string;
}

// ─── Conversation Context ───────────────────────────────────────────────────

export interface ConversationContext {
  activeFile: string | null;
  activeFileContent: string | null;
  selection: string | null;
  vaultName: string;
  fileCount: number;
}

// ─── Selection Scope ────────────────────────────────────────────────────────

export interface SelectionScope {
  /** The selected text */
  text: string;
  /** Path to the file containing the selection */
  filePath: string;
}

// ─── Tool Execution ─────────────────────────────────────────────────────────

export interface ToolResult {
  result: string;
  isError: boolean;
  /**
   * The vault path the tool acted on, when it acted on exactly one file.
   *
   * Rendered as a link in the chat so a result can be navigated back to. It is
   * resolved by the executor rather than read off the tool input, because the
   * tools that fall back to the active document have no path in their input.
   */
  path?: string;
  /** The link's text, when the file name alone wouldn't say what was used (a skill's SKILL.md). */
  label?: string;
  /** Web pages the result lists (a web search's results), shown as links. */
  links?: WebSource[];
  /** Vault images or PDFs the tool read, sent for the model to see. */
  attachments?: Attachment[];
  /** Optional before/after snapshot for rendering an edit diff in the UI. */
  diff?: {
    path: string;
    before: string;
    after: string;
  };
}

// ─── Agent Loop Callbacks ───────────────────────────────────────────────────

export interface AgentCallbacks {
  onThinking: () => void;
  /** `id` is the tool_use id, so a result can be matched to its own call. */
  onToolCall: (id: string, name: string, input: Record<string, unknown>) => void;
  onToolResult: (id: string, name: string, result: ToolResult) => void;
  /** A reply's text, with the pages it cites when it cites any. */
  onResponse: (text: string, cited?: ReplySources) => void;
  onAskUser: (question: string) => Promise<string>;
  onError: (error: string) => void;
  /** History was trimmed before this turn's first call; `turns` user turns were dropped. */
  onTrim?: (turns: number) => void;
  /** The provider summarized the older context; reported before that response's text. */
  onCompacted?: () => void;
  /** The skills this turn's message named as /name that ran, for its chips. */
  onSkillsNamed?: (skills: NamedSkill[]) => void;
  /** Token usage of each API response, with the provider and model it came from. */
  onUsage?: (
    usage: NonNullable<UnifiedResponse["usage"]>,
    sentTo: { provider: Provider; model: string }
  ) => void;
}

/** A skill a message ran by naming it, as its chip shows it. */
export interface NamedSkill {
  name: string;
  description: string;
}

/** How big a session's conversation was, as of its latest API request. */
export interface ContextUsage {
  /** Every input token of that request: what the model was sent. */
  tokens: number;
  /** How many of them were read from the prompt cache, if the provider says. */
  cachedTokens?: number;
  /** The provider and model the request went to; the limit is that model's. */
  provider: Provider;
  model: string;
  /** A later response searched the web, so the context has grown since. */
  beforeSearch?: boolean;
}

// ─── Chat Sessions ──────────────────────────────────────────────────────────

/**
 * One rendered entry in a session's transcript. This is the UI-facing
 * history, replayed into the view when a session is opened; the API-facing
 * history lives separately in `AgentLoop`.
 */
export interface ChatHistoryEntry {
  /**
   * "user" | "assistant" | "error" | "tool-call" | "notice". A "tool-call" is
   * recorded when the call starts and gets its `toolResult` when it returns, so
   * a call still in flight replays as running. Older saves stored completed
   * calls as "tool-result" entries instead; those still replay. A "notice" is
   * shown to the user only and never sent to the model.
   */
  type: string;
  text?: string;
  /** On a "user" entry: the editor selection sent along with the message. */
  selection?: SelectionScope;
  /**
   * On a "user" entry: the skills it named as /name that ran. Recorded when
   * they ran, so its chips show what ran then, whatever the skills are now.
   */
  skills?: NamedSkill[];
  /**
   * On an "assistant" entry: the pages it cites, listed under it, and where
   * in the text each is cited. Saved with it; checked when drawn, as another
   * device or version may have written it.
   */
  sources?: WebSource[];
  cites?: Cite[];
  /** On a "user" entry: the files attached to it (a text file by name only). */
  attachments?: Attachment[];
  /** The tool_use id, matching a result back to its call. */
  toolId?: string;
  toolName?: string;
  toolInput?: Record<string, unknown>;
  toolResult?: ToolResult;
}

/**
 * Per-conversation OpenAI Responses API state.
 *
 * The Responses API threads multi-turn context server-side via
 * `previous_response_id`, so this MUST be per session. It used to be a
 * module-level singleton in `api/openai.ts`, which meant a second session
 * would send the first session's response id and OpenAI would splice the
 * wrong conversation in — the exact cross-session bleed sessions exist to
 * prevent, and invisible from the UI.
 */
export interface OpenAIConversationState {
  previousResponseId: string | null;
}

/**
 * Something that happened in a session, sent to the views showing it. The
 * session's own state is updated first regardless of who is listening, which
 * is what lets a run carry on while no view is showing it.
 */
export type SessionEvent =
  | { kind: "message"; entry: ChatHistoryEntry }
  | { kind: "tool-result"; toolId: string; toolName: string; result: ToolResult }
  | { kind: "thinking"; on: boolean }
  | { kind: "ask-user"; question: string }
  | { kind: "running"; running: boolean }
  /** The title changed; panes read it, and how it's shown, from the session. */
  | { kind: "title" }
  | { kind: "trimmed" }
  | { kind: "user-skills"; skills: NamedSkill[] }
  | { kind: "context" }
  | { kind: "cleared" };

/** A session as persisted to disk. */
export interface SessionSnapshot {
  id: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  chatHistory: ChatHistoryEntry[];
  agentMessages: UnifiedMessage[];
  openai: OpenAIConversationState;
}

/** Shape of `chat-state.json` since multi-session support. */
export interface PersistedChatState {
  /** 3: an untitled session's title is saved empty, where 2 saved "New chat". */
  version: 2 | 3;
  activeSessionId: string | null;
  sessions: SessionSnapshot[];
  /**
   * Ids of deleted sessions. The file syncs between devices and each save
   * keeps sessions it doesn't know about, so without these a session deleted
   * on one device would be written back by another that still has it.
   */
  deleted?: string[];
}
