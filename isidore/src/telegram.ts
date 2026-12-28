import { createHmac, timingSafeEqual } from "node:crypto";
import { MAX_UPLOAD_BYTES, MAX_UPLOADS_PER_TURN } from "./limits.ts";
import type { ModelCapabilities } from "./model-capabilities.ts";
import {
  approvalCallbackData,
  parseApprovalCallback,
  type ApprovalRequest,
  type ApprovalStore,
} from "./approvals.ts";
import { findCategory, normalizeCategoriesProvider, type CategoriesConfig, type CategoriesProvider, type CategoryDef, type CategorySource } from "./categories.ts";
import type { Runner } from "./runner.ts";

import { readTemplateAsset } from "./templates.ts";
import { isDone, newId, rootId, type Task, type TaskStore } from "./store.ts";
import { approveCollectionPromotion, approvePromotion } from "./tools-api.ts";
import type { CollectionRegistry, ToolCollection } from "./collections.ts";
import type { ToolRegistry } from "./tools.ts";
import { UploadError, adoptUploads, removeStagedUpload, stageUpload } from "./uploads.ts";

const TASK_ID = /\bt_[0-9a-f]{12}\b/;
const MAX_MESSAGE = 3_800; // Telegram's hard limit is 4096; leave room for a header.

/** Escape the characters Telegram's HTML parse mode treats as markup. */
function escapeHtml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function escapeAttribute(text: string): string {
  return escapeHtml(text).replace(/"/g, "&quot;");
}

/** Markdown inline spans that map onto Telegram's supported HTML tags. */
const INLINE =
  /(`[^`\n]+`)|(\*\*[^*\n]+\*\*)|(__[^_\n]+__)|(~~[^~\n]+~~)|(\|\|[^|\n]+\|\|)|(\[[^\]\n]*\]\([^()\s]+\))|((?<![\w*])\*(?!\s)[^*\n]+?(?<!\s)\*(?![\w*]))|((?<![\w_])_(?!\s)[^_\n]+?(?<!\s)_(?![\w_]))/g;

function formatInline(text: string): string {
  let out = "";
  let last = 0;
  for (const match of text.matchAll(INLINE)) {
    const token = match[0];
    out += escapeHtml(text.slice(last, match.index));
    if (token.startsWith("`")) out += `<code>${escapeHtml(token.slice(1, -1))}</code>`;
    else if (token.startsWith("**") || token.startsWith("__")) out += `<b>${formatInline(token.slice(2, -2))}</b>`;
    else if (token.startsWith("~~")) out += `<s>${formatInline(token.slice(2, -2))}</s>`;
    else if (token.startsWith("||")) out += `<span class="tg-spoiler">${formatInline(token.slice(2, -2))}</span>`;
    else if (token.startsWith("[")) {
      const split = token.indexOf("](");
      out += `<a href="${escapeAttribute(token.slice(split + 2, -1))}">${formatInline(token.slice(1, split))}</a>`;
    } else out += `<i>${formatInline(token.slice(1, -1))}</i>`;
    last = match.index + token.length;
  }
  return out + escapeHtml(text.slice(last));
}

const FENCE = /^\s*(`{3,}|~{3,})(.*)$/;

interface Fence {
  /** Opening line, used to reopen the block when a chunk is split. */
  open: string;
  /** Closing delimiter for the HTML block. */
  close: string;
  char: string;
  length: number;
}

function fenceAt(line: string): { marker: string; char: string; length: number; info: string } | null {
  const match = FENCE.exec(line);
  if (!match) return null;
  return { marker: match[1], char: match[1][0], length: match[1].length, info: match[2].trim() };
}

/** Convert agent Markdown to the subset of HTML Telegram renders. */
function formatHtml(markdown: string): string {
  const out: string[] = [];
  let fence: Fence | null = null;
  for (const line of markdown.split("\n")) {
    const marker = fenceAt(line);
    if (fence) {
      if (marker && marker.char === fence.char && marker.length >= fence.length) {
        out.push(fence.close);
        fence = null;
      } else {
        out.push(escapeHtml(line));
      }
      continue;
    }
    if (marker) {
      const language = marker.info.replace(/[^\w.+-]/g, "");
      fence = { open: line, close: language ? "</code></pre>" : "</pre>", char: marker.char, length: marker.length };
      out.push(language ? `<pre><code class="language-${language}">` : "<pre>");
      continue;
    }
    const heading = /^\s{0,3}#{1,6}\s+(.*)$/.exec(line);
    if (heading) {
      out.push(`<b>${formatInline(heading[1])}</b>`);
      continue;
    }
    const quote = /^\s{0,3}>\s?(.*)$/.exec(line);
    if (quote) {
      out.push(`<blockquote>${formatInline(quote[1])}</blockquote>`);
      continue;
    }
    const bullet = /^(\s*)[-*+]\s+(.*)$/.exec(line);
    if (bullet) {
      out.push(`${bullet[1]}• ${formatInline(bullet[2])}`);
      continue;
    }
    out.push(formatInline(line));
  }
  if (fence) out.push(fence.close);
  return out.join("\n");
}

/**
 * Split Markdown into chunks below Telegram's message limit, cutting at line
 * boundaries and closing/reopening a fenced code block when a split lands
 * inside one, so every chunk formats cleanly on its own.
 */
function chunks(text: string, limit = MAX_MESSAGE): string[] {
  const result: string[] = [];
  let current: string[] = [];
  let length = 0;
  let fence: Fence | null = null;

  const add = (line: string): void => {
    if (current.length) length += 1;
    current.push(line);
    length += line.length;
  };
  const flush = (): void => {
    if (!current.length) return;
    if (fence) {
      current.push(fence.close);
      length += 1 + fence.close.length;
    }
    result.push(current.join("\n"));
    // Reopen the fence in the next chunk, unless its opening line alone is too long.
    const reopen = fence !== null && fence.open.length + 2 < limit;
    current = reopen ? [fence!.open] : [];
    length = current.length ? current[0].length : 0;
    if (!reopen) fence = null;
  };

  for (const line of text.split("\n")) {
    const marker = fenceAt(line);
    const closing = !!(fence && marker && marker.char === fence.char && marker.length >= fence.length);
    let content = line;
    for (;;) {
      const capacity = limit - length - (current.length ? 1 : 0);
      if (content.length <= capacity) {
        add(content);
        break;
      }
      if (capacity > 0) {
        add(content.slice(0, capacity));
        content = content.slice(capacity);
      }
      flush();
    }
    if (closing) fence = null;
    else if (!fence && marker) fence = { open: line.replace(/^\s+/, ""), close: marker.marker, char: marker.char, length: marker.length };
  }
  flush();
  return result.length ? result : [""];
}

/**
 * Truncate a rendered message to `limit` UTF-16 code units, appending an
 * ellipsis and closing any HTML tags the cut left open, so Telegram never
 * rejects malformed entities. Telegram's hard cap is 4096 characters;
 * MAX_MESSAGE leaves headroom.
 */
function clampMessage(text: string, limit = MAX_MESSAGE): string {
  if (text.length <= limit) return text;
  const cut = text.slice(0, Math.max(0, limit - 1));
  const open: string[] = [];
  const tagRe = /<(\/?)([a-z]+)(?:\s[^>]*)?>/gi;
  let match: RegExpExecArray | null;
  while ((match = tagRe.exec(cut))) {
    const tag = match[2].toLowerCase();
    if (match[1] === "/") {
      if (open[open.length - 1] === tag) open.pop();
    } else {
      open.push(tag);
    }
  }
  let out = `${cut}…`;
  for (let index = open.length - 1; index >= 0; index--) out += `</${open[index]}>`;
  return out;
}

export interface TelegramOptions {
  apiBase?: string;
  /** Long-poll timeout in seconds (polling mode). */
  pollTimeout?: number;
  /** Public HTTPS URL Telegram posts updates to; null = long polling. */
  webhookUrl?: string | null;
  /** Value Telegram echoes in `X-Telegram-Bot-Api-Secret-Token`. */
  webhookSecret?: string | null;
  /** Tool registry for /tools and /approve (Phase 4); unset disables them. */
  registry?: ToolRegistry;
  /** Collection registry for grouped /tools lines and /approve col_…; optional. */
  collections?: CollectionRegistry;
  /** Out-of-band approval store (Phase 3); unset disables /allow, /deny and buttons. */
  approvals?: ApprovalStore;
  /** Service-only upload store root; enables photo/image-document handling. */
  uploadsRoot?: string;
  /** Model capability lookup for vision gating. */
  capabilities?: ModelCapabilities;
  /** Default model id used when a task has no explicit model. */
  defaultModel?: string | null;
  /** Categories config (static) or live provider (web-UI editor); null/unset disables categories and /category. */
  categories?: CategoriesConfig | null | CategoriesProvider;
  /** Debounce window in ms for grouping media_group_id albums. */
  albumDebounceMs?: number;
}

interface ImageItem {
  fileId: string;
  fileName?: string;
  knownSize?: number;
}

interface AlbumBuffer {
  chatId: string;
  items: ImageItem[];
  caption: string;
  replyTo: Record<string, unknown> | null;
  tooLarge: boolean;
  timer: NodeJS.Timeout;
}

function selectPhotoSize(photos: unknown[]): ImageItem | { tooLarge: true } | null {
  const valid: Array<{ fileId: string; fileSize?: number; area: number }> = [];
  let sawAny = false;
  for (const entry of photos) {
    if (!entry || typeof entry !== "object") continue;
    const p = entry as Record<string, unknown>;
    if (typeof p.file_id !== "string" || !p.file_id) continue;
    sawAny = true;
    const fileSize = typeof p.file_size === "number" ? p.file_size : undefined;
    if (fileSize !== undefined && fileSize > MAX_UPLOAD_BYTES) continue;
    const w = typeof p.width === "number" ? p.width : 0;
    const h = typeof p.height === "number" ? p.height : 0;
    valid.push({ fileId: p.file_id, fileSize, area: w * h });
  }
  if (!sawAny) return null;
  if (!valid.length) return { tooLarge: true };
  valid.sort((a, b) => (a.fileSize ?? a.area) - (b.fileSize ?? b.area));
  const best = valid[valid.length - 1];
  return { fileId: best.fileId, knownSize: best.fileSize };
}

/** Derive a webhook secret from the bot token: [A-Za-z0-9_-], stable across restarts. */
export function deriveWebhookSecret(token: string): string {
  return createHmac("sha256", token).update("isidore-telegram-webhook").digest("hex");
}

/**
 * Optional Telegram front-end. Disabled unless a token is configured.
 * Receives updates by long polling (default) or, when a webhook URL is set,
 * through `handleWebhook` (wired to `POST /telegram/webhook` by the server).
 */
export class TelegramBot {
  private readonly token: string;
  private readonly runner: Runner;
  private readonly store: TaskStore;
  private readonly allowedChats: Set<string>;
  private readonly registry: ToolRegistry | null;
  private readonly collections: CollectionRegistry | null;
  private readonly approvals: ApprovalStore | null;
  private readonly uploadsRoot: string | null;
  private readonly capabilities: ModelCapabilities | null;
  private readonly defaultModel: string | null;
  private readonly categories: CategoriesProvider;
  private readonly albumDebounceMs: number;
  private readonly apiBase: string;
  private readonly pollTimeout: number;
  readonly webhookUrl: string | null;
  private readonly webhookSecret: string;
  private readonly botId: string;
  /** Tasks whose final state was already posted (cancel reports twice). */
  private readonly notified = new Set<string>();
  /** Telegram file_id of the logo, so it is uploaded only once per process. */
  private logoFileId: string | null = null;
  private readonly albums = new Map<string, AlbumBuffer>();
  /** Chats that issued /new without a prompt and will start a fresh thread on the next message. */
  private readonly newConversation = new Set<string>();
  /** Per-chat sticky category override; null/absent means auto (runner classifies). */
  private readonly chatCategories = new Map<string, string | null>();
  private offset = 0;
  private stopped = false;

  constructor(token: string, runner: Runner, store: TaskStore, allowedChats: Set<string>, options: TelegramOptions = {}) {
    this.token = token;
    this.botId = token.split(":", 1)[0];
    this.runner = runner;
    this.store = store;
    this.allowedChats = allowedChats;
    this.registry = options.registry ?? null;
    this.collections = options.collections ?? null;
    this.approvals = options.approvals ?? null;
    this.uploadsRoot = options.uploadsRoot ?? null;
    this.capabilities = options.capabilities ?? null;
    this.defaultModel = options.defaultModel ?? null;
    // Fall back to the runner's categories provider so an app that wires
    // settings.categories only into the runner still gets Telegram categories.
    const runnerCategories =
      (runner as unknown as { categories?: CategoriesConfig | null | CategoriesProvider }).categories ?? null;
    this.categories = normalizeCategoriesProvider(
      options.categories !== undefined ? options.categories : runnerCategories,
    );
    this.albumDebounceMs = options.albumDebounceMs ?? 400;
    this.apiBase = (options.apiBase ?? "https://api.telegram.org").replace(/\/+$/, "");
    this.pollTimeout = options.pollTimeout ?? 30;
    this.webhookUrl = options.webhookUrl || null;
    this.webhookSecret = options.webhookSecret || deriveWebhookSecret(token);
  }

  get mode(): "webhook" | "polling" {
    return this.webhookUrl ? "webhook" : "polling";
  }

  /** Register the webhook, or clear it and long-poll. Retries until it succeeds or the bot stops. */
  async run(): Promise<void> {
    while (!this.stopped) {
      try {
        if (this.webhookUrl) {
          await this.call("setWebhook", {
            url: this.webhookUrl,
            secret_token: this.webhookSecret,
            allowed_updates: ["message", "callback_query"],
          });
          await this.ensureProfilePhoto();
          return;
        }
        // getUpdates is refused while a webhook is set (e.g. from a previous run).
        await this.call("deleteWebhook", {});
        break;
      } catch (error) {
        console.error(`telegram: ${this.mode} setup failed: ${String(error)}`);
        await new Promise((resolve) => setTimeout(resolve, 5000));
      }
    }
    await this.ensureProfilePhoto();
    await this.poll();
  }

  /**
   * Set the bot's Telegram profile photo to the isidore logo when it does not
   * already have an avatar (Bot API 9.4 `setMyProfilePhoto`, static JPEG only).
   * Best-effort: failures are logged and never prevent the bot from running.
   */
  private async ensureProfilePhoto(): Promise<void> {
    if (this.stopped) return;
    try {
      if (/^\d+$/.test(this.botId)) {
        const current = (await this.call("getUserProfilePhotos", {
          user_id: Number(this.botId),
          limit: 1,
        })) as { total_count?: unknown } | null;
        if (typeof current?.total_count === "number" && current.total_count > 0) return;
      }
      if (this.stopped) return;
      const source = readTemplateAsset("loutre-tete.jpg");
      const jpg = new Uint8Array(source.length);
      jpg.set(source);
      const form = new FormData();
      form.append("photo", JSON.stringify({ type: "static", photo: "attach://profile_photo" }));
      form.append("profile_photo", new Blob([jpg], { type: "image/jpeg" }), "loutre-tete.jpg");
      const response = await fetch(`${this.apiBase}/bot${this.token}/setMyProfilePhoto`, {
        method: "POST",
        body: form,
      });
      const data = (await response.json().catch(() => ({}))) as { ok?: boolean; description?: string };
      if (!response.ok || data.ok === false) {
        throw new Error(`setMyProfilePhoto: ${data.description ?? response.status}`);
      }
    } catch (error) {
      console.error(`telegram: profile photo setup failed: ${String(error)}`);
    }
  }

  /** Handle a webhook request. Returns false when the secret header does not match. */
  handleWebhook(secretHeader: string | string[] | undefined, update: unknown): boolean {
    const given = Buffer.from(typeof secretHeader === "string" ? secretHeader : "");
    const expected = Buffer.from(this.webhookSecret);
    if (given.length !== expected.length || !timingSafeEqual(given, expected)) return false;
    if (!update || typeof update !== "object") return true;
    const record = update as Record<string, unknown>;
    const id = Number(record.update_id ?? 0);
    // Telegram retries deliveries it considers failed; skip ones already seen.
    if (id && id < this.offset) return true;
    if (id) this.offset = id + 1;
    void this.handle(record).catch(() => {});
    return true;
  }

  private async poll(): Promise<void> {
    while (!this.stopped) {
      try {
        for (const update of await this.getUpdates()) {
          try {
            await this.handle(update);
          } catch {
            // keep polling through handler failures
          }
        }
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 5000));
      }
    }
  }

  private async call(method: string, body: Record<string, unknown>): Promise<unknown> {
    const response = await fetch(`${this.apiBase}/bot${this.token}/${method}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    const data = (await response.json()) as { ok?: boolean; description?: string; result?: unknown };
    if (!data.ok) throw new Error(`${method}: ${data.description ?? response.status}`);
    return data.result;
  }

  async stop(): Promise<void> {
    this.stopped = true;
    for (const album of this.albums.values()) clearTimeout(album.timer);
    this.albums.clear();
  }

  private async getUpdates(): Promise<Array<Record<string, unknown>>> {
    const response = await fetch(
      `${this.apiBase}/bot${this.token}/getUpdates?offset=${this.offset}&timeout=${this.pollTimeout}&allowed_updates=${encodeURIComponent('["message","callback_query"]')}`,
    );
    const data = (await response.json()) as { ok?: boolean; description?: string; result?: Array<Record<string, unknown>> };
    if (!data.ok) throw new Error(data.description ?? "getUpdates failed");
    const updates = data.result ?? [];
    for (const update of updates) {
      this.offset = Math.max(this.offset, Number(update.update_id ?? 0) + 1);
    }
    return updates;
  }

  /**
   * Send `text`, split into several messages; `tag` prefixes every part after
   * the first. Task output is Markdown, rendered with Telegram's HTML parse
   * mode; if Telegram rejects the markup, the plain text is sent instead.
   */
  async send(chatId: string | number, text: string, tag?: string): Promise<void> {
    const parts = chunks(text);
    for (const [index, part] of parts.entries()) {
      const header = tag && index > 0 ? `${tag} (${index + 1}/${parts.length})\n` : "";
      if (!(await this.post(chatId, header + formatHtml(part), "HTML"))) {
        if (!(await this.post(chatId, header + part))) return;
      }
    }
  }

  /** Send the bot logo with an HTML caption; false when Telegram rejects it. */
  private async sendLogo(chatId: string | number, caption: string): Promise<boolean> {
    try {
      const form = new FormData();
      form.append("chat_id", String(chatId));
      form.append("caption", caption);
      form.append("parse_mode", "HTML");
      if (this.logoFileId) {
        form.append("photo", this.logoFileId);
      } else {
        const source = readTemplateAsset("loutre-tete.png");
        const png = new Uint8Array(source.length);
        png.set(source);
        form.append("photo", new Blob([png], { type: "image/png" }), "loutre-tete.png");
      }
      const response = await fetch(`${this.apiBase}/bot${this.token}/sendPhoto`, { method: "POST", body: form });
      const data = (await response.json().catch(() => ({}))) as {
        ok?: boolean;
        result?: { photo?: Array<{ file_id?: string }> };
      };
      if (!response.ok || data.ok === false) return false;
      const photos = data.result?.photo ?? [];
      this.logoFileId = photos[photos.length - 1]?.file_id ?? null;
      return true;
    } catch {
      return false;
    }
  }

  private async post(
    chatId: string | number,
    text: string,
    parseMode?: string,
    extra: Record<string, unknown> = {},
  ): Promise<boolean> {
    try {
      const response = await fetch(`${this.apiBase}/bot${this.token}/sendMessage`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          chat_id: chatId,
          text,
          disable_web_page_preview: true,
          ...(parseMode ? { parse_mode: parseMode } : {}),
          ...extra,
        }),
      });
      const data = (await response.json().catch(() => ({}))) as { ok?: boolean };
      return response.ok && data.ok !== false;
    } catch {
      return false;
    }
  }

  private async handle(update: Record<string, unknown>): Promise<void> {
    const callback = update.callback_query;
    if (callback && typeof callback === "object") {
      await this.handleCallbackQuery(callback as Record<string, unknown>);
      return;
    }
    const message = (update.message ?? {}) as Record<string, unknown>;
    const chat = (message.chat ?? {}) as Record<string, unknown>;
    const chatId = String(chat.id ?? "");
    if (!chatId) return;
    if (!this.allowedChats.has(chatId)) return;

    const imageItem = this.extractImageItem(message);
    if (imageItem) {
      if ("tooLarge" in imageItem) {
        const mediaGroupId = typeof message.media_group_id === "string" ? message.media_group_id : null;
        if (mediaGroupId) {
          this.bufferAlbumTooLarge(chatId, mediaGroupId);
        } else {
          await this.send(chatId, "Image exceeds the 8 MB limit.");
        }
        return;
      }
      const caption = String(message.caption ?? "").trim();
      const replyTo = (message.reply_to_message ?? null) as Record<string, unknown> | null;
      const mediaGroupId = typeof message.media_group_id === "string" ? message.media_group_id : null;
      if (mediaGroupId) {
        this.bufferAlbumItem(chatId, mediaGroupId, imageItem, caption, replyTo);
        return;
      }
      await this.handleImageTurn(chatId, [imageItem], caption, replyTo);
      return;
    }

    const text = String(message.text ?? "").trim();
    if (!text) return;

    const cmdMatch = text.startsWith("/") ? /^(\/[^\s@]+)(?:@[^\s]+)?(?:\s+([\s\S]*))?$/.exec(text) : null;
    const command = cmdMatch ? cmdMatch[1].toLowerCase() : "";
    const rest = cmdMatch ? (cmdMatch[2] ?? "").trim() : "";

    // A reply to one of this bot's task messages continues that specific thread.
    const replyTo = (message.reply_to_message ?? null) as Record<string, unknown> | null;
    if (replyTo && !command) {
      const task = this.resolveReplyTask(replyTo);
      if (task) {
        this.newConversation.delete(chatId);
        await this.followup(chatId, task, text);
        return;
      }
    }

    if (command === "/start") {
      // Brand the first contact with the logo; fall back to the plain help text.
      if (!(await this.sendLogo(chatId, formatHtml(this.help())))) await this.send(chatId, this.help());
    } else if (command === "/help") await this.send(chatId, this.help());
    else if (command === "/category") await this.category(chatId, rest);
    else if (command === "/new") {
      if (!rest) {
        this.newConversation.add(chatId);
        await this.send(chatId, "Started a new conversation. Send your next message.");
      } else {
        this.newConversation.delete(chatId);
        await this.create(chatId, rest);
      }
    } else if (command === "/list") await this.list(chatId);
    else if (command === "/status") await this.status(chatId, rest);
    else if (command === "/cancel") await this.cancel(chatId, rest);
    else if (command === "/tools") await this.tools(chatId);
    else if (command === "/approve") await this.approve(chatId, rest);
    else if (command === "/allow") await this.allow(chatId, rest);
    else if (command === "/deny") await this.deny(chatId, rest);
    else if (command) await this.send(chatId, `Unknown command ${command}. Try /help.`);
    else if (this.newConversation.has(chatId)) {
      this.newConversation.delete(chatId);
      await this.create(chatId, text);
    } else {
      const latest = this.latestChatTask(chatId);
      if (latest) await this.followup(chatId, latest, text);
      else await this.create(chatId, text);
    }
  }

  private resolveReplyTask(replyTo: Record<string, unknown> | null): Task | null {
    if (!replyTo) return null;
    const from = (replyTo.from ?? {}) as Record<string, unknown>;
    const replyText = String(replyTo.text ?? replyTo.caption ?? "");
    const taskId = replyText.match(TASK_ID)?.[0];
    return taskId && String(from.id ?? "") === this.botId ? (this.store.get(taskId) ?? null) : null;
  }

  private latestChatTask(chatId: string): Task | null {
    const origin = `telegram:${chatId}`;
    const limit = typeof this.store.count === "function" ? Math.max(this.store.count(), 100) : 100;
    for (const task of this.store.list(limit)) {
      if (task.origin === origin && !task.schedule_id) return task;
    }
    return null;
  }

  private extractImageItem(message: Record<string, unknown>): ImageItem | { tooLarge: true } | null {
    if (Array.isArray(message.photo) && message.photo.length > 0) {
      return selectPhotoSize(message.photo);
    }
    const doc = message.document && typeof message.document === "object"
      ? (message.document as Record<string, unknown>)
      : null;
    if (!doc) return null;
    const mime = typeof doc.mime_type === "string" ? doc.mime_type.toLowerCase() : "";
    const fileName = typeof doc.file_name === "string" ? doc.file_name : undefined;
    const isImage = mime.startsWith("image/") || (fileName !== undefined && /\.(png|jpe?g|gif|webp)$/i.test(fileName));
    if (!isImage) return null;
    const fileId = typeof doc.file_id === "string" ? doc.file_id : "";
    if (!fileId) return null;
    const knownSize = typeof doc.file_size === "number" ? doc.file_size : undefined;
    if (knownSize !== undefined && knownSize > MAX_UPLOAD_BYTES) return { tooLarge: true };
    return { fileId, fileName, knownSize };
  }

  private bufferAlbumTooLarge(chatId: string, mediaGroupId: string): void {
    const key = `${chatId}:${mediaGroupId}`;
    const existing = this.albums.get(key);
    if (existing) {
      clearTimeout(existing.timer);
      existing.tooLarge = true;
      existing.timer = setTimeout(() => void this.flushAlbum(key).catch(() => {}), this.albumDebounceMs);
      return;
    }
    const timer = setTimeout(() => void this.flushAlbum(key).catch(() => {}), this.albumDebounceMs);
    this.albums.set(key, { chatId, items: [], caption: "", replyTo: null, tooLarge: true, timer });
  }

  private bufferAlbumItem(
    chatId: string,
    mediaGroupId: string,
    item: ImageItem,
    caption: string,
    replyTo: Record<string, unknown> | null,
  ): void {
    const key = `${chatId}:${mediaGroupId}`;
    const existing = this.albums.get(key);
    if (existing) {
      clearTimeout(existing.timer);
      existing.items.push(item);
      if (!existing.caption && caption) existing.caption = caption;
      if (!existing.replyTo && replyTo) existing.replyTo = replyTo;
      existing.timer = setTimeout(() => void this.flushAlbum(key).catch(() => {}), this.albumDebounceMs);
      return;
    }
    const timer = setTimeout(() => void this.flushAlbum(key).catch(() => {}), this.albumDebounceMs);
    this.albums.set(key, { chatId, items: [item], caption, replyTo, tooLarge: false, timer });
  }

  private async flushAlbum(key: string): Promise<void> {
    const album = this.albums.get(key);
    if (!album) return;
    this.albums.delete(key);
    if (this.stopped) return;
    if (album.tooLarge) {
      await this.send(album.chatId, "One or more images in the album exceed the 8 MB limit.");
      return;
    }
    await this.handleImageTurn(album.chatId, album.items, album.caption, album.replyTo);
  }

  /**
   * Download one Telegram file via getFile + file endpoint while enforcing
   * MAX_UPLOAD_BYTES. Secret hygiene: never log or embed the token-bearing URL.
   */
  private async downloadFile(fileId: string): Promise<{ buffer: Buffer; suggestedName?: string }> {
    const info = (await this.call("getFile", { file_id: fileId })) as {
      file_path?: unknown;
      file_size?: unknown;
    } | null;
    const filePath = typeof info?.file_path === "string" ? info.file_path.replace(/^\/+/, "") : "";
    if (!filePath) throw new Error("Telegram getFile returned no file_path");
    if (typeof info?.file_size === "number" && info.file_size > MAX_UPLOAD_BYTES) {
      throw new UploadError(413, "Image exceeds the 8 MB limit.");
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 30_000);
    timer.unref?.();
    let response: Response;
    try {
      response = await fetch(`${this.apiBase}/file/bot${this.token}/${filePath}`, {
        signal: controller.signal,
      });
    } catch {
      clearTimeout(timer);
      throw new Error("Telegram file download failed");
    }

    try {
      if (!response.ok) {
        throw new Error(`Telegram file download failed (HTTP ${response.status})`);
      }
      const clHeader = response.headers.get("content-length");
      if (clHeader) {
        const cl = Number.parseInt(clHeader, 10);
        if (Number.isFinite(cl) && cl > MAX_UPLOAD_BYTES) {
          controller.abort();
          throw new UploadError(413, "Image exceeds the 8 MB limit.");
        }
      }
      const chunks: Buffer[] = [];
      let total = 0;
      if (response.body) {
        for await (const chunk of response.body as AsyncIterable<Uint8Array>) {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          total += buf.byteLength;
          if (total > MAX_UPLOAD_BYTES) {
            controller.abort();
            throw new UploadError(413, "Image exceeds the 8 MB limit.");
          }
          chunks.push(buf);
        }
      }
      const buffer = Buffer.concat(chunks);
      const suggestedName = filePath.split("/").pop() || undefined;
      return { buffer, suggestedName };
    } finally {
      clearTimeout(timer);
    }
  }

  private async handleImageTurn(
    chatId: string,
    items: ImageItem[],
    caption: string,
    replyTo: Record<string, unknown> | null,
  ): Promise<void> {
    if (items.length > MAX_UPLOADS_PER_TURN) {
      await this.send(chatId, `Too many images (max ${MAX_UPLOADS_PER_TURN} per turn).`);
      return;
    }
    if (!this.uploadsRoot || !this.capabilities) {
      await this.send(chatId, "Image uploads are not configured.");
      return;
    }

    const cmdMatch = caption.startsWith("/") ? /^(\/[^\s@]+)(?:@[^\s]+)?(?:\s+([\s\S]*))?$/.exec(caption) : null;
    const isNewCommand = cmdMatch?.[1].toLowerCase() === "/new";
    const prompt = (isNewCommand ? (cmdMatch?.[2] ?? "").trim() : caption) || "Describe the attached image(s).";

    const replyTask = isNewCommand ? null : this.resolveReplyTask(replyTo);
    const targetTask = replyTask ?? (isNewCommand || this.newConversation.has(chatId) ? null : this.latestChatTask(chatId));
    let parent: Task | null = null;
    if (targetTask) {
      const root = rootId(targetTask);
      const turns = this.store.thread(root);
      const running = turns.find((turn) => !isDone(turn));
      if (running) {
        await this.send(chatId, `${running.id} is still running; wait for it or /cancel ${running.id}.`);
        return;
      }
      parent = turns[turns.length - 1] ?? targetTask;
    }

    const categoryFields = this.categoryFields(chatId);
    const overrideCategoryDef = this.categoryDef(categoryFields.category);
    const parentCategoryDef = this.categoryDef(parent?.category);
    const effectiveModel =
      parent?.model ?? overrideCategoryDef?.model ?? parentCategoryDef?.model ?? this.defaultModel;
    await this.capabilities.ensureFresh();
    const vision = this.capabilities.supportsVision(effectiveModel);
    if (vision === false) {
      await this.send(
        chatId,
        `Model ${effectiveModel ?? "(default)"} does not support images. Switch to a vision-capable model or send a text message.`,
      );
      return;
    }
    if (vision === null) {
      await this.send(
        chatId,
        `Cannot verify image support for ${effectiveModel ?? "(default)"} right now (model capabilities unavailable). Please try again later.`,
      );
      return;
    }

    const stagedIds: string[] = [];
    try {
      for (const item of items) {
        const { buffer, suggestedName } = await this.downloadFile(item.fileId);
        const staged = stageUpload(this.uploadsRoot, buffer, item.fileName ?? suggestedName);
        stagedIds.push(staged.id);
      }
    } catch (error) {
      for (const id of stagedIds) removeStagedUpload(this.uploadsRoot, id);
      const message = error instanceof UploadError ? error.message : "Failed to download image from Telegram.";
      await this.send(chatId, message);
      return;
    }

    if (parent) {
      const root = rootId(parent);
      const turns = this.store.thread(root);
      const running = turns.find((turn) => !isDone(turn));
      if (running) {
        for (const id of stagedIds) removeStagedUpload(this.uploadsRoot, id);
        await this.send(chatId, `${running.id} is still running; wait for it or /cancel ${running.id}.`);
        return;
      }
      this.newConversation.delete(chatId);
      const existing = turns.flatMap((t) => (Array.isArray(t.uploads) ? t.uploads : []));
      const uploads = adoptUploads(this.uploadsRoot, root, stagedIds, existing);
      const next = this.runner.create(prompt, {
        parent_id: parent.id,
        thread_id: root,
        model: parent.model,
        origin: `telegram:${chatId}`,
        uploads,
        ...categoryFields,
      });
      await this.send(
        chatId,
        `Queued ${next.id} (follow-up of ${root}, ${uploads.length} image${uploads.length === 1 ? "" : "s"})\n${prompt.slice(0, 500)}`,
      );
      return;
    }

    this.newConversation.delete(chatId);
    const taskId = newId();
    const uploads = adoptUploads(this.uploadsRoot, taskId, stagedIds);
    const task = this.runner.create(prompt, {
      id: taskId,
      origin: `telegram:${chatId}`,
      uploads,
      ...categoryFields,
    });
    await this.send(
      chatId,
      `Queued ${task.id} (${uploads.length} image${uploads.length === 1 ? "" : "s"})\n${prompt.slice(0, 500)}`,
    );
  }

  private async create(chatId: string, prompt: string): Promise<void> {
    const task = this.runner.create(prompt, { origin: `telegram:${chatId}`, ...this.categoryFields(chatId) });
    await this.send(chatId, `Queued ${task.id}\n${prompt.slice(0, 500)}`);
  }

  /** Continue `task`'s conversation: the prompt becomes the next turn of its thread. */
  private async followup(chatId: string, task: Task, prompt: string): Promise<void> {
    const root = rootId(task);
    const turns = this.store.thread(root);
    const running = turns.find((turn) => !isDone(turn));
    if (running) {
      await this.send(chatId, `${running.id} is still running; wait for it or /cancel ${running.id}.`);
      return;
    }
    const parent = turns[turns.length - 1] ?? task;
    const next = this.runner.create(prompt, {
      parent_id: parent.id,
      thread_id: root,
      model: parent.model,
      origin: `telegram:${chatId}`,
      ...this.categoryFields(chatId),
    });
    await this.send(chatId, `Queued ${next.id} (follow-up of ${root})\n${prompt.slice(0, 500)}`);
  }

  private categoryDef(id: string | null | undefined): CategoryDef | undefined {
    const config = this.categories();
    if (!config || !id) return undefined;
    return findCategory(config, id);
  }

  /** category/category_source overrides for a chat's next task (null = auto). */
  private categoryFields(chatId: string): { category: string | null; category_source: CategorySource | null } {
    const selected = this.chatCategories.get(chatId) ?? null;
    const def = this.categoryDef(selected);
    if (!def) return { category: null, category_source: null };
    return { category: def.id, category_source: "user" };
  }

  /** /category [id|auto|clear|off]: show or set this chat's sticky category. */
  private async category(chatId: string, rest: string): Promise<void> {
    const config = this.categories();
    if (!config) {
      await this.send(chatId, "Categories are not enabled. Allowed category IDs: (none).");
      return;
    }
    const arg = rest.trim();
    if (!arg) {
      const selected = this.chatCategories.get(chatId) ?? null;
      const lines = [
        `Current category: ${selected ?? "auto"}`,
        "",
        "Available categories:",
        ...config.categories.map((category) => `${category.id}  ${category.description}`),
        "",
        "Use /category <id> to select one, or /category auto to let isidore classify.",
      ];
      await this.send(chatId, lines.join("\n"));
      return;
    }
    const lowered = arg.toLowerCase();
    // Resolve a real category ID first so an ID named auto/clear/off is never
    // shadowed by the clear aliases below.
    const def = findCategory(config, arg) ?? findCategory(config, lowered);
    if (def) {
      this.chatCategories.set(chatId, def.id);
      await this.send(
        chatId,
        `Category set to ${def.id} (${def.description}). Use /category auto to clear.`,
      );
      return;
    }
    if (lowered === "auto" || lowered === "clear" || lowered === "off") {
      this.chatCategories.set(chatId, null);
      await this.send(chatId, "Category override cleared; isidore will classify automatically.");
      return;
    }
    const allowed = config.categories.map((category) => category.id).join(", ");
    await this.send(chatId, `Unknown category ${JSON.stringify(arg)}. Allowed category IDs: ${allowed}.`);
  }

  private async list(chatId: string): Promise<void> {
    const tasks = this.store.list(15);
    if (!tasks.length) {
      await this.send(chatId, "No tasks yet.");
      return;
    }
    await this.send(
      chatId,
      tasks.map((task) => `${task.id}  ${task.status.padEnd(9)}  ${task.prompt.slice(0, 60)}`).join("\n"),
    );
  }

  private async status(chatId: string, taskId: string): Promise<void> {
    const task = this.store.get(taskId);
    if (!task) {
      await this.send(chatId, `No task ${JSON.stringify(taskId)}.`);
      return;
    }
    await this.send(chatId, this.formatTask(task), task.id);
  }

  private async cancel(chatId: string, taskId: string): Promise<void> {
    if (!taskId) {
      await this.send(chatId, "Usage: /cancel <task-id>");
      return;
    }
    if (this.runner.cancel(taskId)) await this.send(chatId, `Cancelling ${taskId}.`);
    else await this.send(chatId, `${taskId} is unknown or already finished.`);
  }

  /** /tools: pending promotions + active global tools, concise (allowed chats only). */
  private async tools(chatId: string): Promise<void> {
    if (!this.registry) {
      await this.send(chatId, "Tool registry is not configured.");
      return;
    }
    const line = (id: string, name: string, extra: string): string => {
      const manifest = this.registry!.get(id);
      return `${id}  ${name}  ${manifest?.kind ?? "?"} v${manifest?.version ?? "?"}${extra}`;
    };
    // With a collection registry configured, member tools collapse under ONE
    // line per collection (the whole group is approved and bound together);
    // without one the listing is byte-for-byte what it always was.
    const collectionLine = (collection: ToolCollection, extra: string): string => {
      const names = collection.tool_ids.map((toolId) => this.registry!.getIndex(toolId)?.name ?? toolId);
      const noun = names.length === 1 ? "tool" : "tools";
      return `${collection.id}  ${collection.name}  rev ${collection.revision} (${names.length} ${noun}: ${names.join(", ")})${extra}`;
    };
    const pendingCollections = this.collections ? this.collections.list({ status: "pending_approval" }) : [];
    const pendingCollectionIds = new Set(pendingCollections.map((collection) => collection.id));
    const pending = this.registry
      .list({ status: "pending_approval" })
      .filter((index) => !(index.collection_id && pendingCollectionIds.has(index.collection_id)));
    const globalCollections = this.collections ? this.collections.list({ scope: "global", status: "active" }) : [];
    const globalCollectionIds = new Set(globalCollections.map((collection) => collection.id));
    const globals = this.registry
      .list({ scope: "global", status: "active" })
      .filter((index) => !(index.collection_id && globalCollectionIds.has(index.collection_id)));
    const pendingLines = [
      ...pendingCollections.map((collection) => collectionLine(collection, `\n  reason: ${collection.promotion_reason ?? "(none)"}`)),
      ...pending.map((index) => line(index.id, index.name, `\n  reason: ${index.promotion_reason ?? "(none)"}`)),
    ];
    const globalLines = [
      ...globalCollections.map((collection) => collectionLine(collection, "")),
      ...globals.map((index) => line(index.id, index.name, "")),
    ];
    const parts: string[] = [];
    parts.push(pendingLines.length ? `Pending approval:\n${pendingLines.join("\n")}` : "No tools pending approval.");
    parts.push(globalLines.length ? `Active global tools:\n${globalLines.join("\n")}` : "No active global tools.");
    parts.push("Approve with /approve <id> <version> (collections: /approve <col-id> [revision]) or the /tools web page.");
    await this.send(chatId, parts.join("\n\n"));
  }

  /**
   * /approve <id> [version|revision]: the same human-gated promotion path as
   * POST /api/tools/:id/approve. The version is PINNED (supplied, else the
   * version observed here) so a concurrent tool_update cannot slip an
   * unreviewed version through between the announcement and the promotion.
   * An id starting with "col_" routes to the collection path, pinning the
   * collection revision the same way so a concurrent member add/update cannot
   * promote an unreviewed tool set.
   */
  private async approve(chatId: string, rest: string): Promise<void> {
    if (!this.registry) {
      await this.send(chatId, "Tool registry is not configured.");
      return;
    }
    const [id, rawVersion] = rest.split(/\s+/).filter(Boolean);
    if (!id) {
      await this.send(chatId, "Usage: /approve <tool-id> [version] or /approve <col-id> [revision]");
      return;
    }
    if (id.startsWith("col_")) {
      const collections = this.collections;
      if (!collections) {
        await this.send(chatId, "Collection registry is not configured.");
        return;
      }
      let suppliedRevision: number | undefined;
      if (rawVersion !== undefined) {
        if (!/^\d+$/.test(rawVersion) || Number.parseInt(rawVersion, 10) < 1) {
          await this.send(chatId, "Revision must be a positive integer, e.g. /approve <col-id> 2");
          return;
        }
        suppliedRevision = Number.parseInt(rawVersion, 10);
      }
      // Echo name + revision BEFORE applying, and capture the revision as a
      // NUMBER first: CollectionRegistry.get returns the live mutable record,
      // so a concurrent member add/update during the await would otherwise
      // move the pin out from under the human's review (mirrors the tool path
      // below).
      const pendingCollection = collections.get(id);
      const pendingRevision = pendingCollection?.revision;
      if (pendingCollection) {
        const noun = pendingCollection.tool_ids.length === 1 ? "tool" : "tools";
        await this.send(
          chatId,
          `Approving collection ${pendingCollection.name} rev ${pendingCollection.revision} (${id}, ${pendingCollection.tool_ids.length} ${noun})…`,
        );
      }
      const outcome = approveCollectionPromotion(this.registry, collections, id, suppliedRevision ?? pendingRevision);
      if (!outcome.ok) {
        await this.send(chatId, `Not approved: ${outcome.error}`);
        return;
      }
      const members = outcome.members.map((member) => member.name).join(", ");
      await this.send(
        chatId,
        `Approved collection ${outcome.collection.name} (${id}): ${members} now active and global for new tasks.`,
      );
      return;
    }
    let suppliedVersion: number | undefined;
    if (rawVersion !== undefined) {
      if (!/^\d+$/.test(rawVersion) || Number.parseInt(rawVersion, 10) < 1) {
        await this.send(chatId, "Version must be a positive integer, e.g. /approve <tool-id> 3");
        return;
      }
      suppliedVersion = Number.parseInt(rawVersion, 10);
    }
    // Echo name + version BEFORE applying so the human sees exactly what is
    // being approved (the web UI sends expected_version for the same reason).
    // Capture the version as a NUMBER: getIndex returns the live mutable index,
    // so a concurrent tool_update during the await would otherwise move it.
    const pending = this.registry.getIndex(id);
    const pendingVersion = pending?.current_version;
    if (pending) {
      await this.send(chatId, `Approving ${pending.name} v${pending.current_version} (${id})…`);
    }
    // Pin the reviewed version: the supplied one, else the version captured
    // before `await this.send(...)`. A mismatch (concurrent tool_update) is
    // refused with a 409 rather than activating unreviewed sources.
    const outcome = approvePromotion(this.registry, id, suppliedVersion ?? pendingVersion);
    if (!outcome.ok) {
      await this.send(chatId, `Not approved: ${outcome.error}`);
      return;
    }
    await this.send(chatId, `Approved ${id} (${outcome.index.name} v${outcome.index.current_version}): now active and global for new tasks.`);
  }

  /**
   * Post a pending approval with inline Approve/Deny buttons (Phase 3).
   *
   * Routing: a `telegram:<chatId>` approval goes back to the chat that started
   * the task; a `web`/`scheduler:*` approval is broadcast to every allowed chat
   * (there is no single Telegram conversation to target). `allowedChats`
   * membership is the authorisation, so an unauthorised origin chat is dropped.
   */
  async notifyApproval(approval: ApprovalRequest): Promise<void> {
    if (!approval || approval.status !== "pending") return;
    const text = this.formatApproval(approval);
    const reply_markup = this.approvalKeyboard(approval);
    const chats = approval.origin.startsWith("telegram:")
      ? [approval.origin.slice("telegram:".length)]
      : [...this.allowedChats];
    for (const chatId of chats) {
      if (!this.allowedChats.has(chatId)) continue;
      if (await this.post(chatId, text, "HTML", { reply_markup })) continue;
      // HTML was rejected (or the message was somehow oversized): fall back to
      // a bounded plain-text notification so the approval is not silently lost.
      const plain = clampMessage(`Approval required (${approval.id}): ${approval.summary}`, MAX_MESSAGE);
      if (!(await this.post(chatId, plain, undefined, { reply_markup }))) {
        console.error(`isidore: telegram: failed to deliver approval ${approval.id} to chat ${chatId}`);
      }
    }
  }

  /**
   * Render the human-readable approval card. Every dynamic value is escaped:
   * the agent-authored summary reaches Telegram message text, so it must be
   * marked as unverified and never interpreted as markup. The result is always
   * bounded to Telegram's message limit (open tags closed on truncation).
   */
  private formatApproval(approval: ApprovalRequest, suffix = ""): string {
    const tool = escapeHtml(approval.tool_name) + (approval.tool_version === null ? "" : ` v${approval.tool_version}`);
    const heading = approval.kind === "browser_handoff" ? "<b>Browser handoff required</b>" : "<b>Approval required</b>";
    const headerLines = [heading, `tool: ${tool}`];
    if (approval.summary_source === "agent") {
      headerLines.push("<i>description provided by the agent - not verified by isidore</i>");
    }
    const footer = `id: <code>${approval.id}</code>${suffix}`;
    const argsJson = Object.keys(approval.args).length ? escapeHtml(JSON.stringify(approval.args)) : "";
    const build = (summaryText: string, args: string): string => {
      const lines = [...headerLines, summaryText];
      if (args) lines.push(`<pre>${args}</pre>`);
      lines.push(footer);
      return lines.join("\n");
    };
    // The footer (id + decision/actor/reason suffix) is NEVER truncated away:
    // budget the args preview, then the summary, so the closing tags and the
    // outcome always survive.
    const overhead = build("", "").length;
    let summary = escapeHtml(approval.summary);
    let args = argsJson;
    if (args) {
      const wrapper = "<pre></pre>".length;
      const room = MAX_MESSAGE - overhead - summary.length - wrapper;
      if (room <= 1) args = "";
      else if (args.length > room) args = `${args.slice(0, room - 1)}…`;
    }
    if (build(summary, args).length > MAX_MESSAGE) {
      const withoutSummary = build("", args).length;
      const room = Math.max(0, MAX_MESSAGE - withoutSummary - 1);
      summary = `${summary.slice(0, room)}…`;
    }
    // Last resort (an oversized suffix): tags-aware clamp, closing open tags.
    return clampMessage(build(summary, args), MAX_MESSAGE);
  }

  /** Build the inline keyboard, validating the Bot API 64-byte callback cap. */
  private approvalKeyboard(
    approvalOrId: ApprovalRequest | string,
  ): { inline_keyboard: Array<Array<{ text: string; callback_data: string }>> } {
    const id = typeof approvalOrId === "string" ? approvalOrId : approvalOrId.id;
    const isHandoff = typeof approvalOrId !== "string" && approvalOrId.kind === "browser_handoff";
    return {
      inline_keyboard: [[
        {
          text: isHandoff ? "Done — return control" : "Approve",
          callback_data: approvalCallbackData("approve", id),
        },
        {
          text: isHandoff ? "Cancel handoff" : "Deny",
          callback_data: approvalCallbackData("deny", id),
        },
      ]],
    };
  }

  /**
   * Handle an inline-keyboard press. `allowedChats` membership is the
   * authorisation, and the acting chat is recorded as `telegram:<chatId>` in
   * the audit trail (`ApprovalStore` writes `approval_resolved`).
   */
  private async handleCallbackQuery(query: Record<string, unknown>): Promise<void> {
    const callbackId = String(query.id ?? "");
    const message = (query.message ?? {}) as Record<string, unknown>;
    const chat = (message.chat ?? {}) as Record<string, unknown>;
    const chatId = String(chat.id ?? "");
    const messageId = typeof message.message_id === "number" ? message.message_id : undefined;
    if (!chatId) return;
    if (!this.allowedChats.has(chatId)) {
      await this.answerCallback(callbackId, "This chat is not authorised.");
      return;
    }
    const parsed = parseApprovalCallback(query.data);
    if (!parsed) {
      await this.answerCallback(callbackId, "Unknown action.");
      return;
    }
    if (!this.approvals) {
      await this.answerCallback(callbackId, "Approvals are not configured.");
      return;
    }
    const existing = this.approvals.get(parsed.id);
    if (!existing) {
      await this.answerCallback(callbackId, "Unknown or expired approval.");
      return;
    }
    // A second press (or a race with the Web UI) reports the settled state
    // instead of silently re-claiming the decision.
    if (existing.status !== "pending") {
      await this.answerCallback(callbackId, `Already ${existing.status}`);
      if (messageId !== undefined) await this.editApprovalMessage(chatId, messageId, existing);
      return;
    }
    const actor = `telegram:${chatId}` as const;
    const record =
      parsed.action === "approve"
        ? this.approvals.approve(parsed.id, { actor })
        : this.approvals.deny(parsed.id, { actor });
    if (!record) {
      await this.answerCallback(callbackId, "Unknown or expired approval.");
      return;
    }
    await this.answerCallback(callbackId, record.status === "approved" ? "Approved" : "Denied");
    if (messageId !== undefined) await this.editApprovalMessage(chatId, messageId, record);
  }

  private async answerCallback(callbackId: string, text: string): Promise<void> {
    if (!callbackId) return;
    try {
      await this.call("answerCallbackQuery", { callback_query_id: callbackId, text });
    } catch {
      // A failed acknowledgement must not abort the decision itself.
    }
  }

  /** Rewrite the approval card with the outcome and strip the buttons. */
  private async editApprovalMessage(chatId: string, messageId: number, record: ApprovalRequest): Promise<void> {
    const decision = record.status === "approved" ? "Approved" : record.status === "denied" ? "Denied" : record.status;
    const by = record.resolved_by ? ` by ${escapeHtml(record.resolved_by)}` : "";
    const reason = record.reason ? `\n${escapeHtml(record.reason)}` : "";
    try {
      await this.call("editMessageText", {
        chat_id: chatId,
        message_id: messageId,
        text: this.formatApproval(record, `\n\n<b>${decision}</b>${by}${reason}`),
        parse_mode: "HTML",
        reply_markup: { inline_keyboard: [] },
      });
    } catch {
      // The decision is already recorded; a stale/edited message is cosmetic.
    }
  }

  /** /allow <approval-id>: text fallback when the buttons are unusable. */
  private async allow(chatId: string, rest: string): Promise<void> {
    if (!this.approvals) {
      await this.send(chatId, "Approvals are not configured.");
      return;
    }
    const id = rest.trim().split(/\s+/, 1)[0] ?? "";
    if (!id) {
      await this.send(chatId, "Usage: /allow <approval-id>");
      return;
    }
    const record = this.approvals.approve(id, { actor: `telegram:${chatId}` });
    if (!record) {
      await this.send(chatId, `No approval ${id}.`);
      return;
    }
    if (record.status !== "approved") {
      await this.send(chatId, `Approval ${id} is already ${record.status}.`);
      return;
    }
    await this.send(chatId, `Approved ${id} (${record.tool_name}).`);
  }

  /** /deny <approval-id> [reason]: text fallback with an optional reason. */
  private async deny(chatId: string, rest: string): Promise<void> {
    if (!this.approvals) {
      await this.send(chatId, "Approvals are not configured.");
      return;
    }
    const match = /^(\S+)(?:\s+([\s\S]*))?$/.exec(rest.trim());
    const id = match?.[1] ?? "";
    const reason = (match?.[2] ?? "").trim() || undefined;
    if (!id) {
      await this.send(chatId, "Usage: /deny <approval-id> [reason]");
      return;
    }
    const record = this.approvals.deny(id, { actor: `telegram:${chatId}`, reason });
    if (!record) {
      await this.send(chatId, `No approval ${id}.`);
      return;
    }
    if (record.status !== "denied") {
      await this.send(chatId, `Approval ${id} is already ${record.status}.`);
      return;
    }
    await this.send(chatId, `Denied ${id} (${record.tool_name}).`);
  }

  /** Called by the runner whenever a task changes state. */
  async notify(task: Task): Promise<void> {
    if (!task.origin.startsWith("telegram:")) return;
    const chatId = task.origin.split(":", 2)[1];
    // The origin can come from the API or a schedule: only post to allowed chats.
    if (!this.allowedChats.has(chatId)) return;
    if (!isDone(task) || this.notified.has(task.id)) return;
    this.notified.add(task.id);
    await this.send(chatId, this.formatTask(task), task.id);
  }

  private formatTask(task: Task): string {
    let head = `${task.id}  ${task.status}`;
    if (task.exit_code !== null) head += `  (exit ${task.exit_code})`;
    if (task.schedule_id) head += `  [schedule ${task.schedule_id}]`;
    if (task.thread_id) head += `  [follow-up of ${task.thread_id}]`;
    if (task.category) head += `  [${task.category}${task.category_source ? ` (${task.category_source})` : ""}]`;
    let body = task.output.trim();
    if (task.error) body += `\n\nstderr:\n${task.error.trim()}`;
    return `${head}\n${task.prompt.slice(0, 300)}\n\n${body}`.trim();
  }

  private help(): string {
    return [
      "isidore - spawn isolated Pi tasks",
      "",
      "/new [prompt]   start a new conversation",
      ...(this.categories() ? ["/category [id|auto]   show or choose the task category for this chat"] : []),
      "messages continue the current conversation (reply to a task message to switch threads)",
      "/list           recent tasks",
      "/status <id>    task details and output",
      "/cancel <id>    cancel a task",
      "/tools          pending tool promotions + active global tools",
      "/approve <id> [version|revision]   approve a pending tool or collection promotion (global scope)",
      "/allow <id>     approve a pending tool action",
      "/deny <id> [reason]   deny a pending tool action",
      "/help           this message",
    ].join("\n");
  }
}
