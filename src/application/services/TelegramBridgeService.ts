import { IWhatsAppService } from "@task-bot/whatsapp-core";
import { ITelegramService, type TelegramUserInfo } from "@task-bot/telegram-core";
import { getUserName } from "../../infrastructure/config/userMapping.js";
import { env } from "../../infrastructure/config/env.js";
import { htmlToWppMarkdown, wppMarkdownToHtml } from "./MarkdownConverter.js";
import type { ConversationStateMachine } from "../../interface/whatsapp/ConversationStateMachine.js";
import { BridgeMessageTracker } from "./BridgeMessageTracker.js";
import { TelegramUserDirectory } from "./TelegramUserDirectory.js";

export class TelegramBridgeService {
  /** sender → last activity timestamp */
  private activeSessions: Map<string, number> = new Map();
  private readonly sessionTtlMs: number;
  private tracker: BridgeMessageTracker;
  private userDirectory: TelegramUserDirectory;

  constructor(
    private whatsappService: IWhatsAppService,
    private telegramService: ITelegramService,
    private groupId: number,
    private stateMachine?: ConversationStateMachine,
    tracker?: BridgeMessageTracker,
    userDirectory?: TelegramUserDirectory,
  ) {
    this.sessionTtlMs = env.TTL_CACHE_SESSIONS; // 15 min default
    this.tracker = tracker ?? new BridgeMessageTracker();
    this.userDirectory = userDirectory ?? new TelegramUserDirectory();
  }

  recordTelegramUser(user: TelegramUserInfo): void {
    this.userDirectory.upsertFromTelegram(user);
  }

  async handleLocalBridgeCommand(sender: string, rawText: string): Promise<boolean> {
    const trimmed = rawText.trim();
    const lower = trimmed.toLowerCase();

    if (
      lower === "@usuarios" ||
      lower === "!usuarios" ||
      lower === "@menciones" ||
      lower === "!menciones" ||
      lower === "@?" ||
      lower === "?usuarios"
    ) {
      await this.telegramService.syncGroupUsers?.();
      await this.whatsappService.sendMessage(
        sender,
        this.userDirectory.formatDirectoryForWhatsApp(),
      );
      return true;
    }

    if (lower === "!alias" || lower === "@alias") {
      await this.whatsappService.sendMessage(
        sender,
        [
          "ℹ️ *Uso de alias:*",
          "`!alias <nombre_corto> @username_telegram`",
          "Ejemplo: `!alias kadir @kadir.dev`",
          "",
          "Para eliminar uno: `!delalias <nombre_corto>`",
        ].join("\n"),
      );
      return true;
    }

    const aliasMatch = trimmed.match(/^(?:!|@)alias\s+(\S+)\s+(.+)$/i);
    if (aliasMatch) {
      const [, rawAlias, rawTarget] = aliasMatch;
      const result = this.userDirectory.setAlias(rawAlias, rawTarget);
      if (!result.ok) {
        await this.whatsappService.sendMessage(sender, `⚠️ ${result.reason}`);
        return true;
      }

      const displayName = this.userDirectory.getDisplayName(result.user);
      const targetInfo = result.user.username
        ? `@${result.user.username}`
        : `${displayName} (mención por ID)`;
      await this.whatsappService.sendMessage(
        sender,
        `✅ Alias \`@${result.alias}\` guardado para *${displayName}* → _${targetInfo}_`,
      );
      return true;
    }

    const delAliasMatch = trimmed.match(/^(?:!|@)(?:delalias|unalias)\s+(\S+)$/i);
    if (delAliasMatch) {
      const removed = this.userDirectory.removeAlias(delAliasMatch[1]);
      await this.whatsappService.sendMessage(
        sender,
        removed
          ? `🗑️ Alias \`@${delAliasMatch[1].replace(/^@+/, "")}\` eliminado.`
          : `⚠️ No existe el alias \`@${delAliasMatch[1].replace(/^@+/, "")}\`.`,
      );
      return true;
    }

    return false;
  }

  private escapeHtml(text: string): string {
    return text
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  isActive(sender: string): boolean {
    this.cleanupZombies();
    if (this.activeSessions.has(sender)) return true;
    if (this.stateMachine) {
      const state = this.stateMachine.getState(sender);
      if (state.context === "bridge::active") {
        this.activeSessions.set(sender, Date.now());
        return true;
      }
    }
    return false;
  }

  enterBridge(sender: string): void {
    this.activeSessions.set(sender, Date.now());
  }

  exitBridge(sender: string): void {
    this.activeSessions.delete(sender);
  }

  /** Touch session timestamp to prevent zombie cleanup */
  touchSession(sender: string): void {
    this.activeSessions.set(sender, Date.now());
  }

  /** Synchronize active bridge sessions from state machine (e.g. after startup/DB restore) */
  syncFromStateMachine(): void {
    if (!this.stateMachine) return;
    const activeUsers = this.stateMachine.getActiveUsersByContext("bridge::active");
    for (const user of activeUsers) {
      this.activeSessions.set(user, Date.now());
    }
    if (activeUsers.length > 0) {
      console.log(
        `[BRIDGE] Synced ${activeUsers.length} active session(s) from state machine: ${activeUsers.join(", ")}`,
      );
    }
  }

  /**
   * Reenvía un mensaje WPP→TG a todos los demás usuarios que tengan el
   * bridge activo, para que cada participante vea en WhatsApp los mensajes
   * que los otros envían al grupo de Telegram.
   */
  private async broadcastEcho(
    sender: string,
    text: string,
    replyTo?: { text: string; from?: string },
  ): Promise<string[]> {
    const sessions = this.getVerifiedActiveSessions().filter((s) => s !== sender);
    if (sessions.length === 0) return [];

    const userName = getUserName(sender);
    const convertedText = htmlToWppMarkdown(
      wppMarkdownToHtml(this.escapeHtml(text)),
    );

    let msg: string;
    if (replyTo) {
      let quoted = this.cleanReplyText(replyTo.text);
      let replyAuthor = getUserName(replyTo.from ?? "");
      const truncated = quoted.length > 45 ? quoted.slice(0, 43) + "…" : quoted;
      const cleanQuoted = htmlToWppMarkdown(
        wppMarkdownToHtml(this.escapeHtml(truncated)),
      );
      const replyName = replyAuthor;
      msg =
        replyAuthor === replyTo.from
          ? `> ${cleanQuoted}\n*${userName}:* ${convertedText}`
          : `> *${replyName}:* ${cleanQuoted}\n*${userName}:* ${convertedText}`;
    } else {
      msg = `*${userName}:* ${convertedText}`;
    }

    console.log(`[BRIDGE ECHO] broadcasting to ${sessions.join(", ")}`);
    const results = await Promise.all(
      sessions.map((s) => this.whatsappService.sendMessage(s, msg)),
    );
    return results.filter((id): id is string => Boolean(id));
  }

  /** Remove sessions that have been inactive for longer than TTL */
  private cleanupZombies(): void {
    const now = Date.now();
    for (const [sender, lastActive] of this.activeSessions.entries()) {
      if (now - lastActive > this.sessionTtlMs) {
        this.activeSessions.delete(sender);
        if (this.stateMachine) {
          const state = this.stateMachine.getState(sender);
          if (state.context === "bridge::active") {
            this.stateMachine.setState(sender, { context: "main", data: {} });
          }
        }
        this.whatsappService.sendMessage(
          sender,
          "🔌 Tu sesión de bridge ha finalizado por inactividad. Envía 1 para reactivar.",
        ).catch(() => {});
      }
    }
  }

  /**
   * Return only sessions that are verified active:
   * present in activeSessions AND have bridge::active state in the state machine.
   * Also self-heals by pulling any bridge::active sessions from the state machine.
   */
  getVerifiedActiveSessions(): string[] {
    this.cleanupZombies();

    // Self-heal: pull any active bridge users from stateMachine into activeSessions
    if (this.stateMachine) {
      const activeUsers = this.stateMachine.getActiveUsersByContext("bridge::active");
      for (const user of activeUsers) {
        if (!this.activeSessions.has(user)) {
          this.activeSessions.set(user, Date.now());
        }
      }
    }

    const verified: string[] = [];
    for (const sender of this.activeSessions.keys()) {
      if (this.stateMachine) {
        const state = this.stateMachine.getState(sender);
        if (state.context === "bridge::active") {
          verified.push(sender);
        } else {
          // State desynced — remove from activeSessions
          this.activeSessions.delete(sender);
        }
      } else {
        // No state machine available — trust activeSessions
        verified.push(sender);
      }
    }
    return verified;
  }

  /**
   * Clean quoted text that contains nested bridge-formatted chains
   * (legacy format with 👤 and separators).
   */
  private cleanQuotedText(text: string): string {
    const solidSep = "\n━━━━━━━━━━━━━━━━━━━━━\n";
    const dottedSep = "\n┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄┄\n";

    const parts = text.split(solidSep);
    if (parts.length > 1) {
      const lastContent = parts[parts.length - 1].trim();
      const beforeLast = parts.slice(0, -1).join(solidSep);
      const senderMatch = beforeLast.match(/👤 ([^\n┄━━]+)/);
      if (senderMatch) {
        const sender = senderMatch[1].trim();
        return `👤 ${sender}: ${lastContent}`;
      }
      return lastContent;
    }

    const dottedIdx = text.indexOf(dottedSep);
    if (dottedIdx !== -1) {
      const afterDotted = text.slice(dottedIdx + dottedSep.length).trim();
      if (afterDotted.includes(solidSep) || afterDotted.includes(dottedSep)) {
        return this.cleanQuotedText(afterDotted);
      }
      return afterDotted;
    }

    return text;
  }

  /**
   * Extrae el mensaje real de un texto citado que pueda contener
   * una respuesta anidada. Maneja el formato legacy (separadores con 👤)
   * y el actual (dos líneas "Nombre: texto\nNombre: texto").
   */
  private cleanReplyText(text: string): string {
    const cleaned = this.cleanQuotedText(text);

    const newlineIdx = cleaned.indexOf("\n");
    if (newlineIdx !== -1) {
      const firstLine = cleaned.slice(0, newlineIdx).trim();
      const rest = cleaned.slice(newlineIdx + 1).trim();
      const stripped = firstLine.replace(/^>\s*/, "");
      // Match "*Name1:* msg1" and "*Name2:* msg2" (optional * between : and space)
      if (/^[^:]+:\*? /.test(stripped) && /^[^:]+:\*? /.test(rest)) {
        return rest;
      }
    }

    return cleaned;
  }

  async sendToTelegram(
    sender: string,
    text: string,
    replyTo?: { text: string; from?: string },
    wppMessageId?: string,
  ): Promise<number | null> {
    this.touchSession(sender);
    const userName = this.escapeHtml(getUserName(sender));
    const isCommand = text.trim().startsWith("/");
    const convertedText = this.userDirectory.resolveHtmlMentions(
      wppMarkdownToHtml(this.escapeHtml(text)),
    );
    let commandText = convertedText;
    if (isCommand) {
      // If the command doesn't have an explicit @bot mention, address it to @TeamCodersBot
      // to satisfy Telegram's Bot-to-Bot Communication explicit mention requirement
      const firstWord = convertedText.split(/\s+/)[0];
      if (!firstWord.includes("@")) {
        commandText = convertedText.replace(/^(\/[^\s]+)/, "$1@TeamCodersBot");
      }
    }
    let msg: string;
    if (replyTo) {
      let quoted = this.cleanReplyText(replyTo.text);
      let replyAuthor = getUserName(replyTo.from ?? "");

      const truncated = quoted.length > 45 ? quoted.slice(0, 43) + "…" : quoted;
      const cleanQuoted = wppMarkdownToHtml(this.escapeHtml(truncated));
      const replyName = this.escapeHtml(replyAuthor);

      if (isCommand) {
        const quoteHeader =
          replyAuthor === replyTo.from
            ? `<blockquote>${cleanQuoted}</blockquote>`
            : `<blockquote><b>${replyName}:</b> ${cleanQuoted}</blockquote>`;
        msg = `${commandText}\n\n${quoteHeader}\n👤 <i>${userName}</i>`;
      } else {
        msg =
          replyAuthor === replyTo.from
            ? `<blockquote>${cleanQuoted}</blockquote>\n<b>${userName}:</b> ${convertedText}`
            : `<blockquote><b>${replyName}:</b> ${cleanQuoted}</blockquote>\n<b>${userName}:</b> ${convertedText}`;
      }
    } else {
      if (isCommand) {
        msg = `${commandText}\n\n👤 <i>${userName}</i>`;
      } else {
        msg = `<b>${userName}:</b> ${convertedText}`;
      }
    }
    const tgMsgId = await this.telegramService.sendMessage(msg, this.groupId);
    console.log(`[BRIDGE→TG] sender=${sender} (${userName}) tgMsgId=${tgMsgId} isCommand=${isCommand}`);

    if (isCommand) {
      void this.dispatchLocalBotUpdate(sender, text, tgMsgId, replyTo);
    }

    // ── Echo to the other active bridge users ─────────────────
    const echoIds = await this.broadcastEcho(sender, text, replyTo);

    if (tgMsgId) {
      const allWppIds = [...(wppMessageId ? [wppMessageId] : []), ...echoIds];
      this.tracker.track(tgMsgId, allWppIds);
    }

    return tgMsgId;
  }

  async sendToWhatsApp(
    text: string,
    fromName: string,
    replyTo?: { text: string; fromName: string; isFromBot?: boolean },
    tgMessageId?: number,
  ): Promise<void> {
    const sessions = this.getVerifiedActiveSessions();
    if (sessions.length === 0) return;

    const cleanedText = htmlToWppMarkdown(text);

    let msg: string;
    if (replyTo) {
      const quoted = this.cleanReplyText(htmlToWppMarkdown(replyTo.text));
      const truncated = quoted.length > 45 ? quoted.slice(0, 43) + "…" : quoted;
      msg = replyTo.isFromBot
        ? `> ${truncated}\n*${fromName}:* ${cleanedText}`
        : `> *${replyTo.fromName}:* ${truncated}\n*${fromName}:* ${cleanedText}`;
    } else {
      msg = `*${fromName}:* ${cleanedText}`;
    }

    const sentWppIds = await Promise.all(
      sessions.map((session) => {
        this.touchSession(session); // prevent zombie cleanup
        return this.whatsappService.sendMessage(session, msg);
      }),
    );

    if (tgMessageId) {
      const validIds = sentWppIds.filter((id): id is string => Boolean(id));
      this.tracker.track(tgMessageId, validIds);
    }
  }

  // ── Media: WhatsApp → Telegram ────────────────────────────
  async sendMediaToTelegram(
    sender: string,
    base64: string,
    mimetype: string,
    caption?: string,
    fileName?: string,
    isSticker?: boolean,
    replyContext?: { text: string; from?: string },
    durationSeconds?: number,
    wppMessageId?: string,
  ): Promise<number | null> {
    this.touchSession(sender);
    console.log(
      `[BRIDGE→TG] sender=${sender} mimetype="${mimetype}" base64Len=${base64.length} caption="${(caption ?? "").slice(0, 40)}" fileName="${fileName ?? ""}" isSticker=${isSticker} duration=${durationSeconds}`,
    );

    const userName = this.escapeHtml(getUserName(sender));
    const isCommand = caption ? caption.trim().startsWith("/") : false;
    const convertedCaption = caption
      ? this.userDirectory.resolveHtmlMentions(wppMarkdownToHtml(this.escapeHtml(caption)))
      : "";
    let commandCaption = convertedCaption;
    if (isCommand) {
      const firstWord = commandCaption.split(/\s+/)[0];
      if (!firstWord.includes("@")) {
        commandCaption = commandCaption.replace(/^(\/[^\s]+)/, "$1@TeamCodersBot");
      }
    }

    const userLine = caption
      ? isCommand
        ? `${commandCaption}\n\n👤 <i>${userName}</i>`
        : `<b>${userName}:</b> ${convertedCaption}`
      : `<b>${userName}:</b> Message`;

    let captionWithUser: string;
    if (replyContext) {
      const quoted = this.cleanReplyText(replyContext.text);
      const replyAuthor = getUserName(replyContext.from ?? "");
      const truncated = quoted.length > 45 ? quoted.slice(0, 43) + "…" : quoted;
      const cleanQuoted = wppMarkdownToHtml(this.escapeHtml(truncated));
      const replyName = this.escapeHtml(replyAuthor);
      captionWithUser =
        replyAuthor === replyContext.from
          ? `<blockquote>${cleanQuoted}</blockquote>\n${userLine}`
          : `<blockquote><b>${replyName}:</b> ${cleanQuoted}</blockquote>\n${userLine}`;
    } else {
      captionWithUser = userLine;
    }

    let tgMsgId: number | null = null;

    if (isSticker) {
      console.log(`[BRIDGE→TG] Sending as STICKER`);
      tgMsgId = await this.telegramService.sendSticker(this.groupId, base64);
    } else if (mimetype.startsWith("image/")) {
      console.log(`[BRIDGE→TG] Sending as PHOTO`);
      tgMsgId = await this.telegramService.sendPhoto(
        this.groupId,
        base64,
        captionWithUser,
      );
    } else if (mimetype.startsWith("video/")) {
      console.log(`[BRIDGE→TG] Sending as VIDEO`);
      tgMsgId = await this.telegramService.sendVideo(
        this.groupId,
        base64,
        captionWithUser,
      );
    } else if (mimetype.startsWith("audio/")) {
      if (mimetype.includes("ogg") && mimetype.includes("opus")) {
        console.log(`[BRIDGE→TG] Sending as VOICE (ogg/opus)`);
        tgMsgId = await this.telegramService.sendVoice(
          this.groupId,
          base64,
          durationSeconds,
        );
      } else {
        console.log(`[BRIDGE→TG] Sending as AUDIO (${mimetype})`);
        tgMsgId = await this.telegramService.sendAudio(
          this.groupId,
          base64,
          captionWithUser,
        );
      }
    } else {
      console.log(`[BRIDGE→TG] Sending as DOCUMENT`);
      tgMsgId = await this.telegramService.sendDocument(
        this.groupId,
        base64,
        captionWithUser,
        fileName,
      );
    }

    if (!tgMsgId) {
      throw new Error("Telegram did not return a message ID for media upload");
    }

    // ── Echo media to the other active bridge users ──────────
    const echoIds = await this.broadcastMediaEcho(
      sender,
      base64,
      mimetype,
      caption,
      fileName,
      isSticker,
    );

    if (isCommand && caption) {
      void this.dispatchLocalBotUpdate(sender, caption, tgMsgId, replyContext);
    }

    if (tgMsgId) {
      const allWppIds = [...(wppMessageId ? [wppMessageId] : []), ...echoIds];
      this.tracker.track(tgMsgId, allWppIds);
    }

    return tgMsgId;
  }

  /**
   * Reenvía el media WPP→TG a los demás usuarios con bridge activo.
   */
  private async broadcastMediaEcho(
    sender: string,
    base64: string,
    mimetype: string,
    caption?: string,
    fileName?: string,
    isSticker?: boolean,
  ): Promise<string[]> {
    const sessions = this.getVerifiedActiveSessions().filter((s) => s !== sender);
    if (sessions.length === 0) return [];

    const userName = this.escapeHtml(getUserName(sender));

    const icon = isSticker
      ? "🎨"
      : mimetype.startsWith("image/")
        ? "📷"
        : mimetype.startsWith("video/")
          ? "🎥"
          : mimetype.startsWith("audio/")
            ? "🎵"
            : "📄";

    const captionWpp = caption
      ? `*${userName}:* ${caption}`
      : `*${userName}:* ${icon}`;

    console.log(`[BRIDGE ECHO] media broadcasting to ${sessions.join(", ")}`);
    const results = await Promise.all(
      sessions.map((s) =>
        this.whatsappService.sendMedia(s, base64, mimetype, captionWpp, fileName, isSticker),
      ),
    );
    return results.filter((id): id is string => Boolean(id));
  }

  // ── Media: Telegram → WhatsApp ────────────────────────────
  async sendMediaToWhatsApp(
    base64: string,
    mimetype: string,
    caption: string | undefined,
    fromName: string,
    fileName?: string,
    isSticker?: boolean,
    replyTo?: { text: string; fromName: string; isFromBot?: boolean },
    tgMessageId?: number,
  ): Promise<void> {
    const sessions = this.getVerifiedActiveSessions();
    if (sessions.length === 0) return;

    // Pick icon based on mimetype
    const icon = isSticker
      ? "🎨"
      : mimetype.startsWith("image/")
        ? "📷"
        : mimetype.startsWith("video/")
          ? "🎥"
          : mimetype.startsWith("audio/")
            ? "🎵"
            : "📄";

    const cleanedCaption = caption ? htmlToWppMarkdown(caption) : undefined;

    let captionWithUser: string;
    if (replyTo) {
      const replyLine = replyTo.isFromBot
        ? htmlToWppMarkdown(replyTo.text) // si es del bot, pasarlo por el metodo cleanReplyText
        : `*${replyTo.fromName}*: ${htmlToWppMarkdown(replyTo.text)}`;
      const truncatedReply =
        replyLine.length > 45 ? replyLine.slice(0, 43) + "…" : replyLine;
      const currentLine = cleanedCaption
        ? `*${fromName}:* ${cleanedCaption}`
        : `*${fromName}:* ${icon}`;
      captionWithUser = `> ${truncatedReply}\n${currentLine}`;
    } else {
      captionWithUser = cleanedCaption
        ? `*${fromName}:* ${cleanedCaption}`
        : `*${fromName}:* ${icon}`;
    }

    const sentWppIds = await Promise.all(
      sessions.map((session) => {
        this.touchSession(session); // prevent zombie cleanup
        return this.whatsappService.sendMedia(
          session,
          base64,
          mimetype,
          captionWithUser,
          fileName,
          isSticker,
        );
      }),
    );

    if (tgMessageId) {
      const validIds = sentWppIds.filter((id): id is string => Boolean(id));
      this.tracker.track(tgMessageId, validIds);
    }
  }

  // ── Reaction Handlers: Telegram ⟷ WhatsApp ──────────────────

  async handleTelegramReaction(
    tgMessageId: number,
    emoji: string,
    fromName: string,
  ): Promise<void> {
    const wppMessageIds = this.tracker.getWppMessageIds(tgMessageId);
    if (!wppMessageIds.length) {
      console.log(`[REACTION TG→WPP] No matching WhatsApp message found for TG msg ${tgMessageId}`);
      return;
    }

    console.log(
      `[REACTION TG→WPP] Propagating emoji "${emoji}" from ${fromName} (TG ${tgMessageId}) to ${wppMessageIds.length} WhatsApp message(s)`,
    );

    await Promise.all(
      wppMessageIds.map((wppId) => this.whatsappService.sendReaction(wppId, emoji)),
    );
  }

  async handleWhatsAppReaction(
    wppMessageId: string,
    emoji: string,
    sender: string,
  ): Promise<void> {
    const tgMessageId = this.tracker.getTgMessageId(wppMessageId);
    if (!tgMessageId) {
      console.log(`[REACTION WPP→TG] No matching Telegram message found for WPP msg ${wppMessageId}`);
      return;
    }

    console.log(
      `[REACTION WPP→TG] Propagating emoji "${emoji}" from ${sender} (WPP ${wppMessageId}) to TG msg ${tgMessageId}`,
    );

    await this.telegramService.setMessageReaction(this.groupId, tgMessageId, emoji);
  }

  private hashString(value: string): number {
    let hash = 0;
    for (let i = 0; i < value.length; i++) {
      hash = (hash * 31 + value.charCodeAt(i)) | 0;
    }
    return Math.abs(hash) || 900000001;
  }

  /**
   * Dispatches a synthetic Telegraf-compatible Update directly to local bots over HTTP
   * so commands from WhatsApp execute without relying on Telegram's bot-to-bot filtering.
   */
  private async dispatchLocalBotUpdate(
    sender: string,
    text: string,
    tgMsgId: number | null,
    replyTo?: { text: string; from?: string },
  ): Promise<void> {
    const urls = env.LOCAL_BOT_IPC_URLS.split(",")
      .map((u) => u.trim())
      .filter(Boolean);
    if (urls.length === 0) return;

    const trimmed = text.trim();
    const firstWord = trimmed.split(/\s+/)[0] ?? "";
    const cleanText = trimmed.replace(/^(\/[^\s@]+)@[^\s]+/, "$1");
    const cmdLength = firstWord.split("@")[0].length;
    const nowSec = Math.floor(Date.now() / 1000);

    const update = {
      update_id: Date.now(),
      message: {
        message_id: tgMsgId ?? nowSec,
        date: nowSec,
        chat: { id: this.groupId, type: "supergroup" },
        from: {
          id: this.hashString(sender),
          is_bot: false,
          first_name: getUserName(sender),
          username: getUserName(sender),
        },
        text: cleanText,
        entities: cmdLength > 1 ? [{ type: "bot_command", offset: 0, length: cmdLength }] : [],
        ...(replyTo
          ? {
              reply_to_message: {
                message_id: 0,
                date: nowSec,
                chat: { id: this.groupId, type: "supergroup" },
                text: this.cleanReplyText(replyTo.text),
                from: {
                  id: 900000002,
                  is_bot: false,
                  first_name: getUserName(replyTo.from ?? "") || "Usuario",
                },
              },
            }
          : {}),
      },
    };

    await Promise.allSettled(
      urls.map(async (url) => {
        try {
          const res = await fetch(url, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(update),
            signal: AbortSignal.timeout(2500),
          });
          if (!res.ok) {
            console.warn(`[BRIDGE IPC] ${url} responded ${res.status}`);
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          console.warn(`[BRIDGE IPC] Failed to dispatch to ${url}: ${msg}`);
        }
      }),
    );
  }

  getActiveCount(): number {
    return this.activeSessions.size;
  }
}
