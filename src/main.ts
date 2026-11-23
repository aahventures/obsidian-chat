import {
  Plugin,
  Platform,
  Notice,
  type MarkdownFileInfo,
  type Editor,
  Menu,
  TFile,
  type TAbstractFile,
  type WorkspaceLeaf,
} from "obsidian";
import type { ChatSettings, SelectionScope } from "./types";
import { DEFAULT_SETTINGS, resolveModel } from "./types";
import { ChatSettingTab, getModelDisplayName } from "./settings";
import { ObsidianChatView, VIEW_TYPE_CHAT } from "./ui/chat-view";
import { SessionStore, fromForkSessionsFile } from "./sessions";
import { SessionSwitcherModal } from "./ui/session-switcher";
import { RenameChatModal } from "./ui/rename-modal";

/** Where versions up to 1.7.2 saved, whatever the config folder. */
const LEGACY_STATE_PATH = ".obsidian/plugins/obsidian-chat/chat-state.json";
/** Written by a fork of this plugin that had sessions first; imported once. */
const FORK_STATE_PATH = ".obsidian/plugins/obsidian-chat/chat-sessions.json";
/** Bursts of changes, like every message in a turn, become one write. */
const SAVE_DEBOUNCE_MS = 500;

export default class ChatPlugin extends Plugin {
  settings: ChatSettings = DEFAULT_SETTINGS;
  /**
   * Every open conversation. Each session owns its own AgentLoop, so
   * switching chats swaps the agent state too rather than replaying one
   * history through a shared loop.
   */
  sessions!: SessionStore;
  /** The last save failed and the user was told, so the next failure stays quiet. */
  private historySaveFailed = false;
  /** Set once the final save at unload is done. */
  private unloading = false;
  private saveTimer: ReturnType<typeof setTimeout> | null = null;
  /** The save in progress. Saves run one at a time, since each re-reads the file. */
  private saving: Promise<void> = Promise.resolve();

  async onload(): Promise<void> {
    await this.loadSettings();

    this.sessions = new SessionStore(this.app, this.settings);
    this.sessions.onChange = () => this.requestSave();
    this.sessions.isOpen = (id) => this.isSessionOpen(id);

    // Restore persisted chat history
    await this.loadChatHistory();

    this.addSettingTab(new ChatSettingTab(this.app, this));

    // Register sidebar view (loads deferred by default in v1.7.2+)
    this.registerView(VIEW_TYPE_CHAT, (leaf) => new ObsidianChatView(leaf, this));

    // Ribbon icon (users can hide; commands are the primary access)
    this.addRibbonIcon("message-circle", "Open Obsidian Chat", (evt) => {
      if (evt.type === "contextmenu" || (evt instanceof MouseEvent && evt.button === 2)) {
        // Right-click: show menu with options
        const menu = new Menu();
        menu.addItem((item) =>
          item.setTitle("Open chat").setIcon("message-circle").onClick(() => this.openChat())
        );
        menu.addItem((item) =>
          item.setTitle("New chat").setIcon("plus").onClick(() => this.newChat())
        );
        menu.addItem((item) =>
          item.setTitle("Switch chat").setIcon("list").onClick(() => this.openSessionSwitcher())
        );
        menu.addItem((item) =>
          item.setTitle("Chat about active note").setIcon("file-text").onClick(() => this.chatAboutActiveNote())
        );
        menu.addItem((item) =>
          item.setTitle("Copy transcript").setIcon("clipboard").onClick(() => this.shareTranscript())
        );
        menu.showAtMouseEvent(evt as MouseEvent);
      } else {
        this.openChat();
      }
    });

    // Its own icon, so it can be shown or hidden on its own (Settings →
    // Appearance → Ribbon menu). On mobile that makes the picker one tap from
    // the drawer.
    this.addRibbonIcon("list", "Switch chat", () => this.openSessionSwitcher());

    // ─── Commands ────────────────────────────────────────────────────────

    this.addCommand({
      id: "open-chat",
      name: "Open chat",
      callback: () => this.openChat(),
    });

    this.addCommand({
      id: "copy-transcript",
      name: "Copy conversation transcript to clipboard",
      callback: () => this.shareTranscript(),
    });

    this.addCommand({
      id: "clear-chat",
      name: "Clear conversation",
      callback: () => this.clearChat(),
    });

    this.addCommand({
      id: "delete-chat",
      name: "Delete this chat",
      callback: () => this.deleteCurrentChat(),
    });

    this.addCommand({
      id: "rename-chat",
      name: "Rename this chat",
      callback: () => this.renameCurrentChat(),
    });

    this.addCommand({
      id: "new-chat",
      name: "New chat",
      callback: () => this.newChat(),
    });

    this.addCommand({
      id: "switch-chat",
      name: "Switch chat",
      callback: () => this.openSessionSwitcher(),
    });

    // Editor command: chat about the current note (only when editor is active)
    this.addCommand({
      id: "chat-about-note",
      name: "Chat about this note",
      editorCallback: (editor: Editor, ctx: MarkdownFileInfo) => {
        this.openChatWithMessage(`Summarize this note: ${ctx.file?.path ?? "the active document"}`);
      },
    });

    // Editor command: chat about selected text (conditional, only when text is selected)
    this.addCommand({
      id: "send-selection",
      name: "Send selection to Chat",
      editorCheckCallback: (checking: boolean, editor: Editor, ctx: MarkdownFileInfo) => {
        const sel = editor.getSelection();
        if (!sel || sel.length === 0) return false;
        if (checking) return true;
        const scope: SelectionScope = { text: sel, filePath: ctx.file?.path ?? "" };
        this.openChatWithSelection(scope);
        return true;
      },
    });

    // ─── Context menus ──────────────────────────────────────────────────

    // File explorer context menu
    this.registerEvent(
      this.app.workspace.on("file-menu", (menu: Menu, file: TAbstractFile) => {
        if (!(file instanceof TFile) || file.extension !== "md") return;
        menu.addItem((item) =>
          item
            .setTitle("Chat about this note")
            .setIcon("message-circle")
            .onClick(() => this.openChatWithMessage(`Tell me about ${file.path}`))
        );
      })
    );

    // Editor right-click context menu
    this.registerEvent(
      this.app.workspace.on("editor-menu", (menu: Menu, editor: Editor, info: MarkdownFileInfo) => {
        const sel = editor.getSelection();
        if (sel && sel.length > 0) {
          menu.addItem((item) =>
            item
              .setTitle("Send selection to Chat")
              .setIcon("message-circle")
              .onClick(() => {
                const scope: SelectionScope = { text: sel, filePath: info.file?.path ?? "" };
                this.openChatWithSelection(scope);
              })
          );
        }
      })
    );
  }

  async onunload(): Promise<void> {
    // The only place turns are stopped wholesale. Closing a view doesn't.
    this.sessions.abortAll();
    await this.saveChatHistory();
    // Detaching runs every pane's onClose, which would discard the empty chats
    // they show and save again, undoing the save above. A pane closing because
    // the plugin is unloading isn't the user abandoning a chat.
    this.unloading = true;
    this.app.workspace.detachLeavesOfType(VIEW_TYPE_CHAT);
  }

  // ─── Chat operations ────────────────────────────────────────────────

  private async openChat(): Promise<void> {
    if (!this.settings.apiKey) {
      new Notice("Please configure your API key in Obsidian Chat settings.");
      return;
    }
    await this.activateView();
  }

  /**
   * Open a NEW conversation and immediately send a message.
   *
   * Note-driven entry points start their own conversation rather than
   * appending to whatever was already open — asking about a note should not
   * hijack an unrelated thread in progress.
   */
  private async openChatWithMessage(message: string): Promise<void> {
    const view = await this.newChat();
    if (view) {
      await view.whenReady;
      view.sendMessage(message);
    }
  }

  /**
   * Scope the CURRENT conversation to a selection; the user types their own
   * question next. Quoting a passage into the chat you're already in is how
   * chat apps behave, and "New chat" first gives a clean slate if wanted.
   */
  private async openChatWithSelection(selection: SelectionScope): Promise<void> {
    if (!this.settings.apiKey) {
      new Notice("Please configure your API key in Obsidian Chat settings.");
      return;
    }
    if (this.getChatView()?.canSwitchSession() === false) return;
    const view = await this.activateView();
    if (view) {
      await view.whenReady;
      view.setSelection(selection);
      view.focus();
    }
  }

  /**
   * Start a fresh conversation in `target` (the pane whose New button was
   * pressed), else the chat pane in focus, else a new pane. Existing sessions
   * keep their history and are reachable from the switcher. A pane that is
   * already on an untouched chat is reused, so pressing New twice doesn't
   * stack up blank sessions.
   */
  async newChat(target?: ObsidianChatView): Promise<ObsidianChatView | null> {
    if (!this.settings.apiKey) {
      new Notice("Please configure your API key in Obsidian Chat settings.");
      return null;
    }
    if (this.getChatView()?.canSwitchSession() === false) return null;
    const pane = target ?? this.getChatView();
    const current = pane?.getSessionId();
    if (pane && current && this.sessions.get(current)?.isEmpty) {
      this.app.workspace.revealLeaf(pane.leaf);
      pane.focus();
      return pane;
    }
    const session = this.sessions.create();
    return this.revealSession(session.id, pane ?? undefined);
  }

  private chatAboutActiveNote(): void {
    const file = this.app.workspace.getActiveFile();
    if (!file) {
      new Notice("No active note.");
      return;
    }
    this.openChatWithMessage(`Tell me about ${file.path}`);
  }

  /**
   * Show the session picker. The chosen chat goes into the chat pane in focus,
   * else the first one open, else a new pane, unless another pane already
   * shows it, in which case that pane is revealed.
   */
  openSessionSwitcher(): void {
    if (this.sessions.list().length === 0) {
      new Notice("No chats yet.");
      return;
    }
    new SessionSwitcherModal(this).open();
  }

  /**
   * Drop a session a pane is leaving, if nothing was ever said in it and no
   * other pane shows it. Anything with a message, a turn running, or a question
   * waiting is left alone, so this only stops unused "New chat"s lingering in
   * the switcher.
   */
  discardIfAbandoned(sessionId: string, leaving: ObsidianChatView): void {
    if (this.unloading) return;
    if (!this.sessions.get(sessionId)?.isEmpty) return;
    if (this.openSessionIds(leaving).has(sessionId)) return;
    this.sessions.delete(sessionId);
  }

  /** Delete the focused chat and close its pane. */
  private deleteCurrentChat(): void {
    const view = this.getTargetChat();
    const sessionId = view?.getSessionId();
    if (!view || !sessionId) {
      new Notice("Focus the chat you want to delete.");
      return;
    }
    const title = this.sessions.get(sessionId)?.displayTitle ?? "chat";
    this.sessions.delete(sessionId);
    view.leaf.detach();
    new Notice(`Deleted "${title}".`);
  }

  /** Ask for a new name for a session. */
  renameSession(sessionId: string): void {
    const session = this.sessions.get(sessionId);
    if (!session) return;
    new RenameChatModal(this.app, session, (name) => this.sessions.rename(sessionId, name)).open();
  }

  /** Rename the focused chat. */
  private renameCurrentChat(): void {
    const sessionId = this.getTargetChat()?.getSessionId();
    if (!sessionId) {
      new Notice("Focus the chat you want to rename.");
      return;
    }
    this.renameSession(sessionId);
  }

  // ─── Panes ────────────────────────────────────────────────────────────

  /**
   * Sessions requested for leaves that are being opened, handed to the view's
   * onOpen() so it binds straight to the right one instead of picking a
   * session and being corrected by setState() a moment later.
   */
  private requestedSessions = new WeakMap<WorkspaceLeaf, string>();

  takeRequestedSession(leaf: WorkspaceLeaf): string | null {
    const id = this.requestedSessions.get(leaf) ?? null;
    this.requestedSessions.delete(leaf);
    return id;
  }

  /**
   * Reveal the pane showing `sessionId`, or open one. With no session given,
   * show the pane with the most recently used session.
   *
   * New panes always go in the right sidebar, on desktop and mobile, so a new
   * chat lands somewhere predictable. Users can still drag a pane to the main
   * area, split it, or pop it out, and each pane keeps its own session.
   */
  private async activateView(sessionId?: string): Promise<ObsidianChatView | null> {
    const { workspace } = this.app;

    const existing = sessionId
      ? this.findLeafForSession(sessionId)
      : this.mostRecentChatLeaf();
    if (existing) {
      workspace.revealLeaf(existing);
      // Views load deferred since 1.7.2. Force it, so callers awaiting
      // whenReady can't block on a view whose onOpen never runs.
      await existing.loadIfDeferred();
      return existing.view instanceof ObsidianChatView ? existing.view : null;
    }

    const leaf = workspace.getRightLeaf(false);
    if (!leaf) return null;
    if (sessionId) this.requestedSessions.set(leaf, sessionId);
    await leaf.setViewState({
      type: VIEW_TYPE_CHAT,
      active: true,
      state: sessionId ? { sessionId } : undefined,
    });
    workspace.revealLeaf(leaf);
    await leaf.loadIfDeferred();
    return leaf.view instanceof ObsidianChatView ? leaf.view : null;
  }

  /**
   * Bring a session on screen: reveal the pane already showing it, else point
   * `preferred` (or the chat pane in focus) at it, else open a pane.
   *
   * Pointing an open pane at it, rather than always opening another, keeps
   * sessions reachable without panes piling up, and two panes never end up on
   * the same conversation because an existing one is revealed instead.
   */
  async revealSession(
    sessionId: string,
    preferred?: ObsidianChatView
  ): Promise<ObsidianChatView | null> {
    if (!this.sessions.get(sessionId)) {
      new Notice("That chat no longer exists.");
      return null;
    }

    const existing = this.findLeafForSession(sessionId);
    if (existing) {
      this.app.workspace.revealLeaf(existing);
      await existing.loadIfDeferred();
      return existing.view instanceof ObsidianChatView ? existing.view : null;
    }

    // A pane that has since been closed doesn't count.
    const pane =
      preferred && this.getChatViews().includes(preferred) ? preferred : this.getChatView();
    if (pane) {
      const previous = pane.getSessionId();
      this.app.workspace.revealLeaf(pane.leaf);
      pane.bindTo(sessionId);
      if (previous && previous !== sessionId) this.discardIfAbandoned(previous, pane);
      // getState() is what saves the binding, so ask for a layout save or a
      // restart would bring the pane back on its previous session.
      this.app.workspace.requestSaveLayout();
      pane.focus();
      this.requestSave();
      return pane;
    }

    return this.activateView(sessionId);
  }

  /**
   * The session a chat leaf shows. Reads the saved view state for a leaf
   * whose view hasn't loaded yet, since deferred panes still own a session.
   */
  private sessionIdOf(leaf: WorkspaceLeaf): string | null {
    if (leaf.view instanceof ObsidianChatView) return leaf.view.getSessionId();
    const id = (leaf.getViewState().state as { sessionId?: unknown } | undefined)?.sessionId;
    return typeof id === "string" ? id : null;
  }

  private findLeafForSession(sessionId: string): WorkspaceLeaf | null {
    return (
      this.app.workspace
        .getLeavesOfType(VIEW_TYPE_CHAT)
        .find((leaf) => this.sessionIdOf(leaf) === sessionId) ?? null
    );
  }

  /** Whether some pane, loaded or deferred, shows this session. */
  isSessionOpen(sessionId: string): boolean {
    return this.findLeafForSession(sessionId) !== null;
  }

  /** Sessions shown by some pane, optionally ignoring one view. */
  openSessionIds(except?: ObsidianChatView): Set<string> {
    const ids = new Set<string>();
    for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE_CHAT)) {
      if (except && leaf.view === except) continue;
      const id = this.sessionIdOf(leaf);
      if (id) ids.add(id);
    }
    return ids;
  }

  /** The chat pane showing the most recently used session. */
  private mostRecentChatLeaf(): WorkspaceLeaf | null {
    let best: WorkspaceLeaf | null = null;
    let bestUpdated = -Infinity;
    for (const leaf of this.app.workspace.getLeavesOfType(VIEW_TYPE_CHAT)) {
      const id = this.sessionIdOf(leaf);
      const updated = (id ? this.sessions.get(id)?.updatedAt : undefined) ?? 0;
      if (best === null || updated > bestUpdated) {
        best = leaf;
        bestUpdated = updated;
      }
    }
    return best;
  }

  /** The chat pane in focus, else any loaded one. */
  private getChatView(): ObsidianChatView | null {
    const active = this.app.workspace.getActiveViewOfType(ObsidianChatView);
    if (active) return active;
    return this.getChatViews()[0] ?? null;
  }

  /** Every loaded chat pane. */
  private getChatViews(): ObsidianChatView[] {
    return this.app.workspace
      .getLeavesOfType(VIEW_TYPE_CHAT)
      .map((leaf) => leaf.view)
      .filter((view): view is ObsidianChatView => view instanceof ObsidianChatView);
  }

  /**
   * The pane a command for one chat (clear, delete, rename) should act on, or
   * null if that would be a guess. With several panes open and focus in a
   * note, the first pane in layout order is rarely the conversation in front
   * of you, so only a focused pane, or the only one, counts.
   */
  private getTargetChat(): ObsidianChatView | null {
    const active = this.app.workspace.getActiveViewOfType(ObsidianChatView);
    if (active) return active;
    const open = this.getChatViews();
    return open.length === 1 ? open[0] : null;
  }

  private shareTranscript(): void {
    const view = this.getChatView();
    if (!view) {
      new Notice("No active conversation.");
      return;
    }

    const transcript = view.getTranscript();
    if (!transcript || transcript.endsWith("## Conversation\n\n")) {
      new Notice("Conversation is empty.");
      return;
    }

    navigator.clipboard.writeText(transcript).then(() => {
      new Notice("Transcript copied to clipboard.");
    }).catch(() => {
      new Notice("Failed to copy transcript.");
    });
  }

  /**
   * Empty the current conversation in place. This keeps the session (and its
   * position in the switcher) rather than deleting it, which is what the
   * command has always meant.
   */
  private clearChat(): void {
    const view = this.getTargetChat();
    if (view) {
      view.clearConversation();
      new Notice("Conversation cleared.");
    } else {
      new Notice("Focus the chat you want to clear.");
    }
  }

  // ─── Chat history persistence ─────────────────────────────────────────

  /** The plugin's own folder: the config folder isn't always .obsidian. */
  private historyPath(): string {
    const directory = this.manifest.dir || `${this.app.vault.configDir}/plugins/${this.manifest.id}`;
    return `${directory}/chat-state.json`;
  }

  /** Save soon, folding a burst of changes into one write. */
  requestSave(): void {
    if (this.unloading) return;
    if (this.saveTimer !== null) clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      void this.saveChatHistory();
    }, SAVE_DEBOUNCE_MS);
  }

  /** Save now, after any save already in progress. */
  saveChatHistory(): Promise<void> {
    if (this.saveTimer !== null) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    if (this.unloading) return this.saving;
    this.saving = this.saving.then(() => this.writeChatHistory());
    return this.saving;
  }

  private async writeChatHistory(): Promise<void> {
    try {
      const path = this.historyPath();
      // Re-read first: another device may have added or deleted sessions since
      // this one loaded, and the store merges rather than overwrites.
      const onDisk = await this.readJson(path);
      const state = this.sessions.toPersisted(onDisk);
      await this.app.vault.adapter.write(path, JSON.stringify(state));
      this.historySaveFailed = false;
    } catch {
      if (!this.historySaveFailed) {
        this.historySaveFailed = true;
        new Notice("Could not save chat history. Check vault storage access.");
      }
      // Keep the in-memory sessions available
    }
  }

  private async loadChatHistory(): Promise<void> {
    try {
      const adapter = this.app.vault.adapter;
      const path = this.historyPath();
      // Only when there's no current file at all: one that's there but
      // unreadable isn't replaced by the older copy.
      const fromLegacy =
        path !== LEGACY_STATE_PATH && !(await adapter.exists(path)) && (await adapter.exists(LEGACY_STATE_PATH));
      const state = await this.readJson(fromLegacy ? LEGACY_STATE_PATH : path);
      // Coming from the fork that had sessions first: import its file, unless
      // chat-state.json is already in the multi-session shape (then that's the
      // newer one). Its file is left in place so going back loses nothing.
      const multi = Array.isArray((state as { sessions?: unknown } | null)?.sessions);
      if (!multi) {
        const fork = fromForkSessionsFile(await this.readJson(FORK_STATE_PATH));
        if (fork && fork.sessions.length > 0) {
          this.sessions.restore(fork);
          return;
        }
      }
      // Handles both the multi-session shape and the older single
      // conversation, which is migrated into one session.
      this.sessions.restore(state);
      if (fromLegacy) await this.saveChatHistory();
    } catch {
      // Unreadable state: start fresh
    }
  }

  private async readJson(path: string): Promise<unknown> {
    try {
      return JSON.parse(await this.app.vault.adapter.read(path));
    } catch {
      return null;
    }
  }

  // ─── Settings persistence ────────────────────────────────────────────

  async loadSettings(): Promise<void> {
    const saved = (await this.loadData()) || {};
    this.settings = Object.assign({}, DEFAULT_SETTINGS, saved);

    // With no saved model, the default is the provider's own. An explicitly
    // empty one is a saved choice, and resolveModel fills it in per request.
    if (!("model" in saved)) {
      this.settings.model =
        this.settings.provider === "custom" ? "" : resolveModel({ ...this.settings, model: "" });
    }

    if (typeof this.settings.compactAt !== "number" || !(this.settings.compactAt > 0)) {
      this.settings.compactAt = DEFAULT_SETTINGS.compactAt;
    }

    // Load API key for the current provider from SecretStorage
    this.settings.apiKey = this.loadApiKey(this.settings.provider);
  }

  async saveSettings(): Promise<void> {
    // Store API key in SecretStorage keyed by provider
    this.saveApiKey(this.settings.provider, this.settings.apiKey || "");

    // Save all other settings to data.json (syncs), but strip the API key
    const toSave = { ...this.settings, apiKey: "" };
    await this.saveData(toSave);

    // Update every chat pane's header with the new model name
    const modelName = getModelDisplayName(this.settings.provider, resolveModel(this.settings));
    for (const view of this.getChatViews()) {
      view.updateModel(modelName);
      // The meter fills toward the compaction threshold, which may have changed.
      view.refreshContext();
    }
  }

  /** Load the correct API key when provider changes */
  reloadApiKeyForProvider(): void {
    this.settings.apiKey = this.loadApiKey(this.settings.provider);
  }

  private loadApiKey(provider: string): string {
    try {
      return this.app.secretStorage.getSecret(`obsidian-chat-api-key-${provider}`) || "";
    } catch {
      return "";
    }
  }

  private saveApiKey(provider: string, key: string): void {
    try {
      this.app.secretStorage.setSecret(`obsidian-chat-api-key-${provider}`, key);
    } catch {
      // SecretStorage not available
    }
  }
}
