import type { WebSearch } from "../types";

/**
 * A record of the search for later turns, saved chats and providers that
 * can't replay Anthropic blocks. Bound external titles and URLs so a single
 * result can't fill the context. The UI keeps the full list of links.
 */
export function searchNote(search: WebSearch): string {
  const query = search.query ? JSON.stringify(search.query.slice(0, 500)) : "(no query given)";
  const prefix = `[Web search for ${query}`;
  if (search.error) return `${prefix} failed (${search.error}).]`;
  if (!search.results.length) return `${prefix} returned no pages.]`;

  const lines = [`${prefix} completed. Page contents omitted.`];
  let remaining = 2000;
  for (const { title, url } of search.results) {
    const label = title === url ? "" : `${JSON.stringify(title.slice(0, 160))} `;
    const line = `- ${label}${JSON.stringify(url)}`;
    if (line.length > remaining) continue;
    lines.push(line);
    remaining -= line.length + 1;
  }
  return [...lines, "]"].join("\n");
}
