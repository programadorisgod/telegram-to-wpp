import { TTLCache } from "../../infrastructure/utils/ttl-cache.js";

/**
 * Tracks bidirectional correlation between Telegram message IDs and WhatsApp message IDs
 * so that reactions on either platform can be propagated to the other.
 */
export class BridgeMessageTracker {
  // 7 days TTL (7 * 24 * 60 * 60 * 1000 ms), max 10,000 messages
  private tgToWpp: TTLCache<number, string[]>;
  private wppToTg: TTLCache<string, number>;

  constructor(ttlMs: number = 7 * 24 * 60 * 60 * 1000, maxSize: number = 10000) {
    this.tgToWpp = new TTLCache<number, string[]>({
      ttlMs,
      maxSize,
      cleanupIntervalMs: 60 * 60 * 1000, // hourly cleanup
    });
    this.wppToTg = new TTLCache<string, number>({
      ttlMs,
      maxSize,
      cleanupIntervalMs: 60 * 60 * 1000,
    });
  }

  /**
   * Associate a Telegram message ID with one or more WhatsApp message IDs.
   * If tgMessageId already has mapped wppIds, newly provided wppIds are merged.
   */
  track(tgMessageId: number, wppMessageIds: string[]): void {
    const validWppIds = wppMessageIds.filter(Boolean);
    if (!validWppIds.length) return;

    const existing = this.tgToWpp.get(tgMessageId) || [];
    const merged = Array.from(new Set([...existing, ...validWppIds]));

    this.tgToWpp.set(tgMessageId, merged);

    for (const wppId of validWppIds) {
      this.wppToTg.set(wppId, tgMessageId);
    }
  }

  getWppMessageIds(tgMessageId: number): string[] {
    return this.tgToWpp.get(tgMessageId) || [];
  }

  getTgMessageId(wppMessageId: string): number | undefined {
    return this.wppToTg.get(wppMessageId);
  }
}
