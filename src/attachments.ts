import { App, TFile, normalizePath } from "obsidian";
import type { Attachment, ContentBlock, UnifiedMessage } from "./types";
import { uniqueId } from "./util/id";

/**
 * Files attached to a message, and images or PDFs a tool read from the vault.
 *
 * Messages carry attachments by reference: a chat's history is saved in
 * chat-state.json, which syncs, and base64 images would bloat it. Files the
 * user attaches are written to the plugin's own `attachments` folder (not the
 * vault, so chatting leaves nothing in it), images resized first. Vault files a
 * tool read stay where they are. The bytes are read again for each request
 * (`withAttachmentData`), from a small memory cache. Text files aren't stored:
 * their contents go into the message itself, which works with every provider.
 *
 * Nothing deletes a chat's files when the chat goes, since another device may
 * still show it. `cleanAttachments` removes files no saved chat refers to, once
 * they're a week old, so a file that synced ahead of the chat naming it stays.
 */

/** Images the providers all take as they are. */
const IMAGE_TYPES: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
};
/** Images the webview can usually decode, sent converted to JPEG. */
const CONVERTED_IMAGE_TYPES: Record<string, string> = {
  bmp: "image/bmp",
  avif: "image/avif",
  heic: "image/heic",
  heif: "image/heif",
  tif: "image/tiff",
  tiff: "image/tiff",
};
const SENT_AS_IS = new Set(Object.values(IMAGE_TYPES));

/** Longest side sent. Anthropic scales anything larger down to about this. */
const MAX_IMAGE_EDGE = 1568;
/** An image this size or less, within the edge, goes as it is. Anthropic's limit is 5 MB. */
const MAX_IMAGE_BYTES = 3_500_000;
/** Base64 grows this by a third, and a request has a 32 MB cap at Anthropic. */
export const MAX_PDF_BYTES = 10_000_000;
/** As with skills: past this a text file is more than a message should carry. */
export const MAX_TEXT_BYTES = 200_000;
/** Per message. */
export const MAX_ATTACHMENTS = 10;
/** A file no saved chat names is kept this long, in case its chat hasn't synced yet. */
const ORPHAN_GRACE_MS = 7 * 24 * 60 * 60 * 1000;

const PLUGIN_ID = "obsidian-chat";

/** Where attached files are kept: the plugin's folder, which syncs with chat-state.json. */
export function attachmentsFolder(app: App): string {
  return normalizePath(`${app.vault.configDir}/plugins/${PLUGIN_ID}/attachments`);
}

function extensionOf(name: string): string {
  const dot = name.lastIndexOf(".");
  return dot < 0 ? "" : name.slice(dot + 1).toLowerCase();
}

/** What a vault file would be sent as, if it's an image or a PDF. */
export function vaultFileKind(file: TFile): "image" | "pdf" | null {
  const ext = file.extension.toLowerCase();
  if (ext === "pdf") return "pdf";
  if (ext in IMAGE_TYPES || ext in CONVERTED_IMAGE_TYPES) return "image";
  return null;
}

/** A vault image or PDF as an attachment, for a tool result. */
export function vaultAttachment(file: TFile): Attachment | null {
  const kind = vaultFileKind(file);
  if (!kind) return null;
  const ext = file.extension.toLowerCase();
  return {
    kind,
    name: file.name,
    mediaType: kind === "pdf" ? "application/pdf" : IMAGE_TYPES[ext] ?? CONVERTED_IMAGE_TYPES[ext],
    size: file.stat.size,
    store: "vault",
    path: file.path,
  };
}

export function formatBytes(n: number): string {
  if (n < 1000) return `${n} B`;
  if (n < 1_000_000) return `${Math.round(n / 1000)} KB`;
  return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, "")} MB`;
}

// ─── Reading what the user attaches ─────────────────────────────────────────

/** A file picked, pasted or dropped, ready to send: not written anywhere yet. */
export interface PendingAttachment {
  /** For the chip's key and remove button. */
  id: string;
  kind: Attachment["kind"];
  name: string;
  mediaType: string;
  size: number;
  /** An image or PDF's bytes, as they'll be saved (an image already resized). */
  bytes?: ArrayBuffer;
  /** A text file's contents. */
  text?: string;
  /** An image's thumbnail, an object URL to revoke when it goes. */
  previewUrl?: string;
}

/**
 * Read a file the user attached. Throws with a message for the user when it
 * can't be sent: a type no provider reads, or too large.
 */
export async function readPending(file: File): Promise<PendingAttachment> {
  // Pasted images are often all called "image.png"; a screenshot may have no name.
  const name = file.name || (file.type.startsWith("image/") ? `image.${file.type.slice(6)}` : "file");
  const ext = extensionOf(name);
  const id = uniqueId("att-");

  const isImage = ext in IMAGE_TYPES || ext in CONVERTED_IMAGE_TYPES || file.type.startsWith("image/");
  // SVG is text, and the providers don't take it as an image.
  if (isImage && ext !== "svg" && file.type !== "image/svg+xml") {
    const image = await prepareImage(await file.arrayBuffer(), file.type || IMAGE_TYPES[ext] || "");
    const blob = new Blob([image.bytes], { type: image.mediaType });
    return {
      id,
      kind: "image",
      name,
      mediaType: image.mediaType,
      size: image.bytes.byteLength,
      bytes: image.bytes,
      previewUrl: URL.createObjectURL(blob),
    };
  }

  if (ext === "pdf" || file.type === "application/pdf") {
    if (file.size > MAX_PDF_BYTES) {
      throw new Error(`${name} is ${formatBytes(file.size)}. PDFs can be up to ${formatBytes(MAX_PDF_BYTES)}.`);
    }
    return { id, kind: "pdf", name, mediaType: "application/pdf", size: file.size, bytes: await file.arrayBuffer() };
  }

  // Anything else is sent as text if it is text: code, CSV, logs, whatever the extension.
  if (file.size > MAX_TEXT_BYTES) {
    throw new Error(`${name} is ${formatBytes(file.size)}. Text files can be up to ${formatBytes(MAX_TEXT_BYTES)}.`);
  }
  const text = decodeText(await file.arrayBuffer());
  if (text === null) {
    throw new Error(`Can't attach ${name}: only images, PDFs and text files can be sent.`);
  }
  return { id, kind: "text", name, mediaType: file.type || "text/plain", size: file.size, text };
}

/** The bytes as UTF-8 text, or null if they aren't text. */
function decodeText(bytes: ArrayBuffer): string | null {
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    // Valid UTF-8 can still be binary; real text has no NULs.
    return text.includes("\u0000") ? null : text.replace(/^﻿/, "");
  } catch {
    return null;
  }
}

/**
 * An image as it will be sent: as it is when the providers take its type and it
 * is within the size limits, otherwise drawn smaller and encoded as JPEG.
 */
async function prepareImage(bytes: ArrayBuffer, mediaType: string): Promise<{ bytes: ArrayBuffer; mediaType: string }> {
  const img = await decodeImage(bytes, mediaType);
  const edge = Math.max(img.naturalWidth, img.naturalHeight);
  if (SENT_AS_IS.has(mediaType) && edge <= MAX_IMAGE_EDGE && bytes.byteLength <= MAX_IMAGE_BYTES) {
    return { bytes, mediaType };
  }
  const scale = Math.min(1, MAX_IMAGE_EDGE / edge);
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(img.naturalWidth * scale));
  canvas.height = Math.max(1, Math.round(img.naturalHeight * scale));
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("Couldn't prepare the image.");
  // JPEG has no transparency: white behind it rather than black.
  ctx.fillStyle = "#fff";
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
  const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/jpeg", 0.85));
  if (!blob) throw new Error("Couldn't prepare the image.");
  return { bytes: await blob.arrayBuffer(), mediaType: "image/jpeg" };
}

async function decodeImage(bytes: ArrayBuffer, mediaType: string): Promise<HTMLImageElement> {
  const url = URL.createObjectURL(new Blob([bytes], mediaType ? { type: mediaType } : {}));
  try {
    const img = new Image();
    img.src = url;
    await img.decode();
    return img;
  } catch {
    throw new Error("This image's format can't be read here. Try a PNG or JPEG.");
  } finally {
    URL.revokeObjectURL(url);
  }
}

/**
 * Write pending attachments' files to the attachments folder, as they're sent.
 * A text file's contents ride along in `text`, for the message.
 */
export async function savePending(
  app: App,
  pending: PendingAttachment[]
): Promise<Array<Attachment & { text?: string }>> {
  const folder = attachmentsFolder(app);
  const out: Array<Attachment & { text?: string }> = [];
  for (const p of pending) {
    if (p.kind === "text") {
      out.push({ kind: "text", name: p.name, mediaType: p.mediaType, size: p.size, text: p.text ?? "" });
      continue;
    }
    if (!(await app.vault.adapter.exists(folder))) await app.vault.adapter.mkdir(folder);
    const ext = p.kind === "pdf" ? "pdf" : p.mediaType.split("/")[1]?.replace("jpeg", "jpg") || "img";
    const file = `${uniqueId("")}.${ext}`;
    await app.vault.adapter.writeBinary(`${folder}/${file}`, p.bytes ?? new ArrayBuffer(0));
    out.push({ kind: p.kind, name: p.name, mediaType: p.mediaType, size: p.size, store: "chat", path: file });
  }
  return out;
}

// ─── Sending ────────────────────────────────────────────────────────────────

/** An attachment with its bytes, for one request. Never saved. */
export interface LoadedAttachment extends Attachment {
  /** Base64. Absent when the file is gone or can't be read. */
  data?: string;
}

/** Recently read files, so each request of a turn doesn't read and resize them again. */
const cache = new Map<string, { stamp: string; data: string; mediaType: string }>();
const CACHE_LIMIT = 24;

/**
 * The messages with each attachment's bytes loaded, for a request. Copies:
 * the history keeps references only, so nothing large is saved.
 */
export async function withAttachmentData(app: App, messages: UnifiedMessage[]): Promise<UnifiedMessage[]> {
  const load = (list: Attachment[]) => Promise.all(list.map((a) => loadAttachment(app, a)));
  return Promise.all(
    messages.map(async (m) => {
      const own = m.attachments?.length ? await load(m.attachments) : undefined;
      const hasBlockFiles = Array.isArray(m.content) && m.content.some((b) => b.attachments?.length);
      if (!own && !hasBlockFiles) return m;
      const content = Array.isArray(m.content)
        ? await Promise.all(
            m.content.map(async (b): Promise<ContentBlock> => (b.attachments?.length ? { ...b, attachments: await load(b.attachments) } : b))
          )
        : m.content;
      return { ...m, content, ...(own ? { attachments: own } : {}) };
    })
  );
}

async function loadAttachment(app: App, a: Attachment): Promise<LoadedAttachment> {
  if (a.kind === "text" || !a.path) return a;
  try {
    let stamp: string;
    let read: () => Promise<ArrayBuffer>;
    if (a.store === "vault") {
      const file = app.vault.getFileByPath(a.path);
      if (!file) return a;
      stamp = `${file.stat.mtime}:${file.stat.size}`;
      read = () => app.vault.readBinary(file);
    } else {
      const path = `${attachmentsFolder(app)}/${a.path}`;
      const stat = await app.vault.adapter.stat(path);
      if (!stat) return a;
      stamp = `${stat.mtime}:${stat.size}`;
      read = () => app.vault.adapter.readBinary(path);
    }
    const key = `${a.store}:${a.path}`;
    const hit = cache.get(key);
    if (hit && hit.stamp === stamp) {
      // Most recently used goes last.
      cache.delete(key);
      cache.set(key, hit);
      return { ...a, data: hit.data, mediaType: hit.mediaType };
    }
    let bytes = await read();
    let mediaType = a.mediaType;
    if (a.kind === "image" && a.store === "vault") {
      // Files the user attached were prepared when attached; a vault image may be a large photo.
      ({ bytes, mediaType } = await prepareImage(bytes, a.mediaType));
    } else if (bytes.byteLength > MAX_PDF_BYTES) {
      return a;
    }
    const data = toBase64(bytes);
    cache.set(key, { stamp, data, mediaType });
    while (cache.size > CACHE_LIMIT) cache.delete(cache.keys().next().value as string);
    return { ...a, data, mediaType };
  } catch (e) {
    console.warn("Obsidian Chat: couldn't read attachment", a.path, e);
    return a;
  }
}

function toBase64(bytes: ArrayBuffer): string {
  const view = new Uint8Array(bytes);
  let binary = "";
  // In chunks: one call with every byte overflows the argument limit.
  for (let i = 0; i < view.length; i += 0x8000) {
    binary += String.fromCharCode(...view.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

/** What a request says in place of a file it can't send. */
export function missingAttachmentText(a: Attachment): string {
  return `[The ${a.kind === "pdf" ? "PDF" : a.kind} "${a.name}" was attached here but is no longer available.]`;
}

/** A data: URL for a loaded attachment, as OpenAI-style APIs take files. */
export function dataUrl(a: LoadedAttachment): string {
  return `data:${a.mediaType};base64,${a.data}`;
}

// ─── Showing ────────────────────────────────────────────────────────────────

/** A URL the chat can show an attached image from, or null if it's gone. */
export function attachmentUrl(app: App, a: Attachment): string | null {
  if (!a.path) return null;
  if (a.store === "vault") {
    const file = app.vault.getFileByPath(a.path);
    return file ? app.vault.getResourcePath(file) : null;
  }
  return app.vault.adapter.getResourcePath(`${attachmentsFolder(app)}/${a.path}`);
}

// ─── Cleaning up ────────────────────────────────────────────────────────────

/** The attachments-folder files a saved state refers to, wherever they appear in it. */
export function referencedAttachments(state: unknown): Set<string> {
  const found = new Set<string>();
  const walk = (value: unknown): void => {
    if (Array.isArray(value)) {
      for (const v of value) walk(v);
    } else if (value && typeof value === "object") {
      const o = value as Record<string, unknown>;
      if (o.store === "chat" && typeof o.path === "string") found.add(o.path);
      for (const v of Object.values(o)) if (v && typeof v === "object") walk(v);
    }
  };
  walk(state);
  return found;
}

/**
 * Delete attached files no saved chat refers to, once they're old enough that
 * the chat naming one can't still be on its way from another device.
 */
export async function cleanAttachments(app: App, savedState: unknown): Promise<void> {
  // No saved state read means nothing is known to be unused.
  if (!savedState) return;
  const folder = attachmentsFolder(app);
  if (!(await app.vault.adapter.exists(folder))) return;
  const used = referencedAttachments(savedState);
  const { files } = await app.vault.adapter.list(folder);
  const now = Date.now();
  for (const path of files) {
    const name = path.slice(path.lastIndexOf("/") + 1);
    if (used.has(name)) continue;
    const stat = await app.vault.adapter.stat(path);
    if (stat && now - stat.mtime > ORPHAN_GRACE_MS) {
      await app.vault.adapter.remove(path).catch(() => {});
    }
  }
}
