import type { ChatSettings } from "../types";

/**
 * With the "Log API traffic" setting on, print a request or response to the
 * developer console, to see exactly what a provider was sent and returned.
 * Console only: nothing is written to disk or synced. Off by default, since
 * requests carry note contents.
 */
export function logApi(settings: Pick<ChatSettings, "debugLog" | "provider">, label: "request" | "response", data: unknown): void {
  if (!settings.debugLog) return;
  console.log(`[Obsidian Chat] ${settings.provider} ${label}`, data);
}

/** A response for the log: its JSON, or its text when it isn't JSON (reading `json` then throws). */
export function loggable(response: { status: number; json: unknown; text: string }): unknown {
  try {
    return { status: response.status, body: response.json };
  } catch {
    return { status: response.status, text: response.text };
  }
}
