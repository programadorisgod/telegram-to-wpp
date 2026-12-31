import crypto from "node:crypto";
import dns from "node:dns";
import https from "node:https";
import { Telegraf } from "telegraf";
import type { TelegramConfig, TelegramUserInfo, TelegramLocationInfo, TelegramContactInfo } from "../types";
import {
  convertAnimatedWebpToMp4,
  convertAnimatedWebpToWebm,
  isAnimatedWebp,
} from "../utils/animatedSticker";

// ── Telegram Bot API Allowed Reaction Emojis ─────
export const TG_ALLOWED_REACTION_EMOJIS = new Set([
  "❤", "👍", "👎", "🔥", "🥰", "👏", "😁", "🤔", "🤯", "😱",
  "🤬", "😢", "🎉", "🤩", "🤮", "💩", "🙏", "👌", "🕊", "🤡",
  "🥱", "🥴", "😍", "🐳", "❤‍🔥", "🌚", "🌭", "💯", "🤣", "⚡",
  "🍌", "🏆", "💔", "🤨", "😐", "🍓", "🍾", "💋", "🖕", "😈",
  "😴", "😭", "🤓", "👻", "👨‍💻", "👀", "🎃", "🙈", "😇", "😨",
  "🤝", "✍", "🤗", "🫡", "🎅", "🎄", "☃", "💅", "🤪", "🗿",
  "🆒", "💘", "🙉", "🦄", "😘", "💊", "🙊", "😎", "👾", "🤷‍♂",
  "🤷", "🤷‍♀", "😡",
]);

const EMOJI_MAP: Record<string, string> = {
  "😂": "🤣",
  "❤️": "❤",
  "✅": "👍",
  "✔️": "👍",
  "☑️": "👍",
  "🤥": "🤡",
  "😮": "😱",
  "😯": "😱",
  "😲": "🤯",
  "🥺": "🥹",
  "🥳": "🎉",
  "🙌": "👏",
  "✨": "⚡",
  "💪": "🫡",
};

export function mapToTelegramEmoji(emoji: string): string | null {
  if (!emoji) return null;
  if (TG_ALLOWED_REACTION_EMOJIS.has(emoji)) return emoji;
  const stripped = emoji.replace(/\uFE0F/g, "");
  if (TG_ALLOWED_REACTION_EMOJIS.has(stripped)) return stripped;
  if (EMOJI_MAP[emoji]) return EMOJI_MAP[emoji];
  if (EMOJI_MAP[stripped]) return EMOJI_MAP[stripped];
  return null;
}

// ── Mime type constants ─────────────────────────
const MIME_WEBP = "image/webp";
const MIME_WEBM = "video/webm";
const MIME_MP4 = "video/mp4";

type ReplyInfo = { messageId?: number; text: string; fromName: string; isFromBot?: boolean };

type IncomingMediaHandler = (
  base64: string,
  mimetype: string,
  caption: string | undefined,
  fromName: string,
  fileName?: string,
  isSticker?: boolean,
  replyTo?: ReplyInfo,
  messageId?: number,
) => void;

// ── Telegram entity → HTML conversion ────────────

interface Entity {
  type: string;
  offset: number;
  length: number;
  url?: string;
  user?: { id: number };
}

/** Map a Telegram entity type to its HTML tag pair. Returns null for non-formatting entities. */
function getEntityTag(entity: Entity): [string, string] | null {
  switch (entity.type) {
    case "bold":
      return ["<b>", "</b>"];
    case "italic":
      return ["<i>", "</i>"];
    case "underline":
      return ["<u>", "</u>"];
    case "strikethrough":
      return ["<s>", "</s>"];
    case "spoiler":
      return ["<tg-spoiler>", "</tg-spoiler>"];
    case "code":
      return ["<code>", "</code>"];
    case "pre":
      return ["<pre>", "</pre>"];
    case "text_link": {
      const url = entity.url ? entity.url.replace(/&/g, "&amp;").replace(/"/g, "&quot;") : "#";
      return [`<a href="${url}">`, "</a>"];
    }
    case "text_mention":
      return [`<a href="tg://user?id=${entity.user?.id ?? 0}">`, "</a>"];
    default:
      return null;
  }
}

/**
 * Convert Telegram message text + entities → HTML suitable for parse_mode: "HTML".
 * Text segments are individually escaped so that literal `<`, `>`, `&` are safe.
 */
function entitiesToHtml(text: string, entities: Entity[] | undefined): string {
  const escapeHtml = (s: string) =>
    s
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");

  if (!entities || entities.length === 0) {
    return escapeHtml(text);
  }

  // Collect open/close events at each character position
  const opens: Map<number, string[]> = new Map();
  const closes: Map<number, string[]> = new Map();

  for (const entity of entities) {
    const tag = getEntityTag(entity);
    if (!tag) continue;
    const [openTag, closeTag] = tag;

    if (!opens.has(entity.offset)) opens.set(entity.offset, []);
    opens.get(entity.offset)!.push(openTag);

    const end = entity.offset + entity.length;
    if (!closes.has(end)) closes.set(end, []);
    closes.get(end)!.push(closeTag);
  }

  const positions = new Set<number>([...opens.keys(), ...closes.keys()]);
  const sortedPositions = [...positions].sort((a, b) => a - b);

  let result = "";
  let pos = 0;

  for (const evtPos of sortedPositions) {
    if (evtPos > pos) {
      result += escapeHtml(text.slice(pos, evtPos));
    }

    // Close inner tags before opening outer tags at the same position
    if (closes.has(evtPos)) result += closes.get(evtPos)!.join("");
    if (opens.has(evtPos)) result += opens.get(evtPos)!.join("");

    pos = evtPos;
  }

  if (pos < text.length) {
    result += escapeHtml(text.slice(pos));
  }

  return result;
}

/** Map a media message object to a fallback text label (used when replying to a captionless media). */
function getMediaFallbackText(msg: Record<string, unknown>): string | null {
  if ("photo" in msg) return "📷";
  if ("video" in msg) return "🎥";
  if ("audio" in msg) return "🎵";
  if ("voice" in msg) return "🎵";
  if ("document" in msg) return "📄";
  if ("sticker" in msg) return "🎨";
  if ("animation" in msg) return "🎬";
  if ("video_note" in msg) return "🎥";
  if ("venue" in msg || "location" in msg) return "📍";
  if ("contact" in msg) return "👤";
  return null;
}

/**
 * Extract plain text + formatting entities from any message-like object
 * (handles both text messages with `entities` and media messages with `caption_entities`).
 */
function messageTextAndEntities(
  msg: Record<string, unknown>,
): { text: string; entities: Entity[] | undefined } {
  if ("text" in msg && typeof msg.text === "string") {
    return { text: msg.text, entities: msg.entities as Entity[] | undefined };
  }
  if ("caption" in msg && typeof msg.caption === "string") {
    return { text: msg.caption, entities: msg.caption_entities as Entity[] | undefined };
  }
  return { text: "", entities: undefined };
}

const TRANSIENT_NET_ERRORS = new Set([
  "ECONNRESET",
  "ETIMEDOUT",
  "EPIPE",
  "ECONNABORTED",
  "EAI_AGAIN",
]);

function isTransientNetworkError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  const code = (err as NodeJS.ErrnoException).code;
  if (code && TRANSIENT_NET_ERRORS.has(code)) return true;
  return /socket hang up|ECONNRESET|ETIMEDOUT/i.test(err.message);
}

function sanitizeToken(message: string, token: string): string {
  return token ? message.split(token).join("[REDACTED]") : message;
}

export class TelegramClient {
  private bot: Telegraf;
  private incomingMediaHandler: IncomingMediaHandler | null = null;
  private agent: https.Agent;
  private mediaAgent: https.Agent;

  constructor(private config: TelegramConfig) {
    const ipv4Lookup: https.AgentOptions["lookup"] = (hostname, options, callback) => {
      const cb = typeof options === "function" ? options : callback;
      const opts = typeof options === "object" ? { ...options, family: 4 } : { family: 4 };
      dns.lookup(hostname, opts, cb);
    };

    this.agent = new https.Agent({
      keepAlive: true,
      keepAliveMsecs: 20000,
      lookup: ipv4Lookup,
    });
    // Use fresh IPv4 sockets for media transfers to avoid stale keep-alive ECONNRESET
    // and bypass Telegraf's SandwichStream/MultipartStream (broken on Node >=24).
    this.mediaAgent = new https.Agent({
      keepAlive: false,
      lookup: ipv4Lookup,
    });
    this.bot = new Telegraf(config.botToken, {
      telegram: { agent: this.agent },
    });
  }

  setOnMessageCallback(callback: (text: string, fromName: string, replyTo?: ReplyInfo, messageId?: number) => void): void {
    this.config.onMessage = callback;
  }

  setOnEditedMessageCallback(
    callback: (text: string, fromName: string, messageId: number, isMediaCaption: boolean) => void,
  ): void {
    this.config.onEditedMessage = callback;
  }

  setOnLocationCallback(
    callback: (location: TelegramLocationInfo, fromName: string, replyTo?: ReplyInfo, messageId?: number) => void,
  ): void {
    this.config.onLocation = callback;
  }

  setOnContactCallback(
    callback: (contact: TelegramContactInfo, fromName: string, replyTo?: ReplyInfo, messageId?: number) => void,
  ): void {
    this.config.onContact = callback;
  }

  setOnMediaCallback(callback: IncomingMediaHandler): void {
    this.incomingMediaHandler = callback;
  }

  setOnReactionCallback(callback: (messageId: number, emoji: string, fromName: string) => void): void {
    this.config.onReaction = callback;
  }

  setOnUserSeenCallback(callback: (user: TelegramUserInfo) => void): void {
    this.config.onUserSeen = callback;
  }

  private emitUserSeen(
    user?: { id?: number; is_bot?: boolean; first_name?: string; last_name?: string; username?: string },
  ): void {
    if (!user || user.is_bot || !user.id || !this.config.onUserSeen) return;
    this.config.onUserSeen({
      id: user.id,
      firstName: user.first_name || user.username || "Usuario",
      lastName: user.last_name,
      username: user.username,
    });
  }

  async syncGroupUsers(): Promise<number> {
    if (!this.config.groupId) return 0;
    try {
      const admins = await this.bot.telegram.getChatAdministrators(this.config.groupId);
      let count = 0;
      for (const member of admins) {
        if (!member.user.is_bot) {
          this.emitUserSeen(member.user);
          count++;
        }
      }
      return count;
    } catch (err) {
      console.warn("[TG] Failed to sync group admins:", err);
      return 0;
    }
  }

  start(): void {
    this.bot.on("message", async (ctx) => {
      if (!ctx.message || !ctx.from) return;

      // Filter messages from the bot itself
      if (ctx.botInfo && ctx.from.id === ctx.botInfo.id) return;

      if (ctx.chat?.id === this.config.groupId) {
        this.emitUserSeen(ctx.from);
      }

      // Identify bot senders clearly for WhatsApp
      const fromName = ctx.from.is_bot
        ? `🤖 ${ctx.from.first_name || ctx.from.username || "Bot"}`
        : (ctx.from.first_name || ctx.from.username || "Unknown");
      const messageId = ctx.message.message_id;

      // Filter out transient bot status messages (e.g. "⏳ Espere...", "🤖 Pensando...", "⏳ Descargando...")
      // so WhatsApp isn't spammed with temporary loading messages
      const rawText = "text" in ctx.message && typeof ctx.message.text === "string" ? ctx.message.text : "";
      if (ctx.from.is_bot && /^(?:⏳|🤖\s*Pensando\b|⚙\s*Procesando\b)/i.test(rawText.trim())) {
        console.log(`[TG] Ignoring transient bot status message: "${rawText.trim()}"`);
        return;
      }

      // ── Convert caption with entities when present ──
      const msgCtx = ctx.message as any;
      const captionEntities = msgCtx.caption_entities as Entity[] | undefined;
      const msgCaption = typeof msgCtx.caption === "string"
        ? entitiesToHtml(msgCtx.caption, captionEntities)
        : undefined;

      // ── Common reply detection (applies to all message types) ──
      let replyTo: ReplyInfo | undefined;
      const rawReply = (ctx.message as any).reply_to_message;
      if (rawReply) {
        const { text: replyText, entities: replyEntities } = messageTextAndEntities(rawReply);
        const replyMessageId = typeof rawReply.message_id === "number" ? rawReply.message_id : undefined;
        const replyFromName = rawReply.from?.is_bot
          ? `🤖 ${rawReply.from?.first_name || rawReply.from?.username || "Bot"}`
          : (rawReply.from?.first_name || rawReply.from?.username || "Unknown");
        const replyFromId = rawReply.from?.id;
        const isFromBot = ctx.botInfo ? replyFromId === ctx.botInfo.id : false;

        if (replyText) {
          replyTo = {
            messageId: replyMessageId,
            text: entitiesToHtml(replyText, replyEntities),
            fromName: replyFromName,
            isFromBot,
          };
        } else {
          // Media message without caption — use a fallback media type label
          const mediaLabel = getMediaFallbackText(rawReply);
          if (mediaLabel) {
            replyTo = {
              messageId: replyMessageId,
              text: mediaLabel,
              fromName: replyFromName,
              isFromBot,
            };
          } else if (replyMessageId !== undefined) {
            replyTo = {
              messageId: replyMessageId,
              text: "📎",
              fromName: replyFromName,
              isFromBot,
            };
          }
        }
      }

      // ── Photo detection ─────────────────────────────
      if ("photo" in ctx.message) {
        const photos = ctx.message.photo;
        if (photos && photos.length > 0) {
          const largest = photos[photos.length - 1];
          await this.handleIncomingFile(
            largest.file_id,
            "image/jpeg",
            msgCaption,
            fromName,
            undefined,
            undefined,
            replyTo,
            messageId,
          );
          return;
        }
      }

      // ── Audio detection ─────────────────────────────
      if ("audio" in ctx.message && ctx.message.audio) {
        await this.handleIncomingFile(
          ctx.message.audio.file_id,
          ctx.message.audio.mime_type ?? "audio/ogg",
          msgCaption,
          fromName,
          ctx.message.audio.file_name,
          undefined,
          replyTo,
          messageId,
        );
        return;
      }

      // ── Voice detection (voice messages/notes) ──────
      if ("voice" in ctx.message && ctx.message.voice) {
        const mime = ctx.message.voice.mime_type ?? "audio/ogg";
        await this.handleIncomingFile(
          ctx.message.voice.file_id,
          mime,
          undefined,
          fromName,
          undefined,
          undefined,
          replyTo,
          messageId,
        );
        return;
      }

      // ── Video detection ─────────────────────────────
      if ("video" in ctx.message && ctx.message.video) {
        await this.handleIncomingFile(
          ctx.message.video.file_id,
          ctx.message.video.mime_type ?? "video/mp4",
          msgCaption,
          fromName,
          undefined,
          undefined,
          replyTo,
          messageId,
        );
        return;
      }

      // ── Sticker detection ───────────────────────────
      if ("sticker" in ctx.message && ctx.message.sticker) {
        const sticker = ctx.message.sticker;

        // Video stickers (webm)
        if (sticker.is_video) {
          await this.handleIncomingFile(
            sticker.file_id,
            MIME_WEBM,
            undefined,
            fromName,
            undefined,
            true,
            replyTo,
            messageId,
          );
          return;
        }

        // Animated stickers (Lottie .tgs) — WhatsApp can't render them
        if (sticker.is_animated) {
          console.warn("[TG] Animated sticker from", fromName, "— not supported, sending notification");
          if (this.config.onMessage) {
            this.config.onMessage("🎨 sent an animated sticker (not supported)", fromName, undefined, messageId);
          }
          return;
        }

        // Static stickers (webp) — send as sticker
        await this.handleIncomingFile(
          sticker.file_id,
          MIME_WEBP,
          undefined,
          fromName,
          undefined,
          true,
          replyTo,
          messageId,
        );
        return;
      }

      // ── Video note (circular video) detection ───────
      if ("video_note" in ctx.message && ctx.message.video_note) {
        await this.handleIncomingFile(
          ctx.message.video_note.file_id,
          MIME_MP4,
          undefined,
          fromName,
          undefined,
          undefined,
          replyTo,
          messageId,
        );
        return;
      }

      // ── Animation (GIF) detection ──────────────────
      if ("animation" in ctx.message && ctx.message.animation) {
        const mime = ctx.message.animation.mime_type ?? MIME_MP4;
        await this.handleIncomingFile(
          ctx.message.animation.file_id,
          mime,
          msgCaption,
          fromName,
          undefined,
          undefined,
          replyTo,
          messageId,
        );
        return;
      }

      // ── Document detection (any file type) ──
      if ("document" in ctx.message && ctx.message.document) {
        const doc = ctx.message.document;
        const mime = doc.mime_type ?? "application/octet-stream";
        const fileName = doc.file_name ?? "document";
        await this.handleIncomingFile(
          doc.file_id,
          mime,
          msgCaption,
          fromName,
          fileName,
          undefined,
          replyTo,
          messageId,
        );
        return;
      }

      // ── Venue detection (location with title/address) ──
      if ("venue" in ctx.message && ctx.message.venue) {
        const v = ctx.message.venue;
        if (this.config.onLocation) {
          this.config.onLocation(
            {
              latitude: v.location.latitude,
              longitude: v.location.longitude,
              title: v.title,
              address: v.address,
              isLive: false,
            },
            fromName,
            replyTo,
            messageId,
          );
        }
        return;
      }

      // ── Location / live location detection ──
      if ("location" in ctx.message && ctx.message.location) {
        const loc = ctx.message.location;
        if (this.config.onLocation) {
          this.config.onLocation(
            {
              latitude: loc.latitude,
              longitude: loc.longitude,
              isLive: "live_period" in loc && Boolean(loc.live_period),
            },
            fromName,
            replyTo,
            messageId,
          );
        }
        return;
      }

      // ── Contact detection ──
      if ("contact" in ctx.message && ctx.message.contact) {
        const c = ctx.message.contact;
        if (this.config.onContact) {
          this.config.onContact(
            {
              phoneNumber: c.phone_number,
              firstName: c.first_name,
              lastName: c.last_name,
              vcard: c.vcard,
            },
            fromName,
            replyTo,
            messageId,
          );
        }
        return;
      }

      // ── Text only ───────────────────────────────────
      const text = "text" in ctx.message ? ctx.message.text ?? "" : "";
      if (!text) {
        console.warn(
          "[TG] Unhandled message type from",
          fromName,
          "— keys:",
          Object.keys(ctx.message).join(", "),
        );
        return;
      }

      const entities = msgCtx.entities as Entity[] | undefined;
      const htmlText = entitiesToHtml(text, entities);

      if (this.config.onMessage) {
        this.config.onMessage(htmlText, fromName, replyTo, messageId);
      }
    });

    this.bot.on("edited_message", async (ctx) => {
      try {
        const edited = ctx.editedMessage as unknown as Record<string, unknown> | undefined;
        if (!edited || !ctx.from) return;
        if (!ctx.chat || ctx.chat.id !== this.config.groupId) return;

        // Ignore edits from the bot itself
        if (ctx.botInfo && ctx.from.id === ctx.botInfo.id) return;

        this.emitUserSeen(ctx.from);

        const fromName = ctx.from.is_bot
          ? `🤖 ${ctx.from.first_name || ctx.from.username || "Bot"}`
          : (ctx.from.first_name || ctx.from.username || "Unknown");
        const messageId = typeof edited.message_id === "number" ? edited.message_id : undefined;
        if (!messageId) return;

        const isMedia =
          "photo" in edited ||
          "video" in edited ||
          "audio" in edited ||
          "document" in edited ||
          "animation" in edited;

        let htmlText = "";
        let isMediaCaption = false;

        if ("text" in edited && typeof edited.text === "string") {
          if (ctx.from.is_bot && /^(?:⏳|🤖\s*Pensando\b|⚙\s*Procesando\b)/i.test(edited.text.trim())) {
            return;
          }
          htmlText = entitiesToHtml(edited.text, edited.entities as Entity[] | undefined);
        } else if (isMedia) {
          isMediaCaption = true;
          if (typeof edited.caption === "string") {
            if (ctx.from.is_bot && /^(?:⏳|🤖\s*Pensando\b|⚙\s*Procesando\b)/i.test(edited.caption.trim())) {
              return;
            }
            htmlText = entitiesToHtml(edited.caption, edited.caption_entities as Entity[] | undefined);
          }
        } else {
          return;
        }

        console.log(`[TG EDIT] msg=${messageId} from="${fromName}" isMediaCaption=${isMediaCaption}`);

        if (this.config.onEditedMessage) {
          this.config.onEditedMessage(htmlText, fromName, messageId, isMediaCaption);
        }
      } catch (err) {
        console.error("[TG EDIT] Error processing update:", err);
      }
    });

    this.bot.on("message_reaction", async (ctx) => {
      try {
        if (!ctx.chat || ctx.chat.id !== this.config.groupId) return;
        if (ctx.messageReaction.user?.is_bot) return;

        this.emitUserSeen(ctx.messageReaction.user);

        const messageId = ctx.messageReaction.message_id;
        const newReactions = ctx.messageReaction.new_reaction || [];
        const emojiReaction = newReactions.find((r: any) => r.type === "emoji");
        const emoji = emojiReaction && "emoji" in emojiReaction ? (emojiReaction as any).emoji : "";
        const fromName = ctx.messageReaction.user?.first_name || "Telegram User";

        console.log(`[TG REACTION] msg=${messageId} emoji="${emoji}" from="${fromName}"`);

        if (this.config.onReaction) {
          this.config.onReaction(messageId, emoji, fromName);
        }
      } catch (err) {
        console.error("[TG REACTION] Error processing update:", err);
      }
    });

    const launchWithRetry = async (attempt = 1): Promise<void> => {
      try {
        await this.bot.launch(
          {
            allowedUpdates: ["message", "edited_message", "message_reaction"],
          },
          () => {
            console.log("[TG] Bot launched successfully");
            void this.syncGroupUsers();
          },
        );
      } catch (err: any) {
        const delay = Math.min(attempt * 5000, 30000);
        console.error(
          `[TG] Launch failed (${err?.message || err}), retrying in ${delay / 1000}s (attempt ${attempt})...`,
        );
        setTimeout(() => launchWithRetry(attempt + 1), delay);
      }
    };

    launchWithRetry();
  }

  private downloadBufferOnce(url: string, redirectsLeft = 5): Promise<Buffer> {
    return new Promise((resolve, reject) => {
      const req = https
        .get(url, { agent: this.mediaAgent, timeout: 30_000 }, (res) => {
          if (
            res.statusCode &&
            res.statusCode >= 300 &&
            res.statusCode < 400 &&
            res.headers.location &&
            redirectsLeft > 0
          ) {
            res.resume();
            return this.downloadBufferOnce(res.headers.location, redirectsLeft - 1).then(resolve, reject);
          }
          if (res.statusCode && res.statusCode >= 400) {
            res.resume();
            return reject(new Error(`Failed to download: status ${res.statusCode}`));
          }
          const chunks: Buffer[] = [];
          res.on("data", (chunk) => chunks.push(chunk));
          res.on("end", () => resolve(Buffer.concat(chunks)));
          res.on("error", reject);
        })
        .on("timeout", () => {
          req.destroy(new Error("Download request timed out"));
        })
        .on("error", reject);
    });
  }

  private async downloadBuffer(url: string, maxAttempts = 3): Promise<Buffer> {
    let lastErr: unknown;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        return await this.downloadBufferOnce(url);
      } catch (err) {
        lastErr = err;
        if (attempt < maxAttempts && isTransientNetworkError(err)) {
          await new Promise((r) => setTimeout(r, attempt * 500));
          continue;
        }
        throw err;
      }
    }
    throw lastErr;
  }

  private async handleIncomingFile(
    fileId: string,
    mimetype: string,
    caption: string | undefined,
    fromName: string,
    fileName?: string,
    isSticker?: boolean,
    replyTo?: ReplyInfo,
    messageId?: number,
  ): Promise<void> {
    try {
      const link = await this.bot.telegram.getFileLink(fileId);
      const buffer = await this.downloadBuffer(link.href);
      const base64 = buffer.toString("base64");

      if (this.incomingMediaHandler) {
        await this.incomingMediaHandler(base64, mimetype, caption, fromName, fileName, isSticker, replyTo, messageId);
      }
    } catch (err) {
      const msg = err instanceof Error ? sanitizeToken(err.message, this.config.botToken) : String(err);
      console.error(`[TG MEDIA] Error downloading incoming media (${mimetype}): ${msg}`);
    }
  }

  stop(): void {
    try {
      this.bot.stop();
    } catch {
      // Ignore if bot was not running yet
    }
  }

  private buildReplyParameters(replyToMessageId?: number): { message_id: number; allow_sending_without_reply: true } | undefined {
    if (!replyToMessageId || replyToMessageId <= 0) return undefined;
    return {
      message_id: replyToMessageId,
      allow_sending_without_reply: true,
    };
  }

  async sendMessage(text: string, chatId?: number, replyToMessageId?: number): Promise<number | null> {
    const targetChat = chatId ?? this.config.groupId;
    const replyParams = this.buildReplyParameters(replyToMessageId);
    try {
      const res = await this.bot.telegram.sendMessage(
        targetChat,
        text,
        {
          parse_mode: "HTML",
          ...(replyParams ? { reply_parameters: replyParams } : {}),
        },
      );
      console.log(`[TG SEND] to=${targetChat} msgId=${res.message_id}${replyParams ? ` replyTo=${replyParams.message_id}` : ""} text="${text.replace(/\n/g, ' ').slice(0, 50)}..."`);
      return res.message_id;
    } catch (err) {
      console.error(`[TG SEND] Error sending message to ${targetChat}:`, err);
      return null;
    }
  }

  /**
   * Sends a multipart/form-data request directly over node:https with an explicit
   * Content-Length buffer, bypassing Telegraf's SandwichStream/MultipartStream
   * (whose single-read 'readable' handler stalls on Node >=24).
   */
  private sendMultipartOnce(
    method: string,
    fields: Record<string, string | number | undefined>,
    file: { field: string; buffer: Buffer; filename: string; contentType: string },
  ): Promise<number> {
    const boundary = `----AgyFormBoundary${crypto.randomBytes(16).toString("hex")}`;
    const safeFilename = file.filename.replace(/["\r\n]/g, "_");
    const parts: Buffer[] = [];

    for (const [key, value] of Object.entries(fields)) {
      if (value === undefined || value === null) continue;
      parts.push(
        Buffer.from(
          `--${boundary}\r\nContent-Disposition: form-data; name="${key}"\r\n\r\n${String(value)}\r\n`,
          "utf8",
        ),
      );
    }

    parts.push(
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="${file.field}"; filename="${safeFilename}"\r\nContent-Type: ${file.contentType}\r\n\r\n`,
        "utf8",
      ),
    );
    parts.push(file.buffer);
    parts.push(Buffer.from(`\r\n--${boundary}--\r\n`, "utf8"));

    const body = Buffer.concat(parts);

    return new Promise((resolve, reject) => {
      const req = https.request(
        {
          hostname: "api.telegram.org",
          port: 443,
          path: `/bot${this.config.botToken}/${method}`,
          method: "POST",
          agent: this.mediaAgent,
          timeout: 120_000,
          headers: {
            "Content-Type": `multipart/form-data; boundary=${boundary}`,
            "Content-Length": body.length,
          },
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (chunk) => chunks.push(chunk));
          res.on("end", () => {
            const raw = Buffer.concat(chunks).toString("utf8");
            let parsed: { ok?: boolean; result?: { message_id?: number }; description?: string; error_code?: number };
            try {
              parsed = JSON.parse(raw);
            } catch {
              return reject(new Error(`Telegram ${method} HTTP ${res.statusCode}: ${raw.slice(0, 200)}`));
            }
            if (!parsed.ok || typeof parsed.result?.message_id !== "number") {
              return reject(
                new Error(
                  `Telegram ${method} failed (${parsed.error_code ?? res.statusCode}): ${parsed.description ?? raw.slice(0, 200)}`,
                ),
              );
            }
            resolve(parsed.result.message_id);
          });
          res.on("error", reject);
        },
      );

      req.on("timeout", () => {
        req.destroy(new Error(`Telegram ${method} request timed out`));
      });
      req.on("error", reject);
      req.end(body);
    });
  }

  private async sendMediaRequest(
    method: string,
    fields: Record<string, string | number | undefined>,
    file: { field: string; buffer: Buffer; filename: string; contentType: string },
    maxAttempts = 2,
  ): Promise<number> {
    let lastErr: unknown;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        return await this.sendMultipartOnce(method, fields, file);
      } catch (err) {
        lastErr = err;
        if (attempt < maxAttempts && isTransientNetworkError(err)) {
          await new Promise((r) => setTimeout(r, 500 * attempt));
          continue;
        }
        const rawMsg = err instanceof Error ? err.message : String(err);
        const safeMsg = sanitizeToken(rawMsg, this.config.botToken);
        console.error(`[TG SEND] Error in ${method}: ${safeMsg}`);
        throw new Error(`Telegram ${method} failed: ${safeMsg}`);
      }
    }
    throw lastErr;
  }

  async sendPhoto(
    chatId: number,
    base64: string,
    caption?: string,
    replyToMessageId?: number,
  ): Promise<number | null> {
    const replyParams = this.buildReplyParameters(replyToMessageId);
    return this.sendMediaRequest(
      "sendPhoto",
      {
        chat_id: chatId,
        caption,
        parse_mode: caption ? "HTML" : undefined,
        reply_parameters: replyParams ? JSON.stringify(replyParams) : undefined,
      },
      {
        field: "photo",
        buffer: Buffer.from(base64, "base64"),
        filename: "photo.jpg",
        contentType: "image/jpeg",
      },
    );
  }

  async sendAudio(
    chatId: number,
    base64: string,
    caption?: string,
    replyToMessageId?: number,
  ): Promise<number | null> {
    const replyParams = this.buildReplyParameters(replyToMessageId);
    return this.sendMediaRequest(
      "sendAudio",
      {
        chat_id: chatId,
        caption,
        parse_mode: caption ? "HTML" : undefined,
        reply_parameters: replyParams ? JSON.stringify(replyParams) : undefined,
      },
      {
        field: "audio",
        buffer: Buffer.from(base64, "base64"),
        filename: "audio.ogg",
        contentType: "audio/ogg",
      },
    );
  }

  async sendVoice(
    chatId: number,
    base64: string,
    duration?: number,
    replyToMessageId?: number,
  ): Promise<number | null> {
    const replyParams = this.buildReplyParameters(replyToMessageId);
    return this.sendMediaRequest(
      "sendVoice",
      {
        chat_id: chatId,
        duration: duration && duration > 0 ? duration : undefined,
        reply_parameters: replyParams ? JSON.stringify(replyParams) : undefined,
      },
      {
        field: "voice",
        buffer: Buffer.from(base64, "base64"),
        filename: "voice.ogg",
        contentType: "audio/ogg",
      },
    );
  }

  async sendVideo(
    chatId: number,
    base64: string,
    caption?: string,
    replyToMessageId?: number,
  ): Promise<number | null> {
    const replyParams = this.buildReplyParameters(replyToMessageId);
    return this.sendMediaRequest(
      "sendVideo",
      {
        chat_id: chatId,
        caption,
        parse_mode: caption ? "HTML" : undefined,
        reply_parameters: replyParams ? JSON.stringify(replyParams) : undefined,
      },
      {
        field: "video",
        buffer: Buffer.from(base64, "base64"),
        filename: "video.mp4",
        contentType: "video/mp4",
      },
    );
  }

  async sendAnimation(
    chatId: number,
    base64: string,
    caption?: string,
    replyToMessageId?: number,
  ): Promise<number | null> {
    const replyParams = this.buildReplyParameters(replyToMessageId);
    return this.sendMediaRequest(
      "sendAnimation",
      {
        chat_id: chatId,
        caption,
        parse_mode: caption ? "HTML" : undefined,
        reply_parameters: replyParams ? JSON.stringify(replyParams) : undefined,
      },
      {
        field: "animation",
        buffer: Buffer.from(base64, "base64"),
        filename: "animation.mp4",
        contentType: MIME_MP4,
      },
    );
  }

  async sendSticker(chatId: number, base64: string, replyToMessageId?: number): Promise<number | null> {
    const replyParams = this.buildReplyParameters(replyToMessageId);
    const inputBuffer = Buffer.from(base64, "base64");

    if (isAnimatedWebp(inputBuffer)) {
      try {
        const webmBuffer = await convertAnimatedWebpToWebm(inputBuffer);
        return await this.sendMediaRequest(
          "sendSticker",
          {
            chat_id: chatId,
            reply_parameters: replyParams ? JSON.stringify(replyParams) : undefined,
          },
          {
            field: "sticker",
            buffer: webmBuffer,
            filename: "sticker.webm",
            contentType: MIME_WEBM,
          },
        );
      } catch (webmErr) {
        const msg = webmErr instanceof Error ? webmErr.message : String(webmErr);
        console.warn(`[TG STICKER] Animated WebP -> WebM sticker failed, falling back to GIF: ${msg}`);
        try {
          const mp4Buffer = await convertAnimatedWebpToMp4(inputBuffer);
          return await this.sendMediaRequest(
            "sendAnimation",
            {
              chat_id: chatId,
              reply_parameters: replyParams ? JSON.stringify(replyParams) : undefined,
            },
            {
              field: "animation",
              buffer: mp4Buffer,
              filename: "sticker.mp4",
              contentType: MIME_MP4,
            },
          );
        } catch (mp4Err) {
          const mp4Msg = mp4Err instanceof Error ? mp4Err.message : String(mp4Err);
          console.warn(`[TG STICKER] Animated WebP -> MP4 fallback failed, sending static WebP: ${mp4Msg}`);
        }
      }
    }

    return this.sendMediaRequest(
      "sendSticker",
      {
        chat_id: chatId,
        reply_parameters: replyParams ? JSON.stringify(replyParams) : undefined,
      },
      {
        field: "sticker",
        buffer: inputBuffer,
        filename: "sticker.webp",
        contentType: MIME_WEBP,
      },
    );
  }

  async sendDocument(
    chatId: number,
    base64: string,
    caption?: string,
    fileName?: string,
    replyToMessageId?: number,
  ): Promise<number | null> {
    const replyParams = this.buildReplyParameters(replyToMessageId);
    return this.sendMediaRequest(
      "sendDocument",
      {
        chat_id: chatId,
        caption,
        parse_mode: caption ? "HTML" : undefined,
        reply_parameters: replyParams ? JSON.stringify(replyParams) : undefined,
      },
      {
        field: "document",
        buffer: Buffer.from(base64, "base64"),
        filename: fileName || "document",
        contentType: "application/octet-stream",
      },
    );
  }

  async sendLocation(
    chatId: number,
    latitude: number,
    longitude: number,
    replyToMessageId?: number,
  ): Promise<number | null> {
    const replyParams = this.buildReplyParameters(replyToMessageId);
    try {
      const res = await this.bot.telegram.sendLocation(
        chatId,
        latitude,
        longitude,
        replyParams ? { reply_parameters: replyParams } : undefined,
      );
      console.log(`[TG LOCATION] to=${chatId} msgId=${res.message_id} lat=${latitude} lng=${longitude}`);
      return res.message_id;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`[TG LOCATION] Error sending location to ${chatId}: ${sanitizeToken(msg, this.config.botToken)}`);
      return null;
    }
  }

  async sendVenue(
    chatId: number,
    latitude: number,
    longitude: number,
    title: string,
    address: string,
    replyToMessageId?: number,
  ): Promise<number | null> {
    const replyParams = this.buildReplyParameters(replyToMessageId);
    try {
      const res = await this.bot.telegram.sendVenue(
        chatId,
        latitude,
        longitude,
        title,
        address,
        replyParams ? { reply_parameters: replyParams } : undefined,
      );
      console.log(`[TG VENUE] to=${chatId} msgId=${res.message_id} lat=${latitude} lng=${longitude} title="${title.slice(0, 40)}"`);
      return res.message_id;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`[TG VENUE] Error sending venue to ${chatId}: ${sanitizeToken(msg, this.config.botToken)}`);
      return null;
    }
  }

  async sendContact(
    chatId: number,
    phoneNumber: string,
    firstName: string,
    lastName?: string,
    vcard?: string,
    replyToMessageId?: number,
  ): Promise<number | null> {
    const replyParams = this.buildReplyParameters(replyToMessageId);
    try {
      const res = await this.bot.telegram.sendContact(
        chatId,
        phoneNumber,
        firstName,
        {
          ...(lastName ? { last_name: lastName } : {}),
          ...(vcard ? { vcard } : {}),
          ...(replyParams ? { reply_parameters: replyParams } : {}),
        },
      );
      console.log(`[TG CONTACT] to=${chatId} msgId=${res.message_id} name="${firstName}" phone="${phoneNumber}"`);
      return res.message_id;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`[TG CONTACT] Error sending contact to ${chatId}: ${sanitizeToken(msg, this.config.botToken)}`);
      return null;
    }
  }

  async setMessageReaction(
    chatId: number,
    messageId: number,
    emoji: string,
  ): Promise<boolean> {
    try {
      if (!emoji) {
        await this.bot.telegram.setMessageReaction(chatId, messageId, []);
        return true;
      }
      const tgEmoji = mapToTelegramEmoji(emoji);
      if (!tgEmoji) {
        console.warn(`[TG REACTION] Emoji "${emoji}" not supported by Telegram Bot API, skipping`);
        return false;
      }
      const reaction = [{ type: "emoji" as const, emoji: tgEmoji }];
      await this.bot.telegram.setMessageReaction(chatId, messageId, reaction as any);
      return true;
    } catch (err) {
      console.error(`[TG REACTION] Error setting reaction "${emoji}" on msg ${messageId}:`, err);
      return false;
    }
  }

  async editMessageText(
    chatId: number,
    messageId: number,
    text: string,
  ): Promise<boolean> {
    try {
      await this.bot.telegram.editMessageText(
        chatId,
        messageId,
        undefined,
        text,
        { parse_mode: "HTML" },
      );
      console.log(`[TG EDIT] to=${chatId} msgId=${messageId} type=text`);
      return true;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/message is not modified/i.test(msg)) {
        return true;
      }
      console.error(`[TG EDIT] Error editing text msg ${messageId} in ${chatId}: ${sanitizeToken(msg, this.config.botToken)}`);
      return false;
    }
  }

  async editMessageCaption(
    chatId: number,
    messageId: number,
    caption: string,
  ): Promise<boolean> {
    try {
      await this.bot.telegram.editMessageCaption(
        chatId,
        messageId,
        undefined,
        caption,
        { parse_mode: "HTML" },
      );
      console.log(`[TG EDIT] to=${chatId} msgId=${messageId} type=caption`);
      return true;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/message is not modified/i.test(msg)) {
        return true;
      }
      console.error(`[TG EDIT] Error editing caption msg ${messageId} in ${chatId}: ${sanitizeToken(msg, this.config.botToken)}`);
      return false;
    }
  }

  async deleteMessage(
    chatId: number,
    messageId: number,
  ): Promise<boolean> {
    try {
      await this.bot.telegram.deleteMessage(chatId, messageId);
      console.log(`[TG DELETE] to=${chatId} msgId=${messageId}`);
      return true;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error(`[TG DELETE] Error deleting msg ${messageId} in ${chatId}: ${sanitizeToken(msg, this.config.botToken)}`);
      return false;
    }
  }
}
