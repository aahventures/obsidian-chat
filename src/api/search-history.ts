import type { ContentBlock, UnifiedMessage } from "../types";

/*
 * A provider-side web search stays in the history where it ran, as a
 * "web_search" block. Without it the model's next step sees its own sourced
 * text with no search before it, takes the text for made up (the system prompt
 * forbids claiming a search that didn't run), retracts it and searches again,
 * over and over.
 *
 * While the turn that ran it lasts, the block keeps Anthropic's own blocks
 * (`raw`), results and all, and they go back as they are, so the model can
 * check what it wrote against the pages. When the next turn starts they give
 * way to a short note of the query and the pages, which is also all that's
 * saved: the full results are large, and the chat file syncs.
 */

/** The note a search leaves in the history once its results are gone. */
export function searchNote(block: ContentBlock): string {
  const query = block.query ? `"${block.query}"` : "(no query given)";
  if (block.error) {
    return `[A web search ran here for ${query} and failed (${block.error}).]`;
  }
  const pages = (block.results ?? []).map((r) => `- ${r.title} (${r.url})`);
  if (pages.length === 0) {
    return `[A web search ran here for ${query}. Its results are no longer in this conversation.]`;
  }
  return [
    `[A web search ran here for ${query}. Its pages, whose text is no longer in this conversation:`,
    ...pages,
    `]`,
  ].join("\n");
}

/** The history with each search's provider blocks dropped, leaving its note. */
export function withoutSearchResults(messages: UnifiedMessage[]): UnifiedMessage[] {
  const hasRaw = (m: UnifiedMessage) =>
    Array.isArray(m.content) && m.content.some((b) => b.type === "web_search" && b.raw);
  if (!messages.some(hasRaw)) return messages;
  return messages.map((m) => {
    if (!hasRaw(m)) return m;
    const content = (m.content as ContentBlock[]).map((b) => {
      if (b.type !== "web_search" || !b.raw) return b;
      const { raw: _raw, ...rest } = b;
      return rest;
    });
    return { ...m, content };
  });
}

/**
 * The history with each search as a text note, for a request that can't send
 * the search itself: another provider, or Anthropic with web search off.
 */
export function searchesAsText(messages: UnifiedMessage[]): UnifiedMessage[] {
  const has = (m: UnifiedMessage) => Array.isArray(m.content) && m.content.some((b) => b.type === "web_search");
  if (!messages.some(has)) return messages;
  return messages.map((m) => {
    if (!has(m)) return m;
    const content = (m.content as ContentBlock[]).map((b): ContentBlock =>
      b.type === "web_search" ? { type: "text", text: searchNote(b) } : b
    );
    return { ...m, content };
  });
}
