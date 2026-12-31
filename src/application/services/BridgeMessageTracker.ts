import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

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

const DEFAULT_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days
const DEFAULT_MAX_SIZE = 50_000;
const CLEANUP_INTERVAL_MS = 60 * 60 * 1000; // hourly cleanup
const MAX_TRACKED_MEDIA_BASE64_LEN = 24_000_000; // ~18 MB binary
const MAX_TRACKED_MEDIA_ITEMS = 25;

const DEFAULT_DATA_DIR = resolve(__dirname, "..", "..", "..", "data");
const DEFAULT_DB_PATH = resolve(DEFAULT_DATA_DIR, "bridge-messages.db");
const DEFAULT_MEDIA_DIR = resolve(DEFAULT_DATA_DIR, "bridge-media");

interface MetaRow {
  tg_message_id: number;
  plain_text: string | null;
  from_name: string | null;
  is_from_bridge_bot: number | null;
  is_media: number | null;
  is_sticker: number | null;
  is_voice: number | null;
  is_command: number | null;
  mimetype: string | null;
  tg_reply_prefix: string | null;
  wpp_reply_prefix: string | null;
  wpp_fallback_prefixes: string | null;
  revoked: number | null;
  media_path: string | null;
  media_mimetype: string | null;
  media_file_name: string | null;
  media_is_sticker: number | null;
  media_duration_seconds: number | null;
  media_updated_at: number | null;
  created_at: number;
  updated_at: number;
}

function toNullableInt(value: boolean | undefined): number | null {
  if (value === undefined) return null;
  return value ? 1 : 0;
}

function toOptionalBool(value: number | null): boolean | undefined {
  if (value === null) return undefined;
  return value !== 0;
}

function safeUnlink(filePath: string): void {
  try {
    if (existsSync(filePath)) unlinkSync(filePath);
  } catch {
    // Ignore cleanup errors for missing/locked temp files
  }
}

/**
 * Tracks bidirectional correlation between Telegram message IDs and WhatsApp message IDs
 * using a local SQLite database (`node:sqlite`) with automatic TTL cleanup (default: 7 days).
 *
 * Keeps RAM usage near zero:
 * - Message ID links & metadata live in SQLite (`data/bridge-messages.db`, WAL mode)
 * - Recent media attachments live on disk (`data/bridge-media/`, capped at 25 files)
 *   and are loaded on demand.
 */
export class BridgeMessageTracker {
  private readonly db: DatabaseSync;
  private readonly ttlMs: number;
  private readonly maxSize: number;
  private readonly dbPath: string;
  private readonly mediaDir: string;
  private cleanupTimer: NodeJS.Timeout | null = null;
  private closed = false;

  constructor(
    ttlMs: number = DEFAULT_TTL_MS,
    maxSize: number = DEFAULT_MAX_SIZE,
    dbPath: string = DEFAULT_DB_PATH,
    mediaDir: string = DEFAULT_MEDIA_DIR,
  ) {
    this.ttlMs = ttlMs;
    this.maxSize = maxSize;
    this.dbPath = dbPath;
    this.mediaDir = mediaDir;

    if (dbPath !== ":memory:") {
      mkdirSync(resolve(dbPath, ".."), { recursive: true });
    }
    mkdirSync(this.mediaDir, { recursive: true });

    this.db = new DatabaseSync(dbPath);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA busy_timeout = 5000;

      CREATE TABLE IF NOT EXISTS bridge_message_links (
        tg_message_id INTEGER NOT NULL,
        wpp_message_id TEXT NOT NULL,
        stanza_id TEXT,
        created_at INTEGER NOT NULL,
        PRIMARY KEY (tg_message_id, wpp_message_id)
      );

      CREATE INDEX IF NOT EXISTS idx_bridge_links_wpp_id
        ON bridge_message_links (wpp_message_id);
      CREATE INDEX IF NOT EXISTS idx_bridge_links_stanza_id
        ON bridge_message_links (stanza_id);
      CREATE INDEX IF NOT EXISTS idx_bridge_links_created_at
        ON bridge_message_links (created_at);

      CREATE TABLE IF NOT EXISTS bridge_message_meta (
        tg_message_id INTEGER PRIMARY KEY,
        plain_text TEXT,
        from_name TEXT,
        is_from_bridge_bot INTEGER,
        is_media INTEGER,
        is_sticker INTEGER,
        is_voice INTEGER,
        is_command INTEGER,
        mimetype TEXT,
        tg_reply_prefix TEXT,
        wpp_reply_prefix TEXT,
        wpp_fallback_prefixes TEXT,
        revoked INTEGER,
        media_path TEXT,
        media_mimetype TEXT,
        media_file_name TEXT,
        media_is_sticker INTEGER,
        media_duration_seconds REAL,
        media_updated_at INTEGER,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_bridge_meta_created_at
        ON bridge_message_meta (created_at);
      CREATE INDEX IF NOT EXISTS idx_bridge_meta_media_updated
        ON bridge_message_meta (media_updated_at);
    `);

    this.cleanup();
    this.cleanupTimer = setInterval(() => {
      try {
        this.cleanup();
      } catch (err) {
        console.error("[BRIDGE TRACKER] Periodic SQLite cleanup failed:", err);
      }
    }, CLEANUP_INTERVAL_MS);
    this.cleanupTimer.unref();

    console.log(
      `[BRIDGE TRACKER] SQLite ready at ${dbPath === ":memory:" ? ":memory:" : dbPath} (retention=${Math.round(ttlMs / 86_400_000)}d, mediaDir=${this.mediaDir})`,
    );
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
   * Persisted immediately in SQLite so correlations survive restarts.
   */
  track(tgMessageId: number, wppMessageIds: string[]): void {
    const validWppIds = Array.from(new Set(wppMessageIds.filter(Boolean)));
    if (!validWppIds.length) return;

    const now = Date.now();
    const stmt = this.db.prepare(`
      INSERT INTO bridge_message_links (tg_message_id, wpp_message_id, stanza_id, created_at)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(tg_message_id, wpp_message_id)
      DO UPDATE SET stanza_id = excluded.stanza_id, created_at = excluded.created_at
    `);

    this.db.exec("BEGIN");
    try {
      for (const wppId of validWppIds) {
        stmt.run(tgMessageId, wppId, this.extractStanzaId(wppId), now);
      }
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
  }

  getWppMessageIds(tgMessageId: number): string[] {
    const cutoff = Date.now() - this.ttlMs;
    const rows = this.db
      .prepare(
        `
        SELECT wpp_message_id
        FROM bridge_message_links
        WHERE tg_message_id = ? AND created_at >= ?
        ORDER BY created_at ASC
      `,
      )
      .all(tgMessageId, cutoff) as Array<{ wpp_message_id: string }>;

    return rows.map((r) => r.wpp_message_id);
  }

  getTgMessageId(wppMessageId: string): number | undefined {
    if (!wppMessageId) return undefined;
    const cutoff = Date.now() - this.ttlMs;

    const findByWppId = this.db.prepare(`
      SELECT tg_message_id
      FROM bridge_message_links
      WHERE wpp_message_id = ? AND created_at >= ?
      ORDER BY created_at DESC
      LIMIT 1
    `);

    // 1. Exact match
    const exact = findByWppId.get(wppMessageId, cutoff) as
      | { tg_message_id: number }
      | undefined;
    if (exact) return exact.tg_message_id;

    // 2. Inverted fromMe prefix (true_ ⇄ false_)
    const inverted = this.getInvertedPrefixId(wppMessageId);
    if (inverted) {
      const matchInverted = findByWppId.get(inverted, cutoff) as
        | { tg_message_id: number }
        | undefined;
      if (matchInverted) return matchInverted.tg_message_id;
    }

    // 3. Stanza ID match (handles participant suffix or raw stanza lookup)
    const stanzaId = this.extractStanzaId(wppMessageId) || wppMessageId;
    const matchStanza = this.db
      .prepare(
        `
        SELECT tg_message_id
        FROM bridge_message_links
        WHERE stanza_id = ? AND created_at >= ?
        ORDER BY created_at DESC
        LIMIT 1
      `,
      )
      .get(stanzaId, cutoff) as { tg_message_id: number } | undefined;

    return matchStanza?.tg_message_id;
  }

  private getMetaRow(tgMessageId: number, cutoff: number): MetaRow | undefined {
    return this.db
      .prepare(
        `
        SELECT *
        FROM bridge_message_meta
        WHERE tg_message_id = ? AND created_at >= ?
      `,
      )
      .get(tgMessageId, cutoff) as MetaRow | undefined;
  }

  trackMeta(tgMessageId: number, meta: TrackedMessageMeta): void {
    const now = Date.now();
    const cutoff = now - this.ttlMs;
    const existing = this.getMetaRow(tgMessageId, cutoff);

    let mediaPath = existing?.media_path ?? null;
    let mediaMimetype = existing?.media_mimetype ?? null;
    let mediaFileName = existing?.media_file_name ?? null;
    let mediaIsSticker = existing?.media_is_sticker ?? null;
    let mediaDurationSeconds = existing?.media_duration_seconds ?? null;
    let mediaUpdatedAt = existing?.media_updated_at ?? null;

    if (meta.media && meta.media.base64.length <= MAX_TRACKED_MEDIA_BASE64_LEN) {
      const filePath = join(this.mediaDir, `${tgMessageId}.bin`);
      try {
        mkdirSync(this.mediaDir, { recursive: true });
        writeFileSync(filePath, Buffer.from(meta.media.base64, "base64"));
        mediaPath = filePath;
        mediaMimetype = meta.media.mimetype;
        mediaFileName = meta.media.fileName ?? null;
        mediaIsSticker = toNullableInt(meta.media.isSticker);
        mediaDurationSeconds = meta.media.durationSeconds ?? null;
        mediaUpdatedAt = now;
      } catch (err) {
        console.error(
          `[BRIDGE TRACKER] Failed to persist media for tgMsgId=${tgMessageId}:`,
          err,
        );
      }
    }

    const mergedFallbackPrefixes =
      meta.wppFallbackPrefixes !== undefined
        ? JSON.stringify(meta.wppFallbackPrefixes)
        : existing?.wpp_fallback_prefixes ?? null;

    this.db
      .prepare(
        `
        INSERT INTO bridge_message_meta (
          tg_message_id,
          plain_text,
          from_name,
          is_from_bridge_bot,
          is_media,
          is_sticker,
          is_voice,
          is_command,
          mimetype,
          tg_reply_prefix,
          wpp_reply_prefix,
          wpp_fallback_prefixes,
          revoked,
          media_path,
          media_mimetype,
          media_file_name,
          media_is_sticker,
          media_duration_seconds,
          media_updated_at,
          created_at,
          updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(tg_message_id) DO UPDATE SET
          plain_text = excluded.plain_text,
          from_name = excluded.from_name,
          is_from_bridge_bot = excluded.is_from_bridge_bot,
          is_media = excluded.is_media,
          is_sticker = excluded.is_sticker,
          is_voice = excluded.is_voice,
          is_command = excluded.is_command,
          mimetype = excluded.mimetype,
          tg_reply_prefix = excluded.tg_reply_prefix,
          wpp_reply_prefix = excluded.wpp_reply_prefix,
          wpp_fallback_prefixes = excluded.wpp_fallback_prefixes,
          revoked = excluded.revoked,
          media_path = excluded.media_path,
          media_mimetype = excluded.media_mimetype,
          media_file_name = excluded.media_file_name,
          media_is_sticker = excluded.media_is_sticker,
          media_duration_seconds = excluded.media_duration_seconds,
          media_updated_at = excluded.media_updated_at,
          updated_at = excluded.updated_at
      `,
      )
      .run(
        tgMessageId,
        meta.plainText !== undefined ? meta.plainText : (existing?.plain_text ?? null),
        meta.fromName !== undefined ? meta.fromName : (existing?.from_name ?? null),
        meta.isFromBridgeBot !== undefined
          ? toNullableInt(meta.isFromBridgeBot)
          : (existing?.is_from_bridge_bot ?? null),
        meta.isMedia !== undefined
          ? toNullableInt(meta.isMedia)
          : (existing?.is_media ?? null),
        meta.isSticker !== undefined
          ? toNullableInt(meta.isSticker)
          : (existing?.is_sticker ?? null),
        meta.isVoice !== undefined
          ? toNullableInt(meta.isVoice)
          : (existing?.is_voice ?? null),
        meta.isCommand !== undefined
          ? toNullableInt(meta.isCommand)
          : (existing?.is_command ?? null),
        meta.mimetype !== undefined ? meta.mimetype : (existing?.mimetype ?? null),
        meta.tgReplyPrefix !== undefined
          ? meta.tgReplyPrefix
          : (existing?.tg_reply_prefix ?? null),
        meta.wppReplyPrefix !== undefined
          ? meta.wppReplyPrefix
          : (existing?.wpp_reply_prefix ?? null),
        mergedFallbackPrefixes,
        meta.revoked !== undefined
          ? toNullableInt(meta.revoked)
          : (existing?.revoked ?? null),
        mediaPath,
        mediaMimetype,
        mediaFileName,
        mediaIsSticker,
        mediaDurationSeconds,
        mediaUpdatedAt,
        existing?.created_at ?? now,
        now,
      );

    if (meta.media && meta.media.base64.length <= MAX_TRACKED_MEDIA_BASE64_LEN) {
      this.evictOldMediaFiles();
    }
  }

  getMessageMeta(tgMessageId: number): TrackedMessageMeta | undefined {
    const cutoff = Date.now() - this.ttlMs;
    const row = this.getMetaRow(tgMessageId, cutoff);
    if (!row) return undefined;

    let wppFallbackPrefixes: Record<string, string> | undefined;
    if (row.wpp_fallback_prefixes) {
      try {
        wppFallbackPrefixes = JSON.parse(row.wpp_fallback_prefixes) as Record<
          string,
          string
        >;
      } catch {
        wppFallbackPrefixes = undefined;
      }
    }

    let media: BridgeMediaAttachment | undefined;
    if (row.media_path && row.media_mimetype && existsSync(row.media_path)) {
      try {
        media = {
          base64: readFileSync(row.media_path).toString("base64"),
          mimetype: row.media_mimetype,
          ...(row.media_file_name !== null ? { fileName: row.media_file_name } : {}),
          ...(row.media_is_sticker !== null
            ? { isSticker: row.media_is_sticker !== 0 }
            : {}),
          ...(row.media_duration_seconds !== null
            ? { durationSeconds: row.media_duration_seconds }
            : {}),
        };
      } catch {
        media = undefined;
      }
    }

    const result: TrackedMessageMeta = {};
    if (row.plain_text !== null) result.plainText = row.plain_text;
    if (row.from_name !== null) result.fromName = row.from_name;
    const isFromBridgeBot = toOptionalBool(row.is_from_bridge_bot);
    if (isFromBridgeBot !== undefined) result.isFromBridgeBot = isFromBridgeBot;
    const isMedia = toOptionalBool(row.is_media);
    if (isMedia !== undefined) result.isMedia = isMedia;
    const isSticker = toOptionalBool(row.is_sticker);
    if (isSticker !== undefined) result.isSticker = isSticker;
    const isVoice = toOptionalBool(row.is_voice);
    if (isVoice !== undefined) result.isVoice = isVoice;
    const isCommand = toOptionalBool(row.is_command);
    if (isCommand !== undefined) result.isCommand = isCommand;
    if (row.mimetype !== null) result.mimetype = row.mimetype;
    if (row.tg_reply_prefix !== null) result.tgReplyPrefix = row.tg_reply_prefix;
    if (row.wpp_reply_prefix !== null) result.wppReplyPrefix = row.wpp_reply_prefix;
    if (wppFallbackPrefixes !== undefined) {
      result.wppFallbackPrefixes = wppFallbackPrefixes;
    }
    const revoked = toOptionalBool(row.revoked);
    if (revoked !== undefined) result.revoked = revoked;
    if (media) result.media = media;

    return result;
  }

  private evictOldMediaFiles(): void {
    const rows = this.db
      .prepare(
        `
        SELECT tg_message_id, media_path
        FROM bridge_message_meta
        WHERE media_path IS NOT NULL
        ORDER BY media_updated_at DESC, tg_message_id DESC
        LIMIT -1 OFFSET ?
      `,
      )
      .all(MAX_TRACKED_MEDIA_ITEMS) as Array<{
      tg_message_id: number;
      media_path: string;
    }>;

    if (!rows.length) return;

    const clearStmt = this.db.prepare(`
      UPDATE bridge_message_meta
      SET media_path = NULL,
          media_mimetype = NULL,
          media_file_name = NULL,
          media_is_sticker = NULL,
          media_duration_seconds = NULL,
          media_updated_at = NULL
      WHERE tg_message_id = ?
    `);

    for (const row of rows) {
      safeUnlink(row.media_path);
      clearStmt.run(row.tg_message_id);
    }
  }

  /**
   * Purge records older than TTL (default: 7 days), enforce maxSize, and remove
   * expired or orphaned cached media files from disk.
   */
  cleanup(): { removedLinks: number; removedMeta: number } {
    const cutoff = Date.now() - this.ttlMs;

    const expiredMedia = this.db
      .prepare(
        `
        SELECT media_path
        FROM bridge_message_meta
        WHERE created_at < ? AND media_path IS NOT NULL
      `,
      )
      .all(cutoff) as Array<{ media_path: string }>;

    for (const row of expiredMedia) {
      safeUnlink(row.media_path);
    }

    const linkResult = this.db
      .prepare(`DELETE FROM bridge_message_links WHERE created_at < ?`)
      .run(cutoff);

    const metaResult = this.db
      .prepare(`DELETE FROM bridge_message_meta WHERE created_at < ?`)
      .run(cutoff);

    // Enforce optional row cap for links (keep newest maxSize distinct tg_message_ids)
    const linkCountRow = this.db
      .prepare(`SELECT COUNT(*) AS cnt FROM bridge_message_links`)
      .get() as { cnt: number };
    if (linkCountRow.cnt > this.maxSize * 2) {
      this.db
        .prepare(
          `
          DELETE FROM bridge_message_links
          WHERE rowid IN (
            SELECT rowid FROM bridge_message_links
            ORDER BY created_at ASC
            LIMIT ?
          )
        `,
        )
        .run(linkCountRow.cnt - this.maxSize * 2);
    }

    const metaCountRow = this.db
      .prepare(`SELECT COUNT(*) AS cnt FROM bridge_message_meta`)
      .get() as { cnt: number };
    if (metaCountRow.cnt > this.maxSize) {
      const overflowRows = this.db
        .prepare(
          `
          SELECT tg_message_id, media_path
          FROM bridge_message_meta
          ORDER BY created_at ASC
          LIMIT ?
        `,
        )
        .all(metaCountRow.cnt - this.maxSize) as Array<{
        tg_message_id: number;
        media_path: string | null;
      }>;
      const deleteMetaStmt = this.db.prepare(
        `DELETE FROM bridge_message_meta WHERE tg_message_id = ?`,
      );
      for (const row of overflowRows) {
        if (row.media_path) safeUnlink(row.media_path);
        deleteMetaStmt.run(row.tg_message_id);
      }
    }

    this.evictOldMediaFiles();

    // Remove any orphaned .bin files in mediaDir not referenced in SQLite
    if (this.dbPath !== ":memory:" && existsSync(this.mediaDir)) {
      const referencedRows = this.db
        .prepare(
          `SELECT media_path FROM bridge_message_meta WHERE media_path IS NOT NULL`,
        )
        .all() as Array<{ media_path: string }>;
      const referenced = new Set(referencedRows.map((r) => resolve(r.media_path)));
      for (const file of readdirSync(this.mediaDir)) {
        if (!file.endsWith(".bin")) continue;
        const fullPath = resolve(this.mediaDir, file);
        if (!referenced.has(fullPath)) {
          safeUnlink(fullPath);
        }
      }
    }

    return {
      removedLinks: Number(linkResult.changes ?? 0),
      removedMeta: Number(metaResult.changes ?? 0),
    };
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    if (this.cleanupTimer) {
      clearInterval(this.cleanupTimer);
      this.cleanupTimer = null;
    }
    this.db.close();
  }
}
