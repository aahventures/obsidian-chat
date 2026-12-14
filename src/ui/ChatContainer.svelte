<script lang="ts">
  import { tick } from "svelte";
  import type { App, Component as ObsidianComponent, TFile } from "obsidian";
  import { Keymap, MarkdownRenderer, Menu, Notice, Platform, displayTooltip, parseLinktext, prepareFuzzySearch, setIcon, setTooltip } from "obsidian";
  import type { Attachment, NamedSkill, ToolResult, SelectionScope, ContextUsage, WebSource, Cite } from "../types";
  import { isWebUrl, withoutTracking } from "../types";
  import { MAX_ATTACHMENTS, attachmentUrl, formatBytes, readPending, type PendingAttachment } from "../attachments";
  import type { ContextBudget } from "../api/compaction";
  import { lineDiff } from "../util/diff";
  import { commandAtEnd, isCommandName, sameKey, skillMentions } from "../skills/store";

  interface ChatMessage {
    id: number;
    type: "user" | "assistant" | "tool-call" | "tool-result" | "error" | "notice" | "divider" | "thinking";
    text?: string;
    toolName?: string;
    toolInput?: Record<string, unknown>;
    toolResult?: ToolResult;
    /** On a user message: the editor selection that was sent with it. */
    selection?: SelectionScope;
    /** On a user message: the skills it named that ran, shown as chips. */
    skills?: NamedSkill[];
    /** On a reply: the pages it cites, listed under it. */
    sources?: WebSource[];
    /** On a reply: where in its text each page is cited. */
    cites?: Cite[];
    /** On a user message: the files attached to it. */
    attachments?: Attachment[];
  }

  interface Props {
    app: App;
    component: ObsidianComponent;
    provider: string;
    model: string;
    /** `attachments`: files picked, pasted or dropped, not yet saved anywhere. */
    onSend: (text: string, selection: SelectionScope | null, attachments: PendingAttachment[]) => void;
    onClear: () => void;
    onStop: () => void;
    onNewSession: () => void;
    onSelectSession: (id: string) => boolean;
    onRenameSession: () => void;
    /** Asked for just before the dropdown opens, so its list is current. */
    onRefreshSessions: () => void;
    /** Whether typing [[ suggests files; read live so the setting applies at once. */
    fileLinkMenuEnabled: () => boolean;
    /** Tells which files are inside a skill, which the [[ menu leaves out. */
    skillFiles: () => (path: string) => boolean;
    /** The skills a message can name as /name to use, for the / menu. */
    listSkills: () => Promise<Array<{ name: string; description: string }>>;
  }

  let {
    app,
    component,
    provider,
    model,
    onSend,
    onClear,
    onStop,
    onNewSession,
    onSelectSession,
    onRenameSession,
    onRefreshSessions,
    fileLinkMenuEnabled,
    skillFiles,
    listSkills,
  }: Props = $props();

  let displayModel = $state("");
  // The pane's session title. Sidebar tab bars show icons only, so this is
  // what tells one chat pane from another.
  let displayTitle = $state("Chat");
  // Session switcher state, pushed in from chat-view.ts via setSessions().
  let sessions = $state<Array<{ id: string; title: string }>>([]);
  let activeSessionId = $state("");
  let messages = $state<ChatMessage[]>([]);
  let inputText = $state("");
  let inputEnabled = $state(true);
  let placeholder = $state("Ask anything...");
  /** The input is answering an ask_user question, which can't carry a selection. */
  let awaitingAnswer = $state(false);
  let messagesEl: HTMLElement | undefined = $state();
  let textareaEl: HTMLTextAreaElement | undefined = $state();
  let nextId = 0;

  // Selection scope (shown as a pill above input)
  let selection = $state<SelectionScope | null>(null);

  // Files to send with the next message, shown as chips above the input.
  let pending = $state<PendingAttachment[]>([]);
  let fileInputEl: HTMLInputElement | undefined = $state();
  /** Files are being dragged over the chat. */
  let dragging = $state(false);

  // Context meter: the latest request's size, against where that model's chat
  // compacts, or else the model's limit when known.
  let context = $state<ContextUsage | null>(null);
  let budget = $state<ContextBudget | null>(null);
  let contextLimit = $derived(budget?.limit ?? null);
  let contextPercent = $derived(
    context && contextLimit ? (context.tokens / contextLimit) * 100 : null
  );
  /** "Context 252.9k / 1M (25%)", or just the size when the limit isn't known. */
  let contextHeadline = $derived.by(() => {
    if (!context) return "";
    if (contextPercent === null) return `Context ${formatTokens(context.tokens)}`;
    // Never "0%" for some context, nor "100%" for a request that still fit.
    const pct =
      contextPercent > 0 && contextPercent < 1
        ? "<1"
        : String(contextPercent < 100 ? Math.min(Math.round(contextPercent), 99) : Math.round(contextPercent));
    return `Context ${formatTokens(context.tokens)} / ${formatTokens(contextLimit!)} (${pct}%)`;
  });
  let contextDetail = $derived.by(() => {
    if (!context) return "";
    const parts: string[] = [];
    // Some providers don't say what was cached, which isn't the same as none.
    if (context.cachedTokens !== undefined && context.tokens) {
      parts.push(`${Math.round((context.cachedTokens / context.tokens) * 100)}% read from cache`);
    }
    if (context.beforeSearch) parts.push("As of before the latest web search");
    if (budget?.compacts && contextLimit) {
      const limit = budget.modelLimit ? ` (model limit ${formatTokens(budget.modelLimit)})` : "";
      parts.push(`Compacts at ${formatTokens(contextLimit)}${limit}`);
    } else if (contextLimit === null) {
      parts.push("Model limit not available");
    }
    return parts.join(" · ");
  });
  let contextSummary = $derived(contextDetail ? `${contextHeadline} · ${contextDetail}` : contextHeadline);
  /** Circumference of the meter's ring (r = 6). */
  const RING = 2 * Math.PI * 6;

  // Sync model prop to local state (also updateable via setModel)
  $effect(() => {
    displayModel = model;
  });

  // Auto-scroll when messages change
  $effect(() => {
    // Track messages array length to trigger scroll
    messages.length;
    if (messagesEl) {
      requestAnimationFrame(() => {
        messagesEl!.scrollTop = messagesEl!.scrollHeight;
      });
    }
  });

  // ─── Public API (called from chat-view.ts / chat-modal.ts) ────────────

  export function addUserMessage(
    text: string,
    selection?: SelectionScope,
    skills?: NamedSkill[],
    attachments?: Attachment[]
  ): void {
    messages.push({ id: nextId++, type: "user", text, selection, skills, attachments });
  }

  /** The skills your last message ran, once the turn has read them: its chips. */
  export function setLastUserSkills(skills: NamedSkill[]): void {
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i].type !== "user") continue;
      messages[i] = { ...messages[i], skills };
      return;
    }
  }

  /**
   * A reply, with the pages it cites if it was saved with them. They come from
   * the saved chat, which another device or version may have written, so what
   * doesn't check out is left out rather than breaking the reply.
   */
  export function addAssistantMessage(text: string, saved?: { sources?: unknown; cites?: unknown }): void {
    const sources = recordedSources(saved?.sources);
    const cites = recordedCites(saved?.cites, sources.length, text.length);
    messages.push({ id: nextId++, type: "assistant", text, sources, cites });
  }

  function recordedSources(raw: unknown): WebSource[] {
    if (!Array.isArray(raw)) return [];
    return raw.flatMap((s) =>
      s && isWebUrl(s.url) ? [{ url: s.url, title: typeof s.title === "string" && s.title ? s.title : s.url }] : []
    );
  }

  function recordedCites(raw: unknown, sourceCount: number, textLength: number): Cite[] {
    if (!Array.isArray(raw)) return [];
    return raw.flatMap((c) => {
      const ok =
        Number.isInteger(c?.at) && c.at >= 0 && c.at <= textLength &&
        Number.isInteger(c?.source) && c.source >= 0 && c.source < sourceCount;
      if (!ok) return [];
      return [{ at: c.at, source: c.source, ...(typeof c.quote === "string" && c.quote ? { quote: c.quote } : {}) }];
    });
  }

  export function addToolCall(name: string, input: Record<string, unknown>): number {
    const id = nextId++;
    messages.push({ id, type: "tool-call", toolName: name, toolInput: input });
    return id;
  }

  export function updateToolResult(msgId: number, name: string, result: ToolResult): void {
    const msg = messages.find((m) => m.id === msgId);
    if (msg) {
      msg.type = "tool-result";
      msg.toolName = name;
      msg.toolResult = result;
    }
  }

  export function showThinking(): void {
    // Only add if not already showing
    if (!messages.some((m) => m.type === "thinking")) {
      messages.push({ id: nextId++, type: "thinking" });
    }
  }

  export function hideThinking(): void {
    const idx = messages.findIndex((m) => m.type === "thinking");
    if (idx !== -1) messages.splice(idx, 1);
  }

  export function addError(text: string): void {
    messages.push({ id: nextId++, type: "error", text });
  }

  /** A note for the user only; the model never sees it. */
  export function addNotice(text: string): void {
    messages.push({ id: nextId++, type: "notice", text });
  }

  /** Marks where the model's view of the conversation starts. */
  export function addDivider(): void {
    messages.push({ id: nextId++, type: "divider" });
  }

  /**
   * Invite an answer to a pending ask_user question. The question is rendered
   * as an ordinary assistant message by the session, and the answer goes back
   * through `onSend` like any other input, so the component holds no resolver
   * and a question can outlive the component being unmounted.
   */
  export function promptAnswer(): void {
    placeholder = "Type your answer...";
    inputEnabled = true;
    awaitingAnswer = true;
    // An answer can't use a skill.
    command = null;
    textareaEl?.focus();
  }

  export function setInputEnabled(enabled: boolean): void {
    inputEnabled = enabled;
    awaitingAnswer = false;
    placeholder = enabled ? "Ask anything..." : "Reply in progress...";
  }

  export function clearMessages(): void {
    messages = [];
    selection = null;
    hideThinking();
  }

  export function focus(): void {
    textareaEl?.focus();
  }

  /**
   * Drop whatever is half-typed. A draft belongs to the session it was typed
   * in, so it mustn't follow the view to another one.
   */
  export function clearInput(): void {
    inputText = "";
    for (const p of pending) if (p.previewUrl) URL.revokeObjectURL(p.previewUrl);
    pending = [];
    // An open menu is part of the draft too.
    closeMenus();
    resetHeight();
  }

  /** Update the model display name in the header */
  /** Replace the session list shown in the switcher. */
  export function setSessions(
    list: Array<{ id: string; title: string }>,
    activeId: string
  ): void {
    sessions = list;
    activeSessionId = activeId;
  }

  function handleSessionChange(event: Event): void {
    const select = event.currentTarget as HTMLSelectElement;
    const id = select.value;
    if (id && id !== activeSessionId && !onSelectSession(id)) {
      select.value = activeSessionId;
    }
  }

  export function setModel(name: string): void {
    displayModel = name;
  }

  /** The session's context size (null before it has sent a request) and what to measure it against. */
  export function setContext(usage: ContextUsage | null, against: ContextBudget | null): void {
    context = usage;
    budget = against;
  }

  /**
   * The meter's details in Obsidian's own menu, which already handles touch,
   * pop-out windows, Escape and closing on an outside tap.
   */
  function showContextMenu(event: MouseEvent): void {
    if (!context) return;
    const button = event.currentTarget as HTMLElement;
    const menu = new Menu();
    menu.addItem((item) => item.setTitle(contextHeadline).setIsLabel(true));
    if (contextDetail) menu.addItem((item) => item.setTitle(contextDetail).setIsLabel(true));
    // The limit is the model's that answered last, which may not be the one chosen now.
    if (context.model) menu.addItem((item) => item.setTitle(`Sent to ${context!.model}`).setIsLabel(true));
    const rect = button.getBoundingClientRect();
    menu.showAtPosition({ x: rect.left, y: rect.bottom }, button.ownerDocument);
  }

  /** Obsidian's hover tooltip (which also sets aria-label), kept in step with the text. */
  function tooltip(node: HTMLElement, text: string) {
    // 400 ms, as the skill chips and Claude Code wait; Obsidian's default is about 1 s.
    const options = { delay: 400 };
    setTooltip(node, text, options);
    return { update: (next: string) => setTooltip(node, next, options) };
  }

  /** An Obsidian (Lucide) icon. */
  function icon(node: HTMLElement, name: string) {
    setIcon(node, name);
    return { update: (next: string) => setIcon(node, next) };
  }

  /** 850, 4.2k, 252.9k, 1M, 1.2M */
  function formatTokens(n: number): string {
    const short = (x: number) => x.toFixed(1).replace(/\.0$/, "");
    if (n < 1000) return String(n);
    if (n < 999_950) return `${short(n / 1000)}k`;
    return `${short(n / 1_000_000)}M`;
  }

  export function setTitle(name: string): void {
    displayTitle = name || "Chat";
  }

  /** Set the selection scope (shows pill in UI) */
  export function setSelection(sel: SelectionScope): void {
    selection = sel;
  }

  /** Get the current selection scope */
  export function getSelection(): SelectionScope | null {
    return selection;
  }

  /** Clear the selection scope */
  export function clearSelection(): void {
    selection = null;
  }

  // ─── Internal handlers ────────────────────────────────────────────────

  function handleSend(): void {
    // The textarea stays enabled during a turn (disabling it would blur it and
    // drop the mobile keyboard), so sending is blocked here instead.
    if (!inputEnabled) return;
    const text = inputText.trim();
    // A message can be files alone; an answer can't carry files, so it needs text.
    if (!text && (awaitingAnswer || pending.length === 0)) return;

    inputText = "";
    closeMenus();
    resetHeight();
    // Restore keyboard-button focus on this explicit send, before the reply runs.
    textareaEl?.focus();

    // An answer is a tool result, not a turn, so it can't carry the selection
    // or files: leave them up for the next message instead of consuming them.
    if (awaitingAnswer) {
      onSend(text, null, []);
      return;
    }

    // Pass current selection and files and consume them (one-shot per send)
    const currentSelection = selection;
    selection = null;
    const files = pending;
    pending = [];
    // The sent message shows the saved file, not the preview.
    for (const f of files) if (f.previewUrl) URL.revokeObjectURL(f.previewUrl);
    onSend(text, currentSelection, files);
  }

  // ─── Attachments ──────────────────────────────────────────────────────
  // Files come from the paperclip (the system picker: on a phone, photos, the
  // camera or Files), a paste, or a drop. They're read now, so a file that
  // can't be sent says so at once, and saved only when the message is sent.

  async function addFiles(files: Iterable<File>): Promise<void> {
    for (const file of files) {
      if (pending.length >= MAX_ATTACHMENTS) {
        new Notice(`Up to ${MAX_ATTACHMENTS} files can go with one message.`);
        return;
      }
      try {
        pending.push(await readPending(file));
      } catch (e) {
        new Notice(e instanceof Error ? e.message : String(e));
      }
    }
  }

  function removePending(id: string): void {
    const p = pending.find((x) => x.id === id);
    if (p?.previewUrl) URL.revokeObjectURL(p.previewUrl);
    pending = pending.filter((x) => x.id !== id);
    textareaEl?.focus();
  }

  function handleFilePicked(e: Event): void {
    const input = e.currentTarget as HTMLInputElement;
    const files = [...(input.files ?? [])];
    // So picking the same file again still fires.
    input.value = "";
    void addFiles(files);
  }

  function handlePaste(e: ClipboardEvent): void {
    const files = [...(e.clipboardData?.files ?? [])];
    // Text pastes as always; only a paste with files (a screenshot, a copied image) is taken.
    if (files.length === 0) return;
    e.preventDefault();
    void addFiles(files);
  }

  const hasFiles = (e: DragEvent) => !!e.dataTransfer && [...e.dataTransfer.types].includes("Files");

  function handleDragOver(e: DragEvent): void {
    if (!hasFiles(e)) return;
    e.preventDefault();
    if (e.dataTransfer) e.dataTransfer.dropEffect = "copy";
    dragging = true;
  }

  function handleDragLeave(e: DragEvent): void {
    // Leaving for a child of the chat isn't leaving it.
    const to = e.relatedTarget as Node | null;
    if (!to || !(e.currentTarget as HTMLElement).contains(to)) dragging = false;
  }

  function handleDrop(e: DragEvent): void {
    dragging = false;
    if (!hasFiles(e)) return;
    e.preventDefault();
    void addFiles([...(e.dataTransfer?.files ?? [])]);
  }

  /** A sent image: a vault file opens; one attached in the chat grows to the pane's width. */
  function openAttachment(a: Attachment, e: MouseEvent): void {
    if (a.store === "vault" && a.path) {
      openPath(a.path, e);
      return;
    }
    (e.currentTarget as HTMLElement).toggleClass("ochat-attachment-expanded", !(e.currentTarget as HTMLElement).hasClass("ochat-attachment-expanded"));
  }

  function attachmentTitle(a: { name: string; size: number }): string {
    return `${a.name} · ${formatBytes(a.size)}`;
  }

  // ─── [[ file links ────────────────────────────────────────────────────
  // Typing [[ adds the closing ]] and opens a menu of vault files, filtered by
  // what's between the brackets (spaces included). Picking one completes the
  // link in the text, so it reads in the sentence and the model sees the note.

  const MENTION_LIMIT = 8;

  /** The [[query being typed at the caret, or null. `start` is the index of the [[. */
  let mention = $state<{ start: number; query: string } | null>(null);
  /** A [[ escaped out of: stays plain text until the caret leaves it. */
  let dismissedStart = -1;
  let menuEl: HTMLElement | undefined = $state();
  /**
   * The /name being typed at the caret, or null: at the start of the message or
   * after a space, as in Claude Code. `start` is the index of the /.
   */
  let command = $state<{ start: number; query: string } | null>(null);
  /** A / escaped out of: its menu stays shut until the caret leaves its word. */
  let commandDismissedAt = -1;

  /** A row in the menu above the input: a file for [[, a skill for /. */
  interface MenuItem {
    key: string;
    name: string;
    detail: string;
    pick: () => void;
  }

  let menuIndex = $state(0);
  const menuItems = $derived<MenuItem[]>(
    mention ? fileItems(mention.query) : command ? skillItems(command.query) : []
  );
  const menuOpen = $derived(menuItems.length > 0);

  function fileItems(query: string): MenuItem[] {
    return searchFiles(query).map((file) => ({
      key: file.path,
      name: file.name,
      detail: file.parent?.path === "/" ? "" : (file.parent?.path ?? ""),
      pick: () => confirmMention(file),
    }));
  }

  /** Close both menus and forget what was escaped out of: the draft's gone or sent. */
  function closeMenus(): void {
    mention = null;
    dismissedStart = -1;
    command = null;
    commandDismissedAt = -1;
  }

  /** What typing or moving the caret does to the menus. */
  function updateMenus(typing: boolean): void {
    updateMention(typing);
    updateCommand(typing);
  }

  /**
   * Keep the highlighted row visible. Only the arrow keys call this: scrolling
   * on hover would move the list under the pointer and fire more hovers.
   */
  function scrollSelectedIntoView(): void {
    void tick().then(() => {
      menuEl?.querySelector(".ochat-mention-selected")?.scrollIntoView({ block: "nearest" });
    });
  }

  function searchFiles(query: string): TFile[] {
    // Worked out once per search, not per file.
    const inSkill = skillFiles();
    const files = app.vault.getFiles().filter((f) => !inSkill(f.path));
    // No query yet: what you touched last is the likeliest target.
    if (!query) {
      return [...files].sort((a, b) => b.stat.mtime - a.stat.mtime).slice(0, MENTION_LIMIT);
    }
    // Same matcher as the Quick Switcher, run over the full path so
    // "src/agent/" narrows by folder too and spaces match separate words.
    const match = prepareFuzzySearch(query);
    const scored: { file: TFile; score: number }[] = [];
    for (const file of files) {
      const result = match(file.path);
      if (result) scored.push({ file, score: result.score });
    }
    return scored
      .sort((a, b) => b.score - a.score)
      .slice(0, MENTION_LIMIT)
      .map((s) => s.file);
  }

  /**
   * Look for an unclosed [[ before the caret and open, update or close the menu.
   * Only typing opens it. Moving the caret (arrows, a click) can close or refine
   * a menu that's already open, but never opens one or hops it to another link,
   * as in Obsidian: otherwise Enter inside a finished link would pick a file.
   */
  function updateMention(typing: boolean): void {
    if (!textareaEl || !fileLinkMenuEnabled()) {
      mention = null;
      return;
    }
    const before = textareaEl.value.slice(0, textareaEl.selectionStart);
    const m = /\[\[([^[\]\n]*)$/.exec(before);
    if (!m) {
      mention = null;
      dismissedStart = -1;
      return;
    }
    const start = m.index;
    if (!typing && mention?.start !== start) {
      mention = null;
      return;
    }
    if (start === dismissedStart) {
      mention = null;
      return;
    }
    if (mention?.start === start && mention.query === m[1]) return;
    menuIndex = 0;
    if (menuEl) menuEl.scrollTop = 0;
    mention = { start, query: m[1] };
  }

  // ─── /name skills ─────────────────────────────────────────────────────
  // A message naming /name, at the start or after a space, uses that skill (the
  // agent loop reads it in). Typing / there opens a menu of skills, filtered by
  // what follows; store.ts reads /words for both, so they agree.

  /** The skills, read each time the menu opens; it shows once they're in. */
  // Raw: replaced whole, never changed in place, so no deep proxies.
  let skillList = $state.raw<Array<{ name: string; description: string }>>([]);
  let skillsRequest = 0;

  /** Same rules as the [[ menu: only typing opens it. An answer to a question can't use a skill. */
  function updateCommand(typing: boolean): void {
    // An answer can't use a skill, and "/[[" is the [[ menu's.
    if (!textareaEl || awaitingAnswer || mention) {
      command = null;
      return;
    }
    const before = textareaEl.value.slice(0, textareaEl.selectionStart);
    // The /word the caret ends; a name is one word, so a space closes the menu.
    const at = commandAtEnd(before);
    if (!at) commandDismissedAt = -1;
    // Moving the caret never opens it or moves it to another /word, as with [[.
    if (!at || at.start === commandDismissedAt || (!typing && command?.start !== at.start)) {
      command = null;
      return;
    }
    const { start, word } = at;
    if (command?.start === start && command.query === word) return;
    if (!command) loadSkills();
    menuIndex = 0;
    if (menuEl) menuEl.scrollTop = 0;
    command = { start, query: word };
  }

  function loadSkills(): void {
    const request = ++skillsRequest;
    skillList = [];
    listSkills()
      .then((list) => {
        if (request === skillsRequest) skillList = list;
      })
      .catch((e) => console.warn("Obsidian Chat: couldn't read skills for the / menu", e));
  }

  /**
   * Skills whose name starts with the query, in the store's name order (so the
   * one it names exactly comes first). Only a start: a match inside a name would let
   * Tab or Enter turn "/etc" into "/sketch" (it can still become "/etcetera"). A name with a space can't be typed as
   * /name, so it isn't offered.
   */
  function skillItems(query: string): MenuItem[] {
    const q = sameKey(query);
    return skillList
      .filter((s) => isCommandName(s.name) && sameKey(s.name).startsWith(q))
      .map((skill) => ({
        key: skill.name,
        name: `/${skill.name}`,
        detail: skill.description,
        pick: () => confirmCommand(skill.name),
      }));
  }

  /** Complete the name (Tab, Enter or a click): /wri becomes /write-in-my-voice and a space, caret after it. */
  function confirmCommand(name: string): void {
    if (!command || !textareaEl) return;
    // The query is the text from the / to the caret. When there is one, the
    // rest of the word the caret is in goes too, as the [[ menu replaces a
    // whole link; a / typed in front of a word leaves the word alone.
    const { start, query } = command;
    const after = inputText.slice(start + 1 + query.length);
    const rest = query ? after.replace(/^\S+/, "") : after;
    const spaced = /^\s/.test(rest);
    inputText = `${inputText.slice(0, start)}/${name}${spaced ? rest : " " + rest}`;
    command = null;
    // After the space it added, or right after the name when whitespace was there.
    const end = start + name.length + (spaced ? 1 : 2);
    void tick().then(() => {
      textareaEl?.focus();
      textareaEl?.setSelectionRange(end, end);
      autoGrow();
    });
  }

  /** Complete the link: [[query]] becomes [[Note name]], caret after it. */
  function confirmMention(file: TFile): void {
    if (!mention || !textareaEl) return;
    const { start, query } = mention;
    const head = inputText.slice(0, start);
    // Replace the whole [[...]] when it's closed, even with the caret mid-query
    // (the query is only the text before the caret). The closing ]] was added
    // when [[ was typed, so this also keeps it from doubling.
    const closed = /^[^[\]\n]*\]\]/.exec(inputText.slice(start + 2));
    const linkEnd = closed ? start + 2 + closed[0].length : start + 2 + query.length;
    const tail = inputText.slice(linkEnd);
    // Obsidian's own link text: just the name, with the folder only when two
    // files share it. The tools that read, edit or open a note resolve it.
    const link = `[[${app.metadataCache.fileToLinktext(file, "")}]]`;
    inputText = head + link + tail;
    mention = null;
    const end = head.length + link.length;
    void tick().then(() => {
      textareaEl?.focus();
      textareaEl?.setSelectionRange(end, end);
      autoGrow();
    });
  }

  function handleKeydown(e: KeyboardEvent): void {
    // Enter confirms an IME candidate (CJK input); it must not send. keyCode
    // 229 covers browsers that fire keydown after compositionend.
    if (e.isComposing || e.keyCode === 229) return;

    // Backspacing the [[ typed just before its auto-added ]] removes all four
    // brackets, so the ]] isn't left behind. Brackets typed by hand ([], [ ])
    // get a normal Backspace.
    if (
      e.key === "Backspace" &&
      fileLinkMenuEnabled() &&
      textareaEl &&
      textareaEl.selectionStart === textareaEl.selectionEnd
    ) {
      const caret = textareaEl.selectionStart;
      const value = textareaEl.value;
      if (value.slice(caret - 2, caret + 2) === "[[]]") {
        e.preventDefault();
        inputText = value.slice(0, caret - 2) + value.slice(caret + 2);
        void tick().then(() => {
          textareaEl?.setSelectionRange(caret - 2, caret - 2);
          updateMenus(false);
        });
        return;
      }
    }

    // Turned off while the [[ menu was open: it goes, and keys act as usual.
    if (mention && !fileLinkMenuEnabled()) mention = null;
    if (menuOpen) {
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        const n = menuItems.length;
        menuIndex = (menuIndex + (e.key === "ArrowDown" ? 1 : n - 1)) % n;
        scrollSelectedIntoView();
        return;
      }
      // Tab completes in both menus. Enter does too, as in Claude Code, except
      // for a / later in the message, where it sends; a name typed in full
      // completes as well, and the menu is gone once a space follows it, so the
      // next Enter sends. Shift+Enter still starts a new line.
      // "At the start" as the loop sees it: the message is trimmed when sent.
      const enterPicks = mention !== null || (command !== null && inputText.slice(0, command.start).trim() === "");
      if ((e.key === "Enter" && !e.shiftKey && enterPicks) || e.key === "Tab") {
        e.preventDefault();
        // The list can shrink under the highlighted row (a file deleted mid-typing).
        menuItems[menuIndex]?.pick();
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        if (mention) {
          dismissedStart = mention.start;
          mention = null;
        } else {
          commandDismissedAt = command?.start ?? -1;
          command = null;
        }
        return;
      }
    }
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      handleSend();
    }
  }

  function handleInput(e: Event): void {
    // Off: [[ is plain text, and the vault is never scanned (updateMention
    // closes its menu); the / menu still works.
    if (!fileLinkMenuEnabled()) {
      autoGrow();
      updateMenus(true);
      return;
    }
    const ie = e as InputEvent;
    // Typing the second [ adds the closing ]], as Obsidian's editor does. Keyed
    // on the typed character, not the input type: some mobile keyboards report
    // punctuation as composition input.
    if (textareaEl && ie.data === "[") {
      const caret = textareaEl.selectionStart;
      const value = textareaEl.value;
      if (value.slice(caret - 2, caret) === "[[" && !value.slice(caret).startsWith("]]")) {
        inputText = value.slice(0, caret) + "]]" + value.slice(caret);
        // Setting the value moves the caret to the end; put it between the brackets.
        void tick().then(() => textareaEl?.setSelectionRange(caret, caret));
      }
    }
    autoGrow();
    updateMenus(true);
  }

  /**
   * Tapping send/stop shouldn't pull focus (and the mobile keyboard) off the
   * textarea. Focus moves as the default action of mousedown (touch taps fire
   * a compat one), so that is what has to be cancelled, not pointerdown.
   */
  function keepFocus(e: MouseEvent): void {
    e.preventDefault();
  }

  function autoGrow(): void {
    if (!textareaEl) return;
    textareaEl.style.height = "auto";
    textareaEl.style.height = Math.min(textareaEl.scrollHeight, 300) + "px";
  }

  function resetHeight(): void {
    if (!textareaEl) return;
    textareaEl.style.height = "auto";
  }

  // Render markdown into a DOM node using Obsidian's renderer
  function renderMarkdown(node: HTMLElement, text: string): void {
    node.empty();
    void MarkdownRenderer.render(app, text, node, "", component).then(() => untrackLinks(node));
  }

  /**
   * Web links in rendered text without the utm_ tags a provider adds (OpenAI's
   * replies link pages with utm_source=openai), so the page opened is the
   * page's own. On screen only: the saved text stays as the model wrote it.
   */
  function untrackLinks(el: HTMLElement): void {
    el.querySelectorAll<HTMLAnchorElement>("a.external-link[href]").forEach((a) => {
      const href = a.getAttribute("href") ?? "";
      if (!isWebUrl(href)) return;
      const clean = withoutTracking(href);
      if (clean === href) return;
      a.setAttribute("href", clean);
      if (a.textContent === href) a.textContent = clean;
    });
  }

  /**
   * Your message as sent, from its raw text in one pass: [[links]] become
   * clickable links and each /name that ran a skill a chip with its
   * description (on hover, or a tap on a phone); the rest stays as typed. Not
   * rendered as markdown: rendering moves the spaces, lines and code edges
   * the loop's /name rule reads, so chips found in it disagreed with what ran.
   * The skills are the ones recorded as run with the message, so an answer to
   * a question, or a skill added or removed since, changes nothing.
   */
  function userText(node: HTMLElement, arg: { text: string; skills: unknown }) {
    const draw = ({ text, skills }: typeof arg) => node.replaceChildren(userParts(text, skills));
    draw(arg);
    node.addEventListener("click", handleLinkClick);
    node.addEventListener("auxclick", handleLinkClick);
    return {
      update: draw,
      destroy() {
        node.removeEventListener("click", handleLinkClick);
        node.removeEventListener("auxclick", handleLinkClick);
      },
    };
  }

  /** A message's text with its [[links]] and chips in place. */
  function userParts(text: string, skills: unknown): DocumentFragment {
    const parts: Array<{ start: number; end: number; add: (into: DocumentFragment) => void }> = [];
    for (const c of skillMentions(recordedSkills(skills), text)) {
      parts.push({ start: c.start, end: c.end, add: (into) => fillChip(into.createSpan({ cls: "ochat-skill-chip" }), text.slice(c.start, c.end), c.skill) });
    }
    // A chip is what ran, so it wins: a link with a /name that ran in it stays as typed.
    const hasChip = (start: number, end: number) => parts.some((p) => p.start < end && p.end > start);
    for (const m of text.matchAll(/\[\[([^[\]\n]+)\]\]/g)) {
      // [[Note|]] has no alias, so it shows the note; a | after the alias is part of
      // it. In a table the bar is written "\\|": the backslash isn't the note's.
      const bar = m[1].indexOf("|");
      const target = (bar < 0 ? m[1] : m[1].slice(0, bar)).replace(/\\$/, "").trim();
      const alias = bar < 0 ? "" : m[1].slice(bar + 1).trim();
      const end = m.index + m[0].length;
      // [[|alias]] opens nothing, so it isn't made a link.
      if (!target || hasChip(m.index, end)) continue;
      parts.push({ start: m.index, end, add: (into) => addLink(into, target, alias) });
    }
    parts.sort((a, b) => a.start - b.start);
    const out = document.createDocumentFragment();
    let at = 0;
    for (const p of parts) {
      out.append(text.slice(at, p.start));
      p.add(out);
      at = p.end;
    }
    out.append(text.slice(at));
    return out;
  }

  /** A [[link]] as Obsidian shows one: its alias, or "Note > Heading" for a subpath. */
  function addLink(into: DocumentFragment, target: string, alias: string): void {
    const { path, subpath } = parseLinktext(target);
    const shown = alias || [path, ...subpath.split("#").filter(Boolean).map((s) => s.replace(/^\^/, ""))].filter(Boolean).join(" > ");
    into.createEl("a", { cls: "internal-link", text: shown, attr: { "data-href": target, href: target } });
  }

  /**
   * A message's recorded skills, from the saved chat, which another device or
   * version may have written: a malformed entry is left out rather than
   * breaking the message.
   */
  function recordedSkills(skills: unknown): NamedSkill[] {
    return Array.isArray(skills)
      ? skills.filter((s): s is NamedSkill => typeof s?.name === "string" && typeof s?.description === "string")
      : [];
  }

  /** A chip's text and its description, on hover or (on a phone, which has none) a tap. */
  function fillChip(el: HTMLElement, label: string, skill: NamedSkill): void {
    el.setText(label);
    const tip = `/${skill.name}\n${skill.description}`;
    // 400 ms and above, as in Claude Code (Obsidian's default wait is longer).
    setTooltip(el, tip, { delay: 400, placement: "top" });
    // A phone has no hover, so a tap shows it (displayTooltip is Obsidian 1.8.7+;
    // before that a tap shows nothing). Not on desktop, where hover already does.
    if (Platform.isMobile && typeof displayTooltip === "function") {
      el.addEventListener("click", () => displayTooltip(el, tip, { placement: "top" }));
    }
  }

  /**
   * Stand-ins for citation markers while the text is rendered: one private-use
   * character each, which markdown leaves alone and a code highlighter can't
   * split. Swapped for the markers once the text is in the page.
   */
  const MARKER_BASE = 0xe100;
  const MARKER_MAX = 0x400;
  const MARKER_CHARS = /[\ue100-\ue4ff]/;

  /**
   * A reply rendered as markdown with a numbered marker after each passage
   * that cites a page. Hover (or tap, on a phone) shows the page and the words
   * quoted from it; a click points out the page in the Sources list below.
   */
  function citedMarkdown(node: HTMLElement, arg: { text: string; sources: WebSource[]; cites: Cite[] }) {
    let drawn = 0;
    const draw = async ({ text, sources, cites }: typeof arg) => {
      const run = ++drawn;
      const shown = cites.slice(0, MARKER_MAX);
      // The markers at each spot, in order.
      const spots = new Map<number, string>();
      shown.forEach((c, i) => spots.set(c.at, (spots.get(c.at) ?? "") + String.fromCharCode(MARKER_BASE + i)));
      // From the end, so the offsets still ahead are unchanged.
      let marked = text;
      for (const [at, chars] of [...spots].sort((a, b) => b[0] - a[0])) {
        const before = marked.slice(0, at);
        const line = before.slice(before.lastIndexOf("\n") + 1);
        if (/^\s*(`{3,}|~{3,})/.test(line)) {
          // After a code fence a marker on the same line would stop it closing,
          // so it goes on a line of its own.
          marked = before + "\n\n" + chars + marked.slice(at);
        } else if (/^\s*\|.*\|\s*$/.test(line)) {
          // At the end of a table row: inside its last cell, so the table holds.
          const pipe = before.lastIndexOf("|");
          marked = before.slice(0, pipe) + chars + before.slice(pipe) + marked.slice(at);
        } else {
          marked = before + chars + marked.slice(at);
        }
      }
      // Off the page until it's done, so a draw that's been overtaken can't
      // add to the node after a newer one has filled it.
      const drawnEl = createDiv();
      await MarkdownRenderer.render(app, marked, drawnEl, "", component);
      if (run !== drawn) return;
      placeMarkers(drawnEl, shown, sources);
      untrackLinks(drawnEl);
      node.replaceChildren(...Array.from(drawnEl.childNodes));
    };
    void draw(arg);
    node.addEventListener("click", handleLinkClick);
    node.addEventListener("auxclick", handleLinkClick);
    return {
      update(next: typeof arg) {
        void draw(next);
      },
      destroy() {
        drawn++;
        node.removeEventListener("click", handleLinkClick);
        node.removeEventListener("auxclick", handleLinkClick);
      },
    };
  }

  /** Swap each stand-in character in the rendered reply for its marker. */
  function placeMarkers(node: HTMLElement, cites: Cite[], sources: WebSource[]): void {
    const walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
    const found: Text[] = [];
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      if (MARKER_CHARS.test(n.nodeValue ?? "")) found.push(n as Text);
    }
    for (const textNode of found) {
      const value = textNode.nodeValue ?? "";
      const out = document.createDocumentFragment();
      let plain = "";
      for (const ch of value) {
        const i = ch.charCodeAt(0) - MARKER_BASE;
        if (i < 0 || i >= MARKER_MAX) {
          plain += ch;
          continue;
        }
        out.append(plain);
        plain = "";
        const cite = cites[i];
        const source = cite && sources[cite.source];
        if (source) out.append(citeMarker(cite, source));
      }
      out.append(plain);
      textNode.replaceWith(out);
    }
  }

  /** One citation marker: the page's number in the Sources list. */
  function citeMarker(cite: Cite, source: WebSource): HTMLElement {
    const el = createEl("sup", { cls: "ochat-cite", text: String(cite.source + 1) });
    el.dataset.source = String(cite.source);
    const words = cite.quote ? plainQuote(cite.quote) : "";
    const quote = words ? `\n“${words.length > 300 ? words.slice(0, 299) + "…" : words}”` : "";
    const tip = `${source.title}\n${hostOf(source.url)}${quote}`;
    setTooltip(el, tip, { delay: 300, placement: "top", classes: ["ochat-cite-tooltip"] });
    // Whether its quote was showing when the finger went down: Obsidian closes
    // a tooltip as the finger lifts, before the tap arrives.
    let showingAtPress = false;
    el.addEventListener("pointerdown", () => {
      showingAtPress = !!el.doc.querySelector(".tooltip.ochat-cite-tooltip");
    });
    el.addEventListener("click", (e) => {
      // Not the link it may sit inside.
      e.preventDefault();
      e.stopPropagation();
      // A phone has no hover, so the first tap shows what hovering would, and
      // a second tap on the same marker goes to its page, as a click does.
      if (Platform.isMobile && typeof displayTooltip === "function" && !(showingAtPress && tappedCite === el)) {
        tappedCite = el;
        displayTooltip(el, tip, { placement: "top", classes: ["ochat-cite-tooltip"] });
        pointOutSource(el, cite.source, false);
        return;
      }
      tappedCite = null;
      hideCiteTooltip(el.doc);
      pointOutSource(el, cite.source, true);
    });
    return el;
  }

  /** The marker whose quote a tap showed, so a second tap on it goes to its page. */
  let tappedCite: HTMLElement | null = null;

  /**
   * Close a marker's tooltip. Obsidian leaves one up while the chat scrolls,
   * pointing at where the marker was, and has no call to close it, so it's
   * removed (each one shown is a new element).
   */
  function hideCiteTooltip(doc: Document): void {
    doc.querySelectorAll(".tooltip.ochat-cite-tooltip").forEach((t) => t.remove());
  }

  /**
   * A quote as words: Anthropic quotes the page's own markdown, so its
   * heading marks, list dashes, emphasis and link syntax would show as typed.
   */
  function plainQuote(quote: string): string {
    return quote
      .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
      .replace(/^\s*([-*+]|>|\d+\.)\s+/gm, "")
      .replace(/(^|\s)#{1,6}\s+/g, "$1")
      .replace(/(\*\*|__|`)/g, "")
      .replace(/\s+/g, " ")
      .trim();
  }

  /** Flash the page a marker cites in its reply's Sources list, scrolling to it on request. */
  function pointOutSource(marker: HTMLElement, source: number, scroll: boolean): void {
    const row = marker.closest(".ochat-assistant-msg")?.querySelector<HTMLElement>(`.ochat-sources li[data-source="${source}"]`);
    if (!row) return;
    if (scroll) row.scrollIntoView({ block: "nearest", behavior: "smooth" });
    row.removeClass("is-flashing");
    // Restart the animation if it's still running from a click before.
    void row.offsetWidth;
    row.addClass("is-flashing");
    window.setTimeout(() => row.removeClass("is-flashing"), 1600);
  }

  /** While a source is hovered, light up the markers in its reply that cite it. */
  function markCites(row: HTMLElement, source: number, on: boolean): void {
    const reply = row.closest(".ochat-assistant-msg");
    reply?.querySelectorAll<HTMLElement>(`.ochat-cite[data-source="${source}"]`).forEach((m) => m.toggleClass("is-active", on));
  }

  // Use action for markdown rendering
  function markdown(node: HTMLElement, text: string) {
    renderMarkdown(node, text);
    // Obsidian only resolves internal links for panes that are backed by a
    // file; a chat pane is not one, so rendered [[wikilinks]] and relative
    // markdown links sit there inert unless we navigate them ourselves.
    node.addEventListener("click", handleLinkClick);
    node.addEventListener("auxclick", handleLinkClick);
    return {
      update(newText: string) {
        renderMarkdown(node, newText);
      },
      destroy() {
        node.removeEventListener("click", handleLinkClick);
        node.removeEventListener("auxclick", handleLinkClick);
      },
    };
  }

  /**
   * Which pane a click asks for: mod-click a new tab or split, middle-click a
   * new tab, plain click the last-used main-area pane. Same rules as
   * Obsidian's own links, so the chat does not feel like an exception.
   */
  function panePreference(event: MouseEvent): ReturnType<typeof Keymap.isModEvent> {
    return event.button === 1 ? "tab" : Keymap.isModEvent(event);
  }

  /**
   * Open an internal link clicked inside a rendered message.
   *
   * External links are left alone — the browser and Obsidian already handle
   * those. Links are resolved against the note you are currently looking at,
   * which is what makes a bare `[[Note]]` behave the way it would in that
   * note, and are checked before opening so a link to something that is not
   * in the vault says so instead of creating an empty note.
   */
  function handleLinkClick(event: MouseEvent): void {
    // auxclick covers every non-primary button; only middle-click navigates.
    if (event.type === "auxclick" && event.button !== 1) return;

    const anchor = (event.target as HTMLElement | null)?.closest("a");
    if (!anchor) return;

    // data-href is what Obsidian puts the link target in; requiring it (or the
    // internal-link class) keeps footnote and tag anchors out of here.
    const raw = anchor.getAttribute("data-href");
    const href = raw ?? (anchor.classList.contains("internal-link") ? anchor.getAttribute("href") : null);
    if (!href) return;

    // Stop here rather than let the click bubble on to anything else.
    event.preventDefault();
    event.stopPropagation();

    const sourcePath = app.workspace.getActiveFile()?.path ?? "";
    // Obsidian decodes Markdown links during rendering; wikilinks stay
    // literal. Decoding again could silently open a different note.
    const target = href.split("#")[0];
    // An empty target resolves to the source note, or null when there is no
    // active note. Validate it too so openLinkText cannot create a new file.
    if (app.metadataCache.getFirstLinkpathDest(target, sourcePath) === null) {
      new Notice(target ? `No note matching "${target}" in the vault.` : "No active note for this link.");
      return;
    }

    void app.workspace.openLinkText(href, sourcePath, panePreference(event));
  }

  function formatToolName(name: string): string {
    return name.replace(/_/g, " ");
  }

  /**
   * Open a web page in the system browser. Obsidian routes window.open there on
   * desktop and mobile; a bare target="_blank" isn't reliable in the mobile WebView.
   */
  function openExternal(url: string, event: MouseEvent): void {
    event.preventDefault();
    window.open(url, "_blank");
  }

  /**
   * A label for a page that has no title (OpenAI's search results are bare
   * addresses): its site and path, as `obsidian.md › changelog › v1-16`,
   * which reads better than the full URL and already says the site. None
   * when the page has a title of its own.
   */
  function untitledLabel(page: WebSource): string | null {
    if (page.title && page.title !== page.url) return null;
    try {
      const url = new URL(page.url);
      const parts = url.pathname.split("/").filter(Boolean).map((p) => {
        try {
          return decodeURIComponent(p);
        } catch {
          return p;
        }
      });
      // The query too, as it can be what tells two pages apart (watch?v=…).
      const query = withoutTracking(page.url).includes("?") ? new URL(withoutTracking(page.url)).search : "";
      const label = [url.hostname.replace(/^www\./, ""), ...parts].join(" › ") + query;
      const n = pdfPage(url.hash);
      return (label.length > 90 ? label.slice(0, 89) + "…" : label) + (n ? `, p. ${n}` : "");
    } catch {
      return page.url;
    }
  }

  /** A titled page's label: its title, and which page of a PDF the link opens at. */
  function titledLabel(page: WebSource): string {
    let n: string | null = null;
    try {
      n = pdfPage(new URL(page.url).hash);
    } catch {
      // Not a URL that parses: the title alone.
    }
    return n ? `${page.title} (p. ${n})` : page.title;
  }

  /**
   * The page a link to a PDF opens at (`#page=15`), so results from one PDF
   * don't all read the same.
   */
  function pdfPage(hash: string): string | null {
    return /^#page=(\d+)/i.exec(hash)?.[1] ?? null;
  }

  /** A link's site, so a result list shows where each page is from. */
  function hostOf(url: string): string {
    try {
      return new URL(url).hostname.replace(/^www\./, "");
    } catch {
      return "";
    }
  }

  /**
   * Short, readable label for a vault path: the file name, without the `.md`
   * that every note carries. The full path stays in the link's tooltip.
   */
  function fileLabel(path: string): string {
    const name = path.split("/").pop() ?? path;
    return name.endsWith(".md") ? name.slice(0, -3) : name;
  }

  /**
   * Open the note a tool touched, so a result can be navigated back to.
   *
   * `getLeaf()` with the event's modifiers matches Obsidian's own links —
   * plain click reuses the last main-area pane, mod-click opens a tab/split.
   */
  function openPath(path: string, event: MouseEvent): void {
    event.preventDefault();
    const file = app.vault.getFileByPath(path);
    if (!file) {
      new Notice(`${path} is no longer in the vault.`);
      return;
    }
    void app.workspace.getLeaf(panePreference(event)).openFile(file);
  }

  function truncate(str: string, max: number): string {
    if (str.length <= max) return str;
    return str.substring(0, max) + "\n... (truncated)";
  }

  // Cap the rendered diff for very large edits: bounds the DOM and the O(n*m)
  // line diff, mirroring the 2000-char truncate on the plain result fallback.
  // Keyed on before/after, so it applies to any future edit type too.
  const MAX_DIFF_CHARS = 6000;
  function diffTooLarge(d: { before: string; after: string }): boolean {
    return d.before.length + d.after.length > MAX_DIFF_CHARS;
  }
</script>

<div
  class="ochat-container"
  class:ochat-dragging={dragging}
  role="presentation"
  ondragover={handleDragOver}
  ondragleave={handleDragLeave}
  ondrop={handleDrop}
>
  <!-- Header -->
  <div class="ochat-header">
    <div class="ochat-header-left">
      {#if sessions.length > 1}
        <select
          class="ochat-session-select"
          aria-label="Active chat"
          value={activeSessionId}
          onchange={handleSessionChange}
          onpointerdown={onRefreshSessions}
          onfocus={onRefreshSessions}
        >
          {#each sessions as s (s.id)}
            <option value={s.id}>{s.title}</option>
          {/each}
        </select>
      {:else}
        <span class="ochat-header-title" title={displayTitle}>{displayTitle}</span>
      {/if}
      <button
        class="ochat-rename clickable-icon"
        aria-label="Rename chat"
        use:tooltip={"Rename chat"}
        use:icon={"pencil"}
        onclick={onRenameSession}
      ></button>
      <span class="ochat-header-model" use:tooltip={displayModel || "No model"}>{displayModel || "No model"}</span>
      {#if context}
        <!-- Context meter: a ring that fills toward the model's limit. Hover
             shows a tooltip; a click or tap opens the details as a menu. -->
        <button
          class="ochat-context clickable-icon"
          class:ochat-context-high={contextPercent !== null && contextPercent >= 80}
          use:tooltip={contextSummary}
          onclick={showContextMenu}
        >
          <svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true">
            <circle class="ochat-context-track" cx="8" cy="8" r="6" />
            <!-- Below 1% the round caps would draw a dot that reads as a few percent. -->
            {#if contextPercent !== null && contextPercent >= 1}
              <circle
                class="ochat-context-fill"
                cx="8"
                cy="8"
                r="6"
                stroke-dasharray={RING}
                stroke-dashoffset={RING * (1 - Math.min(contextPercent, 100) / 100)}
                transform="rotate(-90 8 8)"
              />
            {/if}
          </svg>
        </button>
      {/if}
    </div>
    <div class="ochat-header-actions">
      <button class="ochat-clear-btn" onclick={onNewSession} aria-label="New chat">New</button>
      <button class="ochat-clear-btn" onclick={onClear}>Clear</button>
    </div>
  </div>

  <!-- Messages -->
  <div class="ochat-messages" bind:this={messagesEl} onscroll={(e) => { tappedCite = null; hideCiteTooltip(e.currentTarget.doc); }}>
    {#each messages as msg (msg.id)}
      {#if msg.type === "user"}
        {#if msg.selection}
          <!-- The selection sent with this message: a chip above it, tap to read -->
          <details class="ochat-msg-selection">
            <summary>
              <svg xmlns="http://www.w3.org/2000/svg" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"></path><path d="M13 8H7"></path><path d="M17 12H7"></path></svg>
              <span class="ochat-msg-selection-label">Selection from {msg.selection.filePath.split("/").pop() || "note"}</span>
            </summary>
            <div class="ochat-msg-selection-full">{msg.selection.text}</div>
          </details>
        {/if}
        {#if msg.attachments?.length}
          <!-- Images as thumbnails, other files by name -->
          <div class="ochat-msg-attachments">
            {#each msg.attachments as a}
              {@const url = a.kind === "image" ? attachmentUrl(app, a) : null}
              {#if url}
                <button class="ochat-attachment-image" use:tooltip={attachmentTitle(a)} onclick={(e) => openAttachment(a, e)}>
                  <img
                    src={url}
                    alt={a.name}
                    onerror={(e) => (e.currentTarget as HTMLElement).parentElement?.addClass("ochat-attachment-missing")}
                  />
                  <span class="ochat-attachment-gone">{a.name} (no longer available)</span>
                </button>
              {:else}
                <span class="ochat-attachment-chip" use:tooltip={attachmentTitle(a)}>
                  <span class="ochat-attachment-icon" use:icon={a.kind === "pdf" ? "file-text" : a.kind === "image" ? "image-off" : "file-code"}></span>
                  <span class="ochat-attachment-name">{a.name}</span>
                </span>
              {/if}
            {/each}
          </div>
        {/if}
        {#if msg.text || !msg.attachments?.length}
          <div class="ochat-msg ochat-user-msg">
            <div class="ochat-msg-content" use:userText={{ text: msg.text ?? "", skills: msg.skills ?? [] }}></div>
          </div>
        {/if}

      {:else if msg.type === "assistant"}
        <div class="ochat-msg ochat-assistant-msg">
          {#if msg.cites?.length}
            <div class="ochat-msg-content" use:citedMarkdown={{ text: msg.text ?? "", sources: msg.sources ?? [], cites: msg.cites }}></div>
          {:else}
            <div class="ochat-msg-content" use:markdown={msg.text ?? ""}></div>
          {/if}
          {#if msg.sources?.length}
            <div class="ochat-sources">
              <div class="ochat-sources-label">Sources</div>
              <ol>
                {#each msg.sources as source, i}
                  <li
                    data-source={i}
                    onmouseenter={(e) => markCites(e.currentTarget, i, true)}
                    onmouseleave={(e) => markCites(e.currentTarget, i, false)}
                  >
                    <a class="external-link" href={source.url} title={source.url} target="_blank" rel="noopener noreferrer" onclick={(e) => openExternal(source.url, e)}>{untitledLabel(source) ?? titledLabel(source)}</a>
                    {#if !untitledLabel(source)}<span class="ochat-search-host">{hostOf(source.url)}</span>{/if}
                  </li>
                {/each}
              </ol>
            </div>
          {/if}
        </div>

      {:else if msg.type === "tool-call"}
        <div class="ochat-tool-call">
          <div class="ochat-tool-status">
            <span class="ochat-spinner"></span>
            <span class="ochat-tool-name">{formatToolName(msg.toolName ?? "")}</span>
          </div>
          <details class="ochat-tool-details">
            <summary>Parameters</summary>
            <pre class="ochat-tool-json">{JSON.stringify(msg.toolInput, null, 2)}</pre>
          </details>
        </div>

      {:else if msg.type === "tool-result"}
        <div class="ochat-tool-call">
          <div class="ochat-tool-status">
            <span class={msg.toolResult?.isError ? "ochat-tool-error" : "ochat-tool-success"}>
              {msg.toolResult?.isError ? "\u2718" : "\u2714"}
            </span>
            <span class="ochat-tool-name">{formatToolName(msg.toolName ?? "")}</span>
            {#if msg.toolName === "web_search" && typeof msg.toolInput?.query === "string" && msg.toolInput.query}
              <span class="ochat-search-query" title={msg.toolInput.query}>{msg.toolInput.query}</span>
            {/if}
            {#if msg.toolResult?.path}
              {@const path = msg.toolResult.path}
              <a
                class="ochat-file-link"
                href={path}
                title={path}
                onclick={(e) => openPath(path, e)}
                onauxclick={(e) => e.button === 1 && openPath(path, e)}
              >{msg.toolResult.label ?? fileLabel(path)}</a>
            {/if}
          </div>
          <details class="ochat-tool-details">
            <summary>{msg.toolResult?.isError ? "Error" : "Result"}</summary>
            {#if msg.toolResult?.diff && !diffTooLarge(msg.toolResult.diff)}
              {@const diffPath = msg.toolResult.diff.path}
              {#if msg.toolResult.result}
                <div class="ochat-diff-summary">{msg.toolResult.result}</div>
              {/if}
              <div class="ochat-diff">
                <a
                  class="ochat-diff-path ochat-file-link"
                  href={diffPath}
                  title={diffPath}
                  onclick={(e) => openPath(diffPath, e)}
                  onauxclick={(e) => e.button === 1 && openPath(diffPath, e)}
                >{diffPath}</a>
                {#each lineDiff(msg.toolResult.diff.before, msg.toolResult.diff.after) as row}
                  <div class="ochat-diff-row ochat-diff-{row.type}">
                    <span class="ochat-diff-gutter">{row.type === "add" ? "+" : row.type === "del" ? "-" : " "}</span><span class="ochat-diff-text">{row.text}</span>
                  </div>
                {/each}
              </div>
            {:else if msg.toolResult?.links?.length}
              <ol class="ochat-search-results">
                {#each msg.toolResult.links as link}
                  <li>
                    <a class="external-link" href={link.url} title={link.url} target="_blank" rel="noopener noreferrer" onclick={(e) => openExternal(link.url, e)}>{untitledLabel(link) ?? titledLabel(link)}</a>
                    {#if !untitledLabel(link)}<span class="ochat-search-host">{hostOf(link.url)}</span>{/if}
                  </li>
                {/each}
              </ol>
            {:else}
              <pre class="ochat-tool-json">{truncate(msg.toolResult?.result ?? "", 2000)}</pre>
            {/if}
          </details>
        </div>

      {:else if msg.type === "error"}
        <div class="ochat-msg ochat-error-msg">
          <div class="ochat-msg-content">{msg.text}</div>
        </div>

      {:else if msg.type === "notice"}
        <div class="ochat-notice">{msg.text}</div>

      {:else if msg.type === "divider"}
        <div class="ochat-divider" title="Older messages are trimmed from what is sent to keep requests small.">
          <span>⚠ The model can't see anything above this line</span>
        </div>

      {:else if msg.type === "thinking"}
        <div class="ochat-thinking">
          <span class="ochat-dot"></span>
          <span class="ochat-dot"></span>
          <span class="ochat-dot"></span>
        </div>
      {/if}
    {/each}
  </div>

  <!-- Selection pill -->
  {#if selection}
    <div class="ochat-selection-pill" class:ochat-selection-held={awaitingAnswer}>
      <div class="ochat-selection-content">
        <span class="ochat-selection-label">
          {#if awaitingAnswer}
            <svg class="ochat-selection-warn" xmlns="http://www.w3.org/2000/svg" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10.3 3.9 1.8 18a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z"></path><line x1="12" y1="9" x2="12" y2="13"></line><line x1="12" y1="17" x2="12.01" y2="17"></line></svg>
            <span>Not sent with your answer · kept for your next message</span>
          {:else}
            Selection from {selection.filePath.split("/").pop()}
          {/if}
        </span>
        <span class="ochat-selection-preview">{selection.text.substring(0, 80)}{selection.text.length > 80 ? "..." : ""}</span>
      </div>
      <button
        class="ochat-selection-dismiss"
        onclick={() => selection = null}
        aria-label="Remove selection"
      >
        <svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="18" y1="6" x2="6" y2="18"></line><line x1="6" y1="6" x2="18" y2="18"></line></svg>
      </button>
    </div>
  {/if}

  <!-- Keep the live region mounted so assistive technology announces the change. -->
  <div role="status" aria-atomic="true">
    {#if awaitingAnswer}
      <div class="ochat-answer-status">Waiting for your answer</div>
    {/if}
  </div>

  <!-- [[ file menu, or / skill menu -->
  {#if menuOpen}
    <div class="ochat-mention-menu" bind:this={menuEl}>
      {#each menuItems as item, i (item.key)}
        <button
          class="ochat-mention-item"
          class:ochat-mention-selected={i === menuIndex}
          onmousedown={keepFocus}
          onmousemove={() => (menuIndex = i)}
          onclick={item.pick}
        >
          <span class="ochat-mention-name">{item.name}</span>
          <span class="ochat-mention-path">{item.detail}</span>
        </button>
      {/each}
    </div>
  {/if}

  <!-- Files to send with the next message -->
  {#if pending.length > 0}
    <div class="ochat-pending" class:ochat-selection-held={awaitingAnswer}>
      {#if awaitingAnswer}
        <div class="ochat-pending-note">Not sent with your answer · kept for your next message</div>
      {/if}
      {#each pending as p (p.id)}
        <div class="ochat-pending-item" use:tooltip={attachmentTitle(p)}>
          {#if p.previewUrl}
            <img class="ochat-pending-thumb" src={p.previewUrl} alt={p.name} />
          {:else}
            <span class="ochat-pending-icon" use:icon={p.kind === "pdf" ? "file-text" : "file-code"}></span>
          {/if}
          <span class="ochat-pending-name">{p.name}</span>
          <button
            class="ochat-pending-remove"
            onmousedown={keepFocus}
            onclick={() => removePending(p.id)}
            aria-label="Remove {p.name}"
          >
            <svg xmlns="http://www.w3.org/2000/svg" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><line x1="18" y1="6" x2="6" y2="18"></line><line x1="6" y1="6" x2="18" y2="18"></line></svg>
          </button>
        </div>
      {/each}
    </div>
  {/if}

  <!-- Input bar -->
  <div class="ochat-input-bar">
    <button
      class="ochat-attach-btn"
      onmousedown={keepFocus}
      onclick={() => fileInputEl?.click()}
      aria-label="Attach files"
      use:tooltip={"Attach images, PDFs or text files"}
      use:icon={"paperclip"}
    ></button>
    <!-- No accept filter: on a phone that keeps the photos, camera and Files choices. -->
    <input class="ochat-file-input" type="file" multiple bind:this={fileInputEl} onchange={handleFilePicked} />
    <textarea
      class="ochat-input"
      bind:this={textareaEl}
      bind:value={inputText}
      {placeholder}
      aria-label={awaitingAnswer ? "Answer the question" : "Chat message"}
      rows="1"
      onkeydown={handleKeydown}
      oninput={handleInput}
      onpaste={handlePaste}
      onkeyup={() => updateMenus(false)}
      onclick={() => updateMenus(false)}
      onblur={() => {
        mention = null;
        command = null;
      }}
    ></textarea>
    {#if inputEnabled}
      <button
        class="ochat-send-btn"
        onmousedown={keepFocus}
        onclick={handleSend}
        aria-label={awaitingAnswer ? "Send answer" : "Send message"}
      >
        <svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><line x1="12" y1="19" x2="12" y2="5"></line><polyline points="5 12 12 5 19 12"></polyline></svg>
      </button>
    {:else}
      <button
        class="ochat-send-btn ochat-stop-btn"
        onmousedown={keepFocus}
        onclick={onStop}
        aria-label="Stop generation"
      >
        <svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="currentColor" stroke="none"><rect x="4" y="4" width="16" height="16" rx="2"></rect></svg>
      </button>
    {/if}
  </div>
</div>

<style>
  /* ─── Container ─────────────────────────────────────────────────────── */
  .ochat-container {
    display: flex;
    flex-direction: column;
    height: 100%;
    overflow: hidden;
  }

  /* ─── Header ────────────────────────────────────────────────────────── */
  .ochat-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 8px 12px;
    border-bottom: 1px solid var(--background-modifier-border);
    flex-shrink: 0;
  }

  .ochat-header-left {
    display: flex;
    align-items: baseline;
    gap: 8px;
    /* Shrink so a long title ellipsizes instead of pushing the buttons off. */
    min-width: 0;
  }

  .ochat-header-title {
    font-weight: var(--font-weight-bold, 600);
    font-size: var(--font-ui-medium);
    color: var(--text-normal);
    /* Titles come from the first message, so they can be long. Ellipsize
       rather than push the buttons off the edge. */
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .ochat-header-model {
    font-size: var(--font-ui-smaller);
    color: var(--text-muted);
    /* The title gives way instead; a long model id is capped and ellipsized,
       with the full name on hover. */
    flex-shrink: 0;
    max-width: 20ch;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .ochat-rename {
    align-self: center;
    flex-shrink: 0;
    padding: 4px;
    color: var(--text-faint);
  }

  .ochat-rename :global(svg) {
    width: 14px;
    height: 14px;
  }

  /* ─── Context meter ─────────────────────────────────────────────────── */
  .ochat-context {
    align-self: center;
    flex-shrink: 0;
    padding: 4px;
  }

  .ochat-context svg {
    display: block;
  }

  .ochat-context-track,
  .ochat-context-fill {
    fill: none;
    stroke-width: 2.5;
  }

  .ochat-context-track {
    stroke: var(--background-modifier-border);
  }

  .ochat-context-fill {
    stroke: var(--interactive-accent);
    stroke-linecap: round;
  }

  /* Getting close to the model's limit. */
  .ochat-context-high .ochat-context-fill {
    stroke: var(--text-warning);
  }

  .ochat-header-actions {
    display: flex;
    align-items: center;
    gap: 2px;
    flex-shrink: 0;
  }

  /*
   * A native select keeps the switcher usable on mobile (where Obsidian
   * renders the chat as a slide-in panel) without building a custom menu.
   */
  .ochat-session-select {
    font-weight: var(--font-weight-bold, 600);
    font-size: var(--font-ui-medium);
    color: var(--text-normal);
    background: none;
    border: none;
    padding: 0;
    max-width: 15ch;
    min-width: 0;
    cursor: pointer;
  }

  .ochat-clear-btn {
    font-size: var(--font-ui-smaller);
    color: var(--text-muted);
    background: none;
    border: none;
    cursor: pointer;
    padding: 4px 8px;
    border-radius: var(--radius-s);
  }

  .ochat-clear-btn:hover {
    background: var(--background-modifier-hover);
    color: var(--text-normal);
  }

  /* ─── Messages ──────────────────────────────────────────────────────── */
  .ochat-messages {
    flex: 1 1 0;
    overflow-y: auto;
    overscroll-behavior: contain;
    padding: 12px;
    display: flex;
    flex-direction: column;
    gap: 8px;
    -webkit-user-select: text;
    user-select: text;
  }

  .ochat-msg {
    max-width: 90%;
    padding: 8px 12px;
    border-radius: var(--radius-m);
    line-height: 1.5;
    word-wrap: break-word;
    -webkit-user-select: text;
    user-select: text;
  }

  .ochat-user-msg {
    align-self: flex-end;
    background: var(--interactive-accent);
    color: var(--text-on-accent);
    border-bottom-right-radius: var(--radius-s);
  }

  /* ─── Attachments ───────────────────────────────────────────────────── */
  .ochat-dragging {
    outline: 2px dashed var(--interactive-accent);
    outline-offset: -4px;
  }

  .ochat-msg-attachments {
    align-self: flex-end;
    display: flex;
    flex-wrap: wrap;
    justify-content: flex-end;
    gap: 6px;
    max-width: 90%;
    margin-bottom: -4px;
  }

  .ochat-attachment-image {
    padding: 0;
    border: 1px solid var(--background-modifier-border);
    border-radius: var(--radius-m);
    overflow: hidden;
    background: var(--background-secondary);
    box-shadow: none;
    cursor: zoom-in;
    height: auto;
    width: auto;
    max-width: 100%;
  }

  .ochat-attachment-image img {
    display: block;
    max-width: 160px;
    max-height: 160px;
    object-fit: cover;
  }

  :global(.ochat-attachment-image.ochat-attachment-expanded) {
    cursor: zoom-out;
  }

  :global(.ochat-attachment-image.ochat-attachment-expanded) img {
    max-width: 100%;
    max-height: none;
  }

  .ochat-attachment-gone {
    display: none;
    padding: 6px 10px;
    font-size: var(--font-ui-smaller);
    color: var(--text-muted);
  }

  :global(.ochat-attachment-missing) img {
    display: none;
  }

  :global(.ochat-attachment-missing) .ochat-attachment-gone {
    display: block;
  }

  .ochat-attachment-chip {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    max-width: 100%;
    padding: 4px 10px;
    border: 1px solid var(--background-modifier-border);
    border-radius: var(--radius-m);
    background: var(--background-secondary);
    font-size: var(--font-ui-smaller);
    color: var(--text-muted);
  }

  .ochat-attachment-icon,
  .ochat-pending-icon {
    display: inline-flex;
    flex-shrink: 0;
    --icon-size: 14px;
  }

  .ochat-attachment-name,
  .ochat-pending-name {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .ochat-pending {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
    padding: 6px 12px 0;
    flex-shrink: 0;
  }

  .ochat-pending-note {
    flex-basis: 100%;
    font-size: var(--font-ui-smaller);
    color: var(--text-warning);
  }

  .ochat-pending-item {
    display: flex;
    align-items: center;
    gap: 6px;
    max-width: 220px;
    padding: 3px 4px 3px 3px;
    border: 1px solid var(--background-modifier-border);
    border-radius: var(--radius-m);
    background: var(--background-secondary);
    font-size: var(--font-ui-smaller);
  }

  .ochat-pending-icon {
    padding-left: 4px;
    color: var(--text-muted);
  }

  .ochat-pending-thumb {
    width: 32px;
    height: 32px;
    object-fit: cover;
    border-radius: var(--radius-s);
    flex-shrink: 0;
  }

  .ochat-pending-remove {
    display: flex;
    align-items: center;
    justify-content: center;
    flex-shrink: 0;
    width: 20px;
    height: 20px;
    padding: 0;
    border: none;
    border-radius: 50%;
    background: transparent;
    box-shadow: none;
    color: var(--text-muted);
    cursor: pointer;
  }

  .ochat-pending-remove:hover {
    background: var(--background-modifier-hover);
    color: var(--text-normal);
  }

  .ochat-attach-btn {
    display: flex;
    align-items: center;
    justify-content: center;
    flex-shrink: 0;
    width: 34px;
    height: 34px;
    padding: 0;
    margin-bottom: 1px;
    border: none;
    border-radius: 50%;
    background: transparent;
    box-shadow: none;
    color: var(--text-muted);
    cursor: pointer;
  }

  .ochat-attach-btn:hover {
    background: var(--background-modifier-hover);
    color: var(--text-normal);
  }

  .ochat-file-input {
    display: none;
  }

  .ochat-msg-selection {
    align-self: flex-end;
    display: flex;
    flex-direction: column;
    align-items: flex-end;
    max-width: 90%;
    margin-bottom: -4px;
    font-size: var(--font-ui-smaller);
  }

  .ochat-msg-selection summary {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    max-width: 100%;
    padding: 2px 10px;
    border: 1px solid var(--background-modifier-border);
    border-radius: var(--radius-l);
    color: var(--text-muted);
    cursor: pointer;
    list-style: none;
  }

  .ochat-msg-selection summary::-webkit-details-marker {
    display: none;
  }

  .ochat-msg-selection summary:hover,
  .ochat-msg-selection[open] summary {
    color: var(--text-normal);
    border-color: var(--interactive-accent);
  }

  .ochat-msg-selection summary svg {
    flex-shrink: 0;
  }

  .ochat-msg-selection-label {
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  .ochat-msg-selection-full {
    margin-top: 4px;
    padding: 6px 10px;
    max-height: 240px;
    overflow-y: auto;
    border-left: 2px solid var(--background-modifier-border);
    border-radius: var(--radius-s);
    background: var(--background-secondary);
    color: var(--text-muted);
    white-space: pre-wrap;
    word-wrap: break-word;
    overflow-wrap: anywhere;
    -webkit-user-select: text;
    user-select: text;
  }

  .ochat-assistant-msg {
    align-self: flex-start;
    background: var(--background-secondary);
    color: var(--text-normal);
    border-bottom-left-radius: var(--radius-s);
  }

  .ochat-assistant-msg :global(p:first-child) {
    margin-top: 0;
  }

  .ochat-assistant-msg :global(p:last-child) {
    margin-bottom: 0;
  }

  .ochat-notice {
    align-self: center;
    color: var(--text-warning);
    font-size: var(--font-ui-smaller);
    text-align: center;
    max-width: 90%;
  }

  .ochat-divider {
    display: flex;
    align-items: center;
    gap: var(--size-4-2);
    color: var(--text-warning);
    font-size: var(--font-ui-smaller);
    font-weight: var(--font-semibold);
    white-space: nowrap;
  }

  .ochat-divider::before,
  .ochat-divider::after {
    content: "";
    flex: 1;
    border-top: 2px solid var(--text-warning);
  }

  .ochat-error-msg {
    align-self: flex-start;
    background: var(--background-secondary);
    color: var(--text-error);
    border-left: 3px solid var(--text-error);
    font-size: var(--font-ui-smaller);
    max-width: 90%;
  }

  /* ─── Tool Calls ────────────────────────────────────────────────────── */
  /* Tinted in the accent colour, so it reads as something to hover or tap;
     sup.ochat-cite outranks a theme's own sup rules. */
  .ochat-msg-content :global(sup.ochat-cite) {
    display: inline-block;
    min-width: 1.5em;
    margin-left: 2px;
    padding: 0 5px;
    border-radius: 8px;
    background: var(--background-modifier-hover);
    background: hsla(var(--interactive-accent-hsl), 0.15);
    color: var(--text-accent);
    font-size: 0.7em;
    font-weight: var(--font-semibold);
    line-height: 1.6;
    text-align: center;
    vertical-align: super;
    text-decoration: none;
    cursor: pointer;
  }

  .ochat-msg-content :global(sup.ochat-cite:hover),
  .ochat-msg-content :global(sup.ochat-cite.is-active) {
    background: var(--interactive-accent);
    color: var(--text-on-accent);
  }

  /* A quote reads better ranged left than centred, Obsidian's default. */
  :global(.tooltip.ochat-cite-tooltip) {
    text-align: left;
  }

  .ochat-sources {
    margin-top: 8px;
    padding-top: 6px;
    border-top: 1px solid var(--background-modifier-border);
    font-size: var(--font-ui-smaller);
  }

  .ochat-sources-label {
    color: var(--text-muted);
    font-weight: var(--font-semibold);
  }

  .ochat-sources ol {
    margin: 4px 0 0;
    padding-left: 20px;
  }

  .ochat-sources li {
    margin: 2px 0;
    padding: 0 4px;
    border-radius: 4px;
    overflow-wrap: anywhere;
  }

  .ochat-sources li:global(.is-flashing) {
    animation: ochat-source-flash 1.6s ease-out;
  }

  @keyframes ochat-source-flash {
    0%, 40% { background: var(--text-highlight-bg); }
    100% { background: transparent; }
  }

  .ochat-search-query {
    color: var(--text-muted);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    min-width: 0;
  }

  .ochat-search-results {
    margin: 4px 0;
    padding-left: 20px;
    font-size: var(--font-ui-smaller);
  }

  .ochat-search-results li {
    margin: 2px 0;
    overflow-wrap: anywhere;
  }

  .ochat-search-host {
    color: var(--text-faint);
    margin-left: 4px;
  }

  .ochat-tool-call {
    align-self: flex-start;
    padding: 6px 10px;
    background: var(--background-secondary-alt);
    border-radius: var(--radius-s);
    font-size: var(--font-ui-smaller);
    color: var(--text-muted);
    max-width: 90%;
  }

  .ochat-tool-status {
    display: flex;
    align-items: center;
    gap: 6px;
  }

  .ochat-tool-name {
    font-weight: 500;
    flex-shrink: 0;
  }

  /* A /name in your message that ran a skill: hover for its description. On the
     accent-coloured bubble, so it brightens it rather than using the accent.
     Made in code (userText), so outside Svelte's scoping. */
  .ochat-msg-content :global(.ochat-skill-chip) {
    background-color: rgba(255, 255, 255, 0.22);
    font-weight: var(--font-semibold);
    border-radius: var(--radius-s);
    padding: 0 0.25em;
    cursor: default;
  }

  /* The path a tool acted on: click to open the note. Ellipsized rather than
     wrapped, so a deep path never pushes the row wider than the pane. */
  .ochat-file-link {
    color: var(--link-color);
    text-decoration: none;
    cursor: pointer;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .ochat-file-link:hover {
    color: var(--link-color-hover, var(--link-color));
    text-decoration: underline;
  }

  .ochat-tool-success {
    color: var(--text-success);
  }

  .ochat-tool-error {
    color: var(--text-error);
  }

  .ochat-tool-details {
    margin-top: 4px;
  }

  .ochat-tool-details summary {
    cursor: pointer;
    color: var(--text-faint);
    font-size: var(--font-ui-smaller);
  }

  .ochat-tool-json {
    margin: 4px 0 0;
    padding: 6px 8px;
    background: var(--background-primary);
    border-radius: var(--radius-s);
    font-size: 11px;
    max-height: 150px;
    overflow: auto;
    white-space: pre-wrap;
    word-break: break-all;
  }

  /* ─── Edit Diff ─────────────────────────────────────────────────────── */
  .ochat-diff-summary {
    margin-top: 4px;
    color: var(--text-muted);
    font-size: var(--font-ui-smaller);
    white-space: pre-wrap;
  }

  .ochat-diff {
    margin-top: 6px;
    border: 1px solid var(--background-modifier-border);
    border-radius: var(--radius-s);
    overflow: hidden;
    font-family: var(--font-monospace);
    font-size: 11px;
    line-height: 1.5;
  }

  .ochat-diff-path {
    display: block;
    padding: 3px 8px;
    background: var(--background-secondary);
    border-bottom: 1px solid var(--background-modifier-border);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  .ochat-diff-row {
    display: flex;
    white-space: pre-wrap;
    word-break: break-word;
    /* Text stays high-contrast; only the background is tinted. */
    color: var(--text-normal);
  }

  .ochat-diff-gutter {
    flex: 0 0 1.4em;
    text-align: center;
    user-select: none;
    font-weight: 600;
  }

  .ochat-diff-text {
    flex: 1 1 auto;
  }

  /* Subtle background tint + colored gutter sign, à la Claude Code / GitHub.
     Low-opacity tints read correctly in both light and dark themes. */
  .ochat-diff-add {
    background: rgba(46, 160, 67, 0.18);
  }
  .ochat-diff-add .ochat-diff-gutter {
    color: var(--color-green);
  }

  .ochat-diff-del {
    background: rgba(248, 81, 73, 0.18);
  }
  .ochat-diff-del .ochat-diff-gutter {
    color: var(--color-red);
  }

  .ochat-diff-ctx {
    color: var(--text-muted);
  }
  .ochat-diff-ctx .ochat-diff-gutter {
    color: var(--text-faint);
  }

  /* ─── Spinner ───────────────────────────────────────────────────────── */
  .ochat-spinner {
    display: inline-block;
    width: 12px;
    height: 12px;
    border: 2px solid var(--text-faint);
    border-top-color: var(--interactive-accent);
    border-radius: 50%;
    animation: ochat-spin 0.6s linear infinite;
  }

  @keyframes ochat-spin {
    to { transform: rotate(360deg); }
  }

  /* ─── Thinking Dots ─────────────────────────────────────────────────── */
  .ochat-thinking {
    align-self: flex-start;
    display: flex;
    gap: 4px;
    padding: 8px 12px;
  }

  .ochat-dot {
    width: 8px;
    height: 8px;
    background: var(--text-faint);
    border-radius: 50%;
    animation: ochat-pulse 1.4s ease-in-out infinite;
  }

  .ochat-dot:nth-child(2) {
    animation-delay: 0.2s;
  }

  .ochat-dot:nth-child(3) {
    animation-delay: 0.4s;
  }

  @keyframes ochat-pulse {
    0%, 80%, 100% { opacity: 0.3; transform: scale(0.8); }
    40% { opacity: 1; transform: scale(1); }
  }

  /* ─── Input Bar ─────────────────────────────────────────────────────── */
  .ochat-answer-status {
    padding: 6px 12px;
    border-top: 1px solid var(--background-modifier-border);
    background: var(--background-secondary);
    color: var(--text-normal);
    font-size: var(--font-ui-small);
    font-weight: var(--font-semibold);
  }

  .ochat-input-bar {
    display: flex;
    align-items: flex-end;
    gap: 8px;
    padding: 8px 12px;
    padding-bottom: calc(8px + env(safe-area-inset-bottom, 0px));
    border-top: 1px solid var(--background-modifier-border);
    background: transparent;
    flex-shrink: 0;
  }

  .ochat-input {
    flex: 1;
    resize: none;
    border: 1.5px solid var(--background-modifier-border-hover, var(--background-modifier-border));
    border-radius: 20px;
    padding: 8px 16px;
    font-size: var(--font-ui-medium);
    font-family: var(--font-interface);
    background-color: var(--background-secondary);
    color: var(--text-normal);
    line-height: 1.4;
    max-height: 300px;
    overflow-y: auto;
    box-shadow: none;
  }

  .ochat-input:focus {
    outline: none;
    border-color: var(--interactive-accent);
    box-shadow: none;
  }

  .ochat-send-btn {
    width: 34px;
    height: 34px;
    min-width: 34px;
    min-height: 34px;
    padding: 0;
    border: none;
    border-radius: 50%;
    background-color: var(--interactive-accent);
    color: var(--text-on-accent);
    cursor: pointer;
    flex-shrink: 0;
    box-shadow: none;
    display: flex;
    align-items: center;
    justify-content: center;
    margin-bottom: 1px;
  }

  .ochat-send-btn:hover {
    background-color: var(--interactive-accent-hover);
  }

  .ochat-send-btn:disabled {
    opacity: 0.4;
    cursor: not-allowed;
  }

  .ochat-stop-btn {
    background-color: var(--text-error);
  }

  .ochat-stop-btn:hover {
    background-color: var(--text-error);
    opacity: 0.85;
  }

  /* ─── Selection Pill ─────────────────────────────────────────────────── */
  .ochat-selection-pill {
    display: flex;
    align-items: center;
    gap: 8px;
    margin: 8px 8px 0;
    padding: 6px 10px;
    background: var(--background-secondary);
    border: 1px solid var(--background-modifier-border);
    border-radius: var(--radius-m);
    flex-shrink: 0;
  }

  .ochat-selection-content {
    flex: 1;
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 2px;
  }

  /* An answer can't carry the selection, so show it waiting rather than attached. */
  .ochat-selection-held {
    border-color: var(--text-warning);
  }

  .ochat-selection-held .ochat-selection-label {
    display: flex;
    align-items: flex-start;
    gap: 4px;
    color: var(--text-warning);
  }

  .ochat-selection-warn {
    flex-shrink: 0;
    margin-top: 2px;
  }

  .ochat-selection-label {
    font-size: var(--font-ui-smaller);
    color: var(--text-muted);
    font-weight: 500;
  }

  .ochat-selection-preview {
    font-size: var(--font-ui-smaller);
    color: var(--text-faint);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }

  .ochat-selection-dismiss {
    flex-shrink: 0;
    width: 20px;
    height: 20px;
    padding: 0;
    border: none;
    border-radius: 50%;
    background: var(--background-modifier-hover);
    color: var(--text-muted);
    cursor: pointer;
    display: flex;
    align-items: center;
    justify-content: center;
  }

  .ochat-selection-dismiss:hover {
    background: var(--background-modifier-border);
    color: var(--text-normal);
  }

  /* Your message as typed (it isn't rendered as markdown): keep its line breaks and spaces. */
  .ochat-user-msg .ochat-msg-content {
    white-space: pre-wrap;
    /* A long path or URL wraps rather than widening the bubble. */
    overflow-wrap: anywhere;
  }

  /* Links in your own bubble. The theme colours links through these variables, so
     set them rather than fight the rule: the theme's link colour is lost on the
     accent background. Hover dims the text colour so it still changes. */
  .ochat-user-msg {
    --link-color: var(--text-on-accent);
    --link-color-hover: color-mix(in srgb, var(--text-on-accent) 70%, transparent);
  }

  .ochat-user-msg :global(a) {
    text-decoration: underline;
  }

  /* ─── [[ file menu, / skill menu ────────────────────────────────────────────────────── */
  .ochat-mention-menu {
    display: flex;
    flex-direction: column;
    max-height: 220px;
    overflow-y: auto;
    margin: 8px 8px 0;
    background: var(--background-secondary);
    border: 1px solid var(--background-modifier-border);
    border-radius: var(--radius-m);
    flex-shrink: 0;
  }

  .ochat-mention-item {
    display: flex;
    align-items: baseline;
    justify-content: flex-start;
    gap: 8px;
    width: 100%;
    padding: 6px 10px;
    border: none;
    border-radius: 0;
    background: transparent;
    box-shadow: none;
    text-align: left;
    height: auto;
    cursor: pointer;
  }

  .ochat-mention-selected {
    background: var(--background-modifier-hover);
  }

  .ochat-mention-name {
    flex-shrink: 0;
    color: var(--text-normal);
  }

  .ochat-mention-path {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-size: var(--font-ui-smaller);
    color: var(--text-faint);
  }

  /* ─── Responsive ────────────────────────────────────────────────────── */
  @media (max-width: 768px) {
    .ochat-msg {
      max-width: 95%;
    }

    .ochat-input-bar {
      gap: 10px;
      padding: 10px 12px;
      padding-bottom: calc(10px + env(safe-area-inset-bottom, 0px));
    }

    .ochat-input {
      font-size: 16px; /* Prevents iOS zoom on focus */
      padding: 10px 16px;
      border-radius: 22px;
    }

    .ochat-send-btn,
    .ochat-attach-btn {
      width: 36px;
      height: 36px;
      min-width: 36px;
      min-height: 36px;
    }
  }
</style>
