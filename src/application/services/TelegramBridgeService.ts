import {
  IWhatsAppService,
  type ReplyContext,
  type WhatsAppLocationPayload,
  type WhatsAppContactPayload,
  type ParsedVcardContact,
} from "@task-bot/whatsapp-core";
import {
  ITelegramService,
  type TelegramUserInfo,
  type TelegramLocationInfo,
  type TelegramContactInfo,
} from "@task-bot/telegram-core";
import { getUserName } from "../../infrastructure/config/userMapping.js";
import { env } from "../../infrastructure/config/env.js";
import { htmlToWppMarkdown, wppMarkdownToHtml } from "./MarkdownConverter.js";
import type { ConversationStateMachine } from "../../interface/whatsapp/ConversationStateMachine.js";
import { BridgeMessageTracker, type BridgeMediaAttachment } from "./BridgeMessageTracker.js";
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

  private parseSerializedWppId(
    wppId: string,
  ): { fromMe: boolean; chatId: string; stanzaId: string } | null {
    const match = wppId.match(/^(true|false)_([^_]+)_(.+)$/);
    if (!match) return null;
    return {
      fromMe: match[1] === "true",
      chatId: match[2],
      stanzaId: match[3],
    };
  }

  private resolveWppReplyIdForChat(
    tgMessageId: number,
    targetChatId: string,
  ): string | undefined {
    const wppIds = this.tracker.getWppMessageIds(tgMessageId);
    return wppIds.find((id) => this.parseSerializedWppId(id)?.chatId === targetChatId);
  }

  private getMediaIcon(mimetype?: string, isSticker?: boolean): string {
    if (isSticker) return "🎨";
    if (!mimetype) return "📎";
    if (mimetype.startsWith("image/")) return "📷";
    if (mimetype.startsWith("video/")) return "🎥";
    if (mimetype.startsWith("audio/")) return "🎵";
    return "📄";
  }

  private formatTelegramTextBody(
    userName: string,
    text: string,
    tgReplyPrefix?: string,
    allowCommandFormat = true,
  ): { formatted: string; isCommand: boolean } {
    const escapedUserName = this.escapeHtml(userName);
    const isCommand = allowCommandFormat && text.trim().startsWith("/");
    const convertedText = this.userDirectory.resolveHtmlMentions(
      wppMarkdownToHtml(this.escapeHtml(text)),
    );
    let commandText = convertedText;
    if (isCommand) {
      const firstWord = convertedText.split(/\s+/)[0];
      if (!firstWord.includes("@")) {
        commandText = convertedText.replace(/^(\/[^\s]+)/, "$1@TeamCodersBot");
      }
    }

    const bodyLine = isCommand
      ? `${commandText}\n\n👤 <i>${escapedUserName}</i>`
      : `<b>${escapedUserName}:</b> ${convertedText}`;

    const formatted = tgReplyPrefix ? `${tgReplyPrefix}\n${bodyLine}` : bodyLine;
    return { formatted, isCommand };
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
    replyToTgId?: number,
  ): Promise<{ ids: string[]; fallbackPrefixes: Record<string, string> }> {
    const sessions = this.getVerifiedActiveSessions().filter((s) => s !== sender);
    if (sessions.length === 0) return { ids: [], fallbackPrefixes: {} };

    const userName = getUserName(sender);
    const convertedText = htmlToWppMarkdown(
      wppMarkdownToHtml(this.escapeHtml(text)),
    );
    const plainMsg = `*${userName}:* ${convertedText}`;

    let fallbackPrefix: string | undefined;
    if (replyTo) {
      const quoted = this.cleanReplyText(replyTo.text);
      const replyAuthor = getUserName(replyTo.from ?? "");
      const truncated = quoted.length > 45 ? quoted.slice(0, 43) + "…" : quoted;
      const cleanQuoted = htmlToWppMarkdown(
        wppMarkdownToHtml(this.escapeHtml(truncated)),
      );
      fallbackPrefix =
        replyAuthor === replyTo.from
          ? `> ${cleanQuoted}`
          : `> *${replyAuthor}:* ${cleanQuoted}`;
    }

    const fallbackPrefixes: Record<string, string> = {};
    console.log(`[BRIDGE ECHO] broadcasting to ${sessions.join(", ")}`);
    const results = await Promise.all(
      sessions.map((s) => {
        const nativeReplyId = replyToTgId
          ? this.resolveWppReplyIdForChat(replyToTgId, s)
          : undefined;
        if (nativeReplyId) {
          return this.whatsappService.sendMessage(s, plainMsg, nativeReplyId);
        }
        if (fallbackPrefix) {
          fallbackPrefixes[s] = fallbackPrefix;
          return this.whatsappService.sendMessage(s, `${fallbackPrefix}\n${plainMsg}`);
        }
        return this.whatsappService.sendMessage(s, plainMsg);
      }),
    );
    return {
      ids: results.filter((id): id is string => Boolean(id)),
      fallbackPrefixes,
    };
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
    replyTo?: ReplyContext,
    wppMessageId?: string,
  ): Promise<number | null> {
    this.touchSession(sender);
    const rawUserName = getUserName(sender);
    const userName = this.escapeHtml(rawUserName);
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
    const replyToTgId = replyTo?.id ? this.tracker.getTgMessageId(replyTo.id) : undefined;
    const useNativeTgReply = replyToTgId !== undefined;

    let msg: string;
    let tgReplyPrefix: string | undefined;
    if (replyTo && !useNativeTgReply) {
      const quoted = this.cleanReplyText(replyTo.text);
      const replyAuthor = getUserName(replyTo.from ?? "");

      const truncated = quoted.length > 45 ? quoted.slice(0, 43) + "…" : quoted;
      const cleanQuoted = wppMarkdownToHtml(this.escapeHtml(truncated));
      const replyName = this.escapeHtml(replyAuthor);

      if (isCommand) {
        const quoteHeader =
          replyAuthor === replyTo.from
            ? `<blockquote>${cleanQuoted}</blockquote>`
            : `<blockquote><b>${replyName}:</b> ${cleanQuoted}</blockquote>`;
        tgReplyPrefix = quoteHeader;
        msg = `${commandText}\n\n${quoteHeader}\n👤 <i>${userName}</i>`;
      } else {
        tgReplyPrefix =
          replyAuthor === replyTo.from
            ? `<blockquote>${cleanQuoted}</blockquote>`
            : `<blockquote><b>${replyName}:</b> ${cleanQuoted}</blockquote>`;
        msg = `${tgReplyPrefix}\n<b>${userName}:</b> ${convertedText}`;
      }
    } else {
      if (isCommand) {
        msg = `${commandText}\n\n👤 <i>${userName}</i>`;
      } else {
        msg = `<b>${userName}:</b> ${convertedText}`;
      }
    }
    const tgMsgId = await this.telegramService.sendMessage(msg, this.groupId, replyToTgId);
    console.log(`[BRIDGE→TG] sender=${sender} (${userName}) tgMsgId=${tgMsgId} isCommand=${isCommand}${replyToTgId ? ` replyTo=${replyToTgId}` : ""}`);

    if (tgMsgId) {
      this.tracker.trackMeta(tgMsgId, {
        plainText: text,
        fromName: rawUserName,
        isFromBridgeBot: true,
        isMedia: false,
        isCommand,
        tgReplyPrefix,
      });
    }

    if (isCommand) {
      void this.dispatchLocalBotUpdate(sender, text, tgMsgId, replyTo);
    }

    // ── Echo to the other active bridge users ─────────────────
    const echoResult = await this.broadcastEcho(sender, text, replyTo, replyToTgId);

    if (tgMsgId) {
      if (Object.keys(echoResult.fallbackPrefixes).length > 0) {
        this.tracker.trackMeta(tgMsgId, { wppFallbackPrefixes: echoResult.fallbackPrefixes });
      }
      const allWppIds = [...(wppMessageId ? [wppMessageId] : []), ...echoResult.ids];
      this.tracker.track(tgMsgId, allWppIds);
    }

    return tgMsgId;
  }

  async sendToWhatsApp(
    text: string,
    fromName: string,
    replyTo?: { messageId?: number; text: string; fromName: string; isFromBot?: boolean },
    tgMessageId?: number,
    options?: { skipHtmlConversion?: boolean; targetWppId?: string },
  ): Promise<void> {
    const sessions = this.getVerifiedActiveSessions();
    if (sessions.length === 0) return;

    const targetSessions =
      options?.targetWppId && sessions.includes(options.targetWppId)
        ? [options.targetWppId]
        : sessions;

    const skipHtml = Boolean(options?.skipHtmlConversion);
    const cleanedText = skipHtml ? text : htmlToWppMarkdown(text);
    const plainMsg = `*${fromName}:* ${cleanedText}`;

    let fallbackPrefix: string | undefined;
    if (replyTo) {
      const rawReplyText = skipHtml ? replyTo.text : htmlToWppMarkdown(replyTo.text);
      const quoted = this.cleanReplyText(rawReplyText);
      const truncated = quoted.length > 45 ? quoted.slice(0, 43) + "…" : quoted;
      fallbackPrefix = replyTo.isFromBot
        ? `> ${truncated}`
        : `> *${replyTo.fromName}:* ${truncated}`;
    }

    const wppFallbackPrefixes: Record<string, string> = {};
    const sentWppIds = await Promise.all(
      targetSessions.map((session) => {
        this.touchSession(session); // prevent zombie cleanup
        const nativeReplyId = replyTo?.messageId
          ? this.resolveWppReplyIdForChat(replyTo.messageId, session)
          : undefined;
        if (nativeReplyId) {
          return this.whatsappService.sendMessage(session, plainMsg, nativeReplyId);
        }
        if (fallbackPrefix) {
          wppFallbackPrefixes[session] = fallbackPrefix;
          return this.whatsappService.sendMessage(session, `${fallbackPrefix}\n${plainMsg}`);
        }
        return this.whatsappService.sendMessage(session, plainMsg);
      }),
    );

    if (tgMessageId && !skipHtml) {
      this.tracker.trackMeta(tgMessageId, {
        plainText: cleanedText,
        fromName,
        isFromBridgeBot: false,
        isMedia: false,
        ...(Object.keys(wppFallbackPrefixes).length > 0 ? { wppFallbackPrefixes } : {}),
      });
    }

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
    replyContext?: ReplyContext,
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

    const replyToTgId = replyContext?.id ? this.tracker.getTgMessageId(replyContext.id) : undefined;
    const useNativeTgReply = replyToTgId !== undefined;

    let captionWithUser: string;
    let tgReplyPrefix: string | undefined;
    if (replyContext && !useNativeTgReply) {
      const quoted = this.cleanReplyText(replyContext.text);
      const replyAuthor = getUserName(replyContext.from ?? "");
      const truncated = quoted.length > 45 ? quoted.slice(0, 43) + "…" : quoted;
      const cleanQuoted = wppMarkdownToHtml(this.escapeHtml(truncated));
      const replyName = this.escapeHtml(replyAuthor);
      tgReplyPrefix =
        replyAuthor === replyContext.from
          ? `<blockquote>${cleanQuoted}</blockquote>`
          : `<blockquote><b>${replyName}:</b> ${cleanQuoted}</blockquote>`;
      captionWithUser = `${tgReplyPrefix}\n${userLine}`;
    } else {
      captionWithUser = userLine;
    }

    let tgMsgId: number | null = null;
    const isVoice = mimetype.startsWith("audio/") && mimetype.includes("ogg") && mimetype.includes("opus");

    if (isSticker) {
      console.log(`[BRIDGE→TG] Sending as STICKER`);
      tgMsgId = await this.telegramService.sendSticker(this.groupId, base64, replyToTgId);
    } else if (mimetype.startsWith("image/")) {
      console.log(`[BRIDGE→TG] Sending as PHOTO`);
      tgMsgId = await this.telegramService.sendPhoto(
        this.groupId,
        base64,
        captionWithUser,
        replyToTgId,
      );
    } else if (mimetype.startsWith("video/")) {
      console.log(`[BRIDGE→TG] Sending as VIDEO`);
      tgMsgId = await this.telegramService.sendVideo(
        this.groupId,
        base64,
        captionWithUser,
        replyToTgId,
      );
    } else if (mimetype.startsWith("audio/")) {
      if (mimetype.includes("ogg") && mimetype.includes("opus")) {
        console.log(`[BRIDGE→TG] Sending as VOICE (ogg/opus)`);
        tgMsgId = await this.telegramService.sendVoice(
          this.groupId,
          base64,
          durationSeconds,
          replyToTgId,
        );
      } else {
        console.log(`[BRIDGE→TG] Sending as AUDIO (${mimetype})`);
        tgMsgId = await this.telegramService.sendAudio(
          this.groupId,
          base64,
          captionWithUser,
          replyToTgId,
        );
      }
    } else {
      console.log(`[BRIDGE→TG] Sending as DOCUMENT`);
      tgMsgId = await this.telegramService.sendDocument(
        this.groupId,
        base64,
        captionWithUser,
        fileName,
        replyToTgId,
      );
    }

    if (!tgMsgId) {
      throw new Error("Telegram did not return a message ID for media upload");
    }

    const mediaAttachment: BridgeMediaAttachment = {
      base64,
      mimetype,
      fileName,
      isSticker,
      durationSeconds,
    };

    this.tracker.trackMeta(tgMsgId, {
      plainText: caption,
      fromName: getUserName(sender),
      isFromBridgeBot: true,
      isMedia: true,
      isSticker: Boolean(isSticker),
      isVoice,
      isCommand,
      mimetype,
      tgReplyPrefix,
      media: mediaAttachment,
    });

    // ── Echo media to the other active bridge users ──────────
    const echoIds = await this.broadcastMediaEcho(
      sender,
      base64,
      mimetype,
      caption,
      fileName,
      isSticker,
      replyToTgId,
    );

    if (isCommand && caption) {
      void this.dispatchLocalBotUpdate(sender, caption, tgMsgId, replyContext, mediaAttachment);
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
    replyToTgId?: number,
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
      sessions.map((s) => {
        const nativeReplyId = replyToTgId
          ? this.resolveWppReplyIdForChat(replyToTgId, s)
          : undefined;
        return this.whatsappService.sendMedia(s, base64, mimetype, captionWpp, fileName, isSticker, nativeReplyId);
      }),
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
    replyTo?: { messageId?: number; text: string; fromName: string; isFromBot?: boolean },
    tgMessageId?: number,
    options?: { skipHtmlConversion?: boolean; targetWppId?: string },
  ): Promise<void> {
    const sessions = this.getVerifiedActiveSessions();
    if (sessions.length === 0) return;

    const targetSessions =
      options?.targetWppId && sessions.includes(options.targetWppId)
        ? [options.targetWppId]
        : sessions;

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

    const skipHtml = Boolean(options?.skipHtmlConversion);
    const cleanedCaption = caption
      ? skipHtml
        ? caption
        : htmlToWppMarkdown(caption)
      : undefined;

    const plainCaption = cleanedCaption
      ? `*${fromName}:* ${cleanedCaption}`
      : `*${fromName}:* ${icon}`;

    let fallbackPrefix: string | undefined;
    if (replyTo) {
      const replyLine = replyTo.isFromBot
        ? skipHtml
          ? replyTo.text
          : htmlToWppMarkdown(replyTo.text)
        : `*${replyTo.fromName}*: ${skipHtml ? replyTo.text : htmlToWppMarkdown(replyTo.text)}`;
      const truncatedReply =
        replyLine.length > 45 ? replyLine.slice(0, 43) + "…" : replyLine;
      fallbackPrefix = `> ${truncatedReply}`;
    }

    const wppFallbackPrefixes: Record<string, string> = {};
    const sentWppIds = await Promise.all(
      targetSessions.map((session) => {
        this.touchSession(session); // prevent zombie cleanup
        const nativeReplyId = replyTo?.messageId
          ? this.resolveWppReplyIdForChat(replyTo.messageId, session)
          : undefined;
        if (nativeReplyId) {
          return this.whatsappService.sendMedia(
            session,
            base64,
            mimetype,
            plainCaption,
            fileName,
            isSticker,
            nativeReplyId,
          );
        }
        if (fallbackPrefix) {
          wppFallbackPrefixes[session] = fallbackPrefix;
          return this.whatsappService.sendMedia(
            session,
            base64,
            mimetype,
            `${fallbackPrefix}\n${plainCaption}`,
            fileName,
            isSticker,
          );
        }
        return this.whatsappService.sendMedia(
          session,
          base64,
          mimetype,
          plainCaption,
          fileName,
          isSticker,
        );
      }),
    );

    if (tgMessageId && !skipHtml) {
      this.tracker.trackMeta(tgMessageId, {
        plainText: cleanedCaption,
        fromName,
        isFromBridgeBot: false,
        isMedia: true,
        isSticker: Boolean(isSticker),
        mimetype,
        ...(Object.keys(wppFallbackPrefixes).length > 0 ? { wppFallbackPrefixes } : {}),
        media: { base64, mimetype, fileName, isSticker },
      });
    }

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

  // ── Edit / Delete Handlers: Telegram ⟷ WhatsApp ─────────────

  async handleWhatsAppEdit(
    wppMessageId: string,
    newBody: string,
    sender: string,
  ): Promise<void> {
    const tgMessageId = this.tracker.getTgMessageId(wppMessageId);
    if (!tgMessageId) {
      console.log(`[EDIT WPP→TG] No matching Telegram message found for WPP msg ${wppMessageId}`);
      return;
    }

    const meta = this.tracker.getMessageMeta(tgMessageId);
    if (meta?.revoked) {
      console.log(`[EDIT WPP→TG] Skipping edit for revoked TG msg ${tgMessageId}`);
      return;
    }

    const userName = meta?.fromName || getUserName(sender);
    const { formatted } = this.formatTelegramTextBody(
      userName,
      newBody,
      meta?.isCommand ? undefined : meta?.tgReplyPrefix,
      Boolean(meta?.isCommand),
    );
    const finalTgText =
      meta?.isCommand && meta.tgReplyPrefix
        ? `${formatted.replace(/\n\n👤 <i>/, `\n\n${meta.tgReplyPrefix}\n👤 <i>`)}`
        : formatted;

    if (meta?.isSticker || meta?.isVoice) {
      console.log(`[EDIT WPP→TG] Skipping edit for captionless media TG msg ${tgMessageId}`);
    } else if (meta?.isMedia) {
      console.log(`[EDIT WPP→TG] Editing TG caption msg ${tgMessageId} from ${userName}`);
      await this.telegramService.editMessageCaption(this.groupId, tgMessageId, finalTgText);
    } else {
      console.log(`[EDIT WPP→TG] Editing TG text msg ${tgMessageId} from ${userName}`);
      await this.telegramService.editMessageText(this.groupId, tgMessageId, finalTgText);
    }

    this.tracker.trackMeta(tgMessageId, { plainText: newBody });

    // Propagate edit to any bot-sent echo copies on other active WhatsApp chats
    const wppIds = this.tracker.getWppMessageIds(tgMessageId);
    const convertedWpp = htmlToWppMarkdown(wppMarkdownToHtml(this.escapeHtml(newBody)));

    await Promise.all(
      wppIds
        .map((id) => ({ id, parsed: this.parseSerializedWppId(id) }))
        .filter((entry): entry is { id: string; parsed: { fromMe: boolean; chatId: string; stanzaId: string } } =>
          Boolean(entry.parsed && entry.parsed.fromMe && entry.parsed.chatId !== sender),
        )
        .map((entry) => {
          const fallbackPrefix = meta?.wppFallbackPrefixes?.[entry.parsed.chatId] ?? meta?.wppReplyPrefix;
          const echoText = fallbackPrefix
            ? `${fallbackPrefix}\n*${userName}:* ${convertedWpp}`
            : `*${userName}:* ${convertedWpp}`;
          return this.whatsappService.editMessage(entry.parsed.chatId, entry.id, echoText);
        }),
    );
  }

  async handleWhatsAppRevoke(
    wppMessageId: string,
    sender: string,
  ): Promise<void> {
    const tgMessageId = this.tracker.getTgMessageId(wppMessageId);
    if (!tgMessageId) {
      console.log(`[REVOKE WPP→TG] No matching Telegram message found for WPP msg ${wppMessageId}`);
      return;
    }

    const meta = this.tracker.getMessageMeta(tgMessageId);
    if (meta?.revoked) {
      console.log(`[REVOKE WPP→TG] TG msg ${tgMessageId} already revoked`);
      return;
    }

    this.tracker.trackMeta(tgMessageId, { revoked: true });

    console.log(`[REVOKE WPP→TG] Deleting TG msg ${tgMessageId} (sender=${sender}, wppId=${wppMessageId})`);
    await this.telegramService.deleteMessage(this.groupId, tgMessageId);

    // Also delete bot-sent echo copies on other active WhatsApp chats
    const wppIds = this.tracker.getWppMessageIds(tgMessageId);
    await Promise.all(
      wppIds
        .map((id) => ({ id, parsed: this.parseSerializedWppId(id) }))
        .filter((entry): entry is { id: string; parsed: { fromMe: boolean; chatId: string; stanzaId: string } } =>
          Boolean(entry.parsed && entry.parsed.fromMe && entry.parsed.chatId !== sender),
        )
        .map((entry) => this.whatsappService.deleteMessage(entry.parsed.chatId, entry.id)),
    );
  }

  async handleTelegramEdit(
    tgMessageId: number,
    newHtmlText: string,
    fromName: string,
    isMediaCaption: boolean,
  ): Promise<void> {
    const wppMessageIds = this.tracker.getWppMessageIds(tgMessageId);
    const outgoingTargets = wppMessageIds
      .map((id) => ({ id, parsed: this.parseSerializedWppId(id) }))
      .filter((entry): entry is { id: string; parsed: { fromMe: boolean; chatId: string; stanzaId: string } } =>
        Boolean(entry.parsed && entry.parsed.fromMe),
      );

    if (outgoingTargets.length === 0) {
      console.log(`[EDIT TG→WPP] No outgoing WhatsApp message found for TG msg ${tgMessageId}`);
      return;
    }

    const meta = this.tracker.getMessageMeta(tgMessageId);
    if (meta?.revoked) {
      console.log(`[EDIT TG→WPP] Skipping edit for revoked TG msg ${tgMessageId}`);
      return;
    }

    const cleanedText = newHtmlText ? htmlToWppMarkdown(newHtmlText) : "";
    const icon = this.getMediaIcon(meta?.mimetype, meta?.isSticker);
    const displayName = meta?.fromName || fromName;
    const bodyLine = cleanedText
      ? `*${displayName}:* ${cleanedText}`
      : isMediaCaption || meta?.isMedia
        ? `*${displayName}:* ${icon}`
        : `*${displayName}:*`;

    console.log(
      `[EDIT TG→WPP] Propagating edit from ${displayName} (TG ${tgMessageId}) to ${outgoingTargets.length} WhatsApp message(s)`,
    );

    await Promise.all(
      outgoingTargets.map((entry) => {
        const fallbackPrefix = meta?.wppFallbackPrefixes?.[entry.parsed.chatId] ?? meta?.wppReplyPrefix;
        const updatedContent = fallbackPrefix ? `${fallbackPrefix}\n${bodyLine}` : bodyLine;
        return this.whatsappService.editMessage(entry.parsed.chatId, entry.id, updatedContent);
      }),
    );

    this.tracker.trackMeta(tgMessageId, { plainText: cleanedText });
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
    replyTo?: ReplyContext,
    attachedMedia?: BridgeMediaAttachment,
  ): Promise<void> {
    const urls = env.LOCAL_BOT_IPC_URLS.split(",")
      .map((u) => u.trim())
      .filter(Boolean);
    if (urls.length === 0) return;

    const trimmed = text.trim();
    const firstWord = trimmed.split(/\s+/)[0] ?? "";
    const cleanText = trimmed.replace(/^(\/[^\s@]+)@[^\s]+/, "$1");
    const cmdName = firstWord.split("@")[0].toLowerCase();
    const cmdLength = firstWord.split("@")[0].length;
    const nowSec = Math.floor(Date.now() / 1000);

    const wppName = getUserName(sender);
    const tgUser = this.userDirectory.findByMention(wppName);

    const wantsMediaPayload = cmdName === "/pdf" || cmdName === "/resume" || cmdName === "/alias";
    const repliedTgId = replyTo?.id ? this.tracker.getTgMessageId(replyTo.id) : undefined;
    const repliedMeta = repliedTgId ? this.tracker.getMessageMeta(repliedTgId) : undefined;

    const cleanFallbackReplyText = replyTo?.text
      ? this.cleanReplyText(replyTo.text).replace(/^\*[^*\n]{1,40}:\*\s+/, "")
      : "";
    const resolvedReplyText = repliedMeta?.plainText ?? cleanFallbackReplyText;
    const replyMedia = wantsMediaPayload ? repliedMeta?.media : undefined;
    const currentMedia = wantsMediaPayload ? attachedMedia : undefined;

    const update = {
      update_id: Date.now(),
      bridge_meta: {
        senderWppId: sender,
        realTgUserId: tgUser?.tgUserId,
        isFromBridgeBot: true,
        repliedTgId,
        repliedIsFromBridgeBot: repliedMeta?.isFromBridgeBot ?? false,
        ...(currentMedia ? { attachedMedia: currentMedia } : {}),
        ...(replyMedia ? { replyMedia } : {}),
      },
      message: {
        message_id: tgMsgId ?? nowSec,
        date: nowSec,
        chat: { id: this.groupId, type: "supergroup" },
        from: {
          id: this.hashString(sender),
          is_bot: false,
          first_name: tgUser?.firstName || wppName,
          username: tgUser?.username || wppName,
        },
        text: cleanText,
        ...(attachedMedia ? { caption: cleanText } : {}),
        entities: cmdLength > 1 ? [{ type: "bot_command", offset: 0, length: cmdLength }] : [],
        ...(replyTo
          ? {
              reply_to_message: {
                message_id: repliedTgId ?? 0,
                date: nowSec,
                chat: { id: this.groupId, type: "supergroup" },
                text: resolvedReplyText,
                from: {
                  id: 900000002,
                  is_bot: repliedMeta?.isFromBridgeBot ?? false,
                  first_name:
                    repliedMeta?.fromName ||
                    (replyTo.from ? getUserName(replyTo.from) : "") ||
                    "Usuario",
                },
              },
            }
          : {}),
      },
    };

    const timeoutMs = currentMedia || replyMedia ? 10_000 : 3_000;

    await Promise.allSettled(
      urls.map(async (url) => {
        try {
          const res = await fetch(url, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(update),
            signal: AbortSignal.timeout(timeoutMs),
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

  // ── Location: WhatsApp ⟷ Telegram ───────────────────────────

  async sendLocationToTelegram(
    sender: string,
    location: WhatsAppLocationPayload,
    replyContext?: ReplyContext,
    wppMessageId?: string,
  ): Promise<number | null> {
    this.touchSession(sender);
    const userName = getUserName(sender);
    const replyToTgId = replyContext?.id ? this.tracker.getTgMessageId(replyContext.id) : undefined;

    const venueTitle = location.title
      ? `${userName}: ${location.title}`
      : location.isLive
        ? `${userName}: Ubicación en tiempo real`
        : `${userName}: Ubicación`;
    const venueAddress = location.address || "Compartida desde WhatsApp";

    let tgMsgId = await this.telegramService.sendVenue(
      this.groupId,
      location.latitude,
      location.longitude,
      venueTitle,
      venueAddress,
      replyToTgId,
    );
    if (!tgMsgId) {
      tgMsgId = await this.telegramService.sendLocation(
        this.groupId,
        location.latitude,
        location.longitude,
        replyToTgId,
      );
    }

    if (tgMsgId) {
      this.tracker.trackMeta(tgMsgId, {
        plainText: `📍 ${venueTitle}`,
        fromName: userName,
        isFromBridgeBot: true,
        isMedia: true,
        isVoice: true, // prevents caption edit attempts on location pins
      });
    }

    // Echo location natively to other active WhatsApp sessions
    const sessions = this.getVerifiedActiveSessions().filter((s) => s !== sender);
    const echoIds = (
      await Promise.all(
        sessions.map((s) => {
          const nativeReplyId = replyToTgId ? this.resolveWppReplyIdForChat(replyToTgId, s) : undefined;
          return this.whatsappService.sendLocation(
            s,
            { ...location, title: venueTitle },
            nativeReplyId,
          );
        }),
      )
    ).filter((id): id is string => Boolean(id));

    if (tgMsgId) {
      const allWppIds = [...(wppMessageId ? [wppMessageId] : []), ...echoIds];
      this.tracker.track(tgMsgId, allWppIds);
    }

    return tgMsgId;
  }

  async sendLocationToWhatsApp(
    location: TelegramLocationInfo,
    fromName: string,
    replyTo?: { messageId?: number; text: string; fromName: string; isFromBot?: boolean },
    tgMessageId?: number,
  ): Promise<void> {
    const sessions = this.getVerifiedActiveSessions();
    if (sessions.length === 0) return;

    const title = location.title
      ? `${fromName}: ${location.title}`
      : location.isLive
        ? `${fromName}: Ubicación en tiempo real`
        : `${fromName}: Ubicación`;

    const wppLocation: WhatsAppLocationPayload = {
      latitude: location.latitude,
      longitude: location.longitude,
      title,
      address: location.address,
      isLive: location.isLive,
    };

    const sentWppIds = await Promise.all(
      sessions.map((session) => {
        this.touchSession(session);
        const nativeReplyId = replyTo?.messageId
          ? this.resolveWppReplyIdForChat(replyTo.messageId, session)
          : undefined;
        return this.whatsappService.sendLocation(session, wppLocation, nativeReplyId);
      }),
    );

    if (tgMessageId) {
      this.tracker.trackMeta(tgMessageId, {
        plainText: `📍 ${title}`,
        fromName,
        isFromBridgeBot: false,
        isMedia: true,
        isVoice: true,
      });
      const validIds = sentWppIds.filter((id): id is string => Boolean(id));
      this.tracker.track(tgMessageId, validIds);
    }
  }

  // ── Contacts / vCard: WhatsApp ⟷ Telegram ───────────────────

  async sendContactsToTelegram(
    sender: string,
    contacts: ParsedVcardContact[],
    replyContext?: ReplyContext,
    wppMessageId?: string,
  ): Promise<number | null> {
    if (contacts.length === 0) return null;
    this.touchSession(sender);
    const userName = getUserName(sender);
    const replyToTgId = replyContext?.id ? this.tracker.getTgMessageId(replyContext.id) : undefined;

    let firstTgMsgId: number | null = null;
    const wahaEchoContacts: WhatsAppContactPayload[] = [];

    for (let i = 0; i < contacts.length; i++) {
      const c = contacts[i];
      const useReply = i === 0 ? replyToTgId : undefined;
      let tgMsgId: number | null = null;

      if (c.phoneNumber) {
        tgMsgId = await this.telegramService.sendContact(
          this.groupId,
          c.phoneNumber,
          c.firstName,
          c.lastName,
          c.rawVcard,
          useReply,
        );
        wahaEchoContacts.push({
          fullName: c.fullName,
          phoneNumber: c.phoneNumber,
          organization: c.organization,
          email: c.email,
          vcard: c.rawVcard,
        });
      }

      if (!tgMsgId) {
        // Fallback for contacts without phone number or if sendContact rejects a malformed vCard
        const details = [
          `👤 <b>${this.escapeHtml(c.fullName)}</b> <i>(de ${this.escapeHtml(userName)})</i>`,
          ...(c.phoneNumbers.length > 0 ? [`📞 ${c.phoneNumbers.map((p) => this.escapeHtml(p)).join(", ")}`] : []),
          ...(c.organization ? [`🏢 ${this.escapeHtml(c.organization)}`] : []),
          ...(c.email ? [`📧 ${this.escapeHtml(c.email)}`] : []),
        ].join("\n");
        tgMsgId = await this.telegramService.sendMessage(details, this.groupId, useReply);
      }

      if (tgMsgId && firstTgMsgId === null) {
        firstTgMsgId = tgMsgId;
      }
      if (tgMsgId) {
        this.tracker.trackMeta(tgMsgId, {
          plainText: `👤 ${c.fullName}${c.phoneNumber ? ` (${c.phoneNumber})` : ""}`,
          fromName: userName,
          isFromBridgeBot: true,
          isMedia: true,
          isVoice: true,
        });
      }
    }

    // Echo vCard(s) natively to other active WhatsApp sessions
    const sessions = this.getVerifiedActiveSessions().filter((s) => s !== sender);
    const echoIds =
      wahaEchoContacts.length > 0
        ? (
            await Promise.all(
              sessions.map((s) => {
                const nativeReplyId = replyToTgId ? this.resolveWppReplyIdForChat(replyToTgId, s) : undefined;
                return this.whatsappService.sendContactVcard(s, wahaEchoContacts, nativeReplyId);
              }),
            )
          ).filter((id): id is string => Boolean(id))
        : [];

    if (firstTgMsgId) {
      const allWppIds = [...(wppMessageId ? [wppMessageId] : []), ...echoIds];
      this.tracker.track(firstTgMsgId, allWppIds);
    }

    return firstTgMsgId;
  }

  async sendContactToWhatsApp(
    contact: TelegramContactInfo,
    fromName: string,
    replyTo?: { messageId?: number; text: string; fromName: string; isFromBot?: boolean },
    tgMessageId?: number,
  ): Promise<void> {
    const sessions = this.getVerifiedActiveSessions();
    if (sessions.length === 0) return;

    const fullName = [contact.firstName, contact.lastName].filter(Boolean).join(" ").trim() || contact.phoneNumber;
    const payload: WhatsAppContactPayload[] = [
      {
        fullName,
        phoneNumber: contact.phoneNumber,
        vcard: contact.vcard,
      },
    ];

    const sentWppIds = await Promise.all(
      sessions.map((session) => {
        this.touchSession(session);
        const nativeReplyId = replyTo?.messageId
          ? this.resolveWppReplyIdForChat(replyTo.messageId, session)
          : undefined;
        return this.whatsappService.sendContactVcard(session, payload, nativeReplyId);
      }),
    );

    if (tgMessageId) {
      this.tracker.trackMeta(tgMessageId, {
        plainText: `👤 ${fullName} (${contact.phoneNumber})`,
        fromName,
        isFromBridgeBot: false,
        isMedia: true,
        isVoice: true,
      });
      const validIds = sentWppIds.filter((id): id is string => Boolean(id));
      this.tracker.track(tgMessageId, validIds);
    }
  }

  getActiveCount(): number {
    return this.activeSessions.size;
  }
}
