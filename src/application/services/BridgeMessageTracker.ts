import { TTLCache } from "../../infrastructure/utils/ttl-cache.js";

export interface BridgeMediaAttachment {
  base64: string;
  mimetype: string;
  fileName?: string;
  isSticker?: boolean;
  durationSeconds?: number;
}

export interface TrackedMessageMeta {
  plainText?: string;
  fromName?: string;
  isFromBridgeBot?: boolean;
  isMedia?: boolean;
  isSticker?: boolean;
  isVoice?: boolean;
  isCommand?: boolean;
  mimetype?: string;
  tgReplyPrefix?: string;
  wppReplyPrefix?: string;
  /** Per-chatId text quote fallback used when native reply_to was unavailable */
  wppFallbackPrefixes?: Record<string, string>;
  revoked?: boolean;
  media?: BridgeMediaAttachment;
}

const MAX_TRACKED_MEDIA_BASE64_LEN = 24_000_000; // ~18 MB binary
const MAX_TRACKED_MEDIA_ITEMS = 25;

/**
 * Tracks bidirectional correlation between Telegram message IDs and WhatsApp message IDs
 * so that reactions on either platform can be propagated to the other.
 * 
 * Normalizes WhatsApp message IDs across:
 * - Direct IDs (`true_<chat>_<stanzaId>` vs `false_<chat>_<stanzaId>`)
 * - Stanza IDs (the underlying unique WhatsApp message key)
 */
export class BridgeMessageTracker {
  // 7 days TTL (7 * 24 * 60 * 60 * 1000 ms), max 10,000 messages
  private tgToWpp: TTLCache<number, string[]>;
  private wppToTg: TTLCache<string, number>;
  private messageMeta: TTLCache<number, TrackedMessageMeta>;
  private mediaOrder: number[] = [];

  constructor(ttlMs: number = 7 * 24 * 60 * 60 * 1000, maxSize: number = 20000) {
    this.tgToWpp = new TTLCache<number, string[]>({
      ttlMs,
      maxSize,
      cleanupIntervalMs: 60 * 60 * 1000, // hourly cleanup
    });
    this.wppToTg = new TTLCache<string, number>({
      ttlMs,
      maxSize: maxSize * 3, // allows storing exact, inverted, and stanza variants
      cleanupIntervalMs: 60 * 60 * 1000,
    });
    this.messageMeta = new TTLCache<number, TrackedMessageMeta>({
      ttlMs: Math.min(ttlMs, 48 * 60 * 60 * 1000), // 48h metadata retention for replies, edits & revokes
      maxSize: 5000,
      cleanupIntervalMs: 15 * 60 * 1000,
    });
  }

  /**
   * Extract the canonical WhatsApp stanza ID (e.g. "3EB05BC9BCD2E17E1CCB43")
   * from a serialized ID like "true_12345@c.us_3EB05BC9BCD2E17E1CCB43[_participant]".
   */
  private extractStanzaId(wppId: string): string | null {
    const match = wppId.match(/^(?:true|false)_[^_]+_([^_]+)/);
    return match ? match[1] : null;
  }

  /**
   * Invert the 'true_' / 'false_' perspective prefix of a serialized WhatsApp message ID.
   */
  private getInvertedPrefixId(wppId: string): string | null {
    if (wppId.startsWith("true_")) return "false_" + wppId.slice(5);
    if (wppId.startsWith("false_")) return "true_" + wppId.slice(6);
    return null;
  }

  /**
   * Associate a Telegram message ID with one or more WhatsApp message IDs.
   * If tgMessageId already has mapped wppIds, newly provided wppIds are merged.
   * Also indexes inverted prefix and stanza IDs for reliable reaction lookup.
   */
  track(tgMessageId: number, wppMessageIds: string[]): void {
    const validWppIds = wppMessageIds.filter(Boolean);
    if (!validWppIds.length) return;

    const existing = this.tgToWpp.get(tgMessageId) || [];
    const merged = Array.from(new Set([...existing, ...validWppIds]));

    this.tgToWpp.set(tgMessageId, merged);

    for (const wppId of validWppIds) {
      // 1. Exact ID
      this.wppToTg.set(wppId, tgMessageId);

      // 2. Inverted fromMe prefix (true_ ⇄ false_)
      const inverted = this.getInvertedPrefixId(wppId);
      if (inverted) {
        this.wppToTg.set(inverted, tgMessageId);
      }

      // 3. Stanza ID
      const stanzaId = this.extractStanzaId(wppId);
      if (stanzaId) {
        this.wppToTg.set(stanzaId, tgMessageId);
      }
    }
  }

  getWppMessageIds(tgMessageId: number): string[] {
    return this.tgToWpp.get(tgMessageId) || [];
  }

  getTgMessageId(wppMessageId: string): number | undefined {
    if (!wppMessageId) return undefined;

    // 1. Check exact match
    const exact = this.wppToTg.get(wppMessageId);
    if (exact !== undefined) return exact;

    // 2. Check inverted prefix match
    const inverted = this.getInvertedPrefixId(wppMessageId);
    if (inverted) {
      const matchInverted = this.wppToTg.get(inverted);
      if (matchInverted !== undefined) return matchInverted;
    }

    // 3. Check stanza ID match
    const stanzaId = this.extractStanzaId(wppMessageId) || wppMessageId;
    return this.wppToTg.get(stanzaId);
  }

  trackMeta(tgMessageId: number, meta: TrackedMessageMeta): void {
    const existing = this.messageMeta.get(tgMessageId);
    const media =
      meta.media && meta.media.base64.length <= MAX_TRACKED_MEDIA_BASE64_LEN
        ? meta.media
        : existing?.media;

    this.messageMeta.set(tgMessageId, {
      ...existing,
      ...meta,
      ...(media ? { media } : {}),
    });

    if (meta.media && meta.media.base64.length <= MAX_TRACKED_MEDIA_BASE64_LEN) {
      this.mediaOrder = this.mediaOrder.filter((id) => id !== tgMessageId);
      this.mediaOrder.push(tgMessageId);
      while (this.mediaOrder.length > MAX_TRACKED_MEDIA_ITEMS) {
        const oldestId = this.mediaOrder.shift();
        if (oldestId !== undefined) {
          const oldMeta = this.messageMeta.get(oldestId);
          if (oldMeta) {
            delete oldMeta.media;
          }
        }
      }
    }
  }

  getMessageMeta(tgMessageId: number): TrackedMessageMeta | undefined {
    return this.messageMeta.get(tgMessageId);
  }
}
