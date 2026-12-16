import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { rename, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import type { TelegramUserInfo } from "@task-bot/telegram-core";

export interface TelegramDirectoryUser {
  key: string;
  tgUserId?: number;
  username?: string;
  firstName: string;
  lastName?: string;
  aliases: string[];
  updatedAt: string;
}

interface PersistedDirectory {
  version: 1;
  users: TelegramDirectoryUser[];
}

export function normalizeMentionToken(value: string): string {
  return value
    .trim()
    .replace(/^@+/, "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase();
}

function compactToken(value: string): string {
  return normalizeMentionToken(value).replace(/[._\-\s]+/g, "");
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

const DEFAULT_STORAGE_PATH = resolve(
  __dirname,
  "..",
  "..",
  "..",
  "data",
  "telegram-users.json",
);

const HTML_PROTECTED_OR_TAG_REGEX =
  /(<pre>[\s\S]*?<\/pre>|<code>[\s\S]*?<\/code>|<a\b[^>]*>[\s\S]*?<\/a>|<[^>]+>)/gi;

const MENTION_TOKEN_REGEX =
  /(^|[\s(>¿¡])@([a-zA-Z0-9_.\-áéíóúÁÉÍÓÚñÑüÜ]+)/g;

export class TelegramUserDirectory {
  private users = new Map<string, TelegramDirectoryUser>();
  private readonly storagePath: string;
  private persistChain: Promise<void> = Promise.resolve();

  constructor(storagePath: string = DEFAULT_STORAGE_PATH) {
    this.storagePath = storagePath;
    this.loadFromDiskSync();
  }

  private loadFromDiskSync(): void {
    try {
      if (!existsSync(this.storagePath)) return;
      const raw = readFileSync(this.storagePath, "utf8");
      const parsed = JSON.parse(raw) as Partial<PersistedDirectory>;
      if (!Array.isArray(parsed.users)) return;

      for (const entry of parsed.users) {
        if (!entry || typeof entry.key !== "string" || !entry.firstName) continue;
        this.users.set(entry.key, {
          key: entry.key,
          tgUserId: typeof entry.tgUserId === "number" ? entry.tgUserId : undefined,
          username: typeof entry.username === "string" && entry.username ? entry.username : undefined,
          firstName: entry.firstName,
          lastName: typeof entry.lastName === "string" && entry.lastName ? entry.lastName : undefined,
          aliases: Array.isArray(entry.aliases)
            ? entry.aliases.filter((a): a is string => typeof a === "string" && a.trim().length > 0)
            : [],
          updatedAt: typeof entry.updatedAt === "string" ? entry.updatedAt : new Date().toISOString(),
        });
      }
      console.log(`[TG DIRECTORY] Loaded ${this.users.size} Telegram user(s) from ${this.storagePath}`);
    } catch (err) {
      console.warn(`[TG DIRECTORY] Failed to load directory from ${this.storagePath}:`, err);
    }
  }

  private schedulePersist(): void {
    const snapshot: PersistedDirectory = {
      version: 1,
      users: this.listUsers(),
    };

    this.persistChain = this.persistChain
      .then(async () => {
        const dir = dirname(this.storagePath);
        if (!existsSync(dir)) {
          mkdirSync(dir, { recursive: true });
        }
        const tmpPath = `${this.storagePath}.tmp`;
        await writeFile(tmpPath, JSON.stringify(snapshot, null, 2), "utf8");
        await rename(tmpPath, this.storagePath);
      })
      .catch((err) => {
        console.warn("[TG DIRECTORY] Failed to persist directory:", err);
      });
  }

  async flush(): Promise<void> {
    await this.persistChain;
  }

  upsertFromTelegram(user: TelegramUserInfo): void {
    const key = `tg:${user.id}`;
    const cleanUsername = user.username?.replace(/^@+/, "").trim() || undefined;
    const existing = this.users.get(key);
    let mergedAliases = existing ? [...existing.aliases] : [];

    // Merge any manually pre-registered entry by username (`uname:<username>`)
    if (cleanUsername) {
      const unameKey = `uname:${normalizeMentionToken(cleanUsername)}`;
      const manualEntry = this.users.get(unameKey);
      if (manualEntry) {
        mergedAliases = Array.from(new Set([...mergedAliases, ...manualEntry.aliases]));
        this.users.delete(unameKey);
      }
    }

    const next: TelegramDirectoryUser = {
      key,
      tgUserId: user.id,
      username: cleanUsername,
      firstName: user.firstName.trim() || cleanUsername || String(user.id),
      lastName: user.lastName?.trim() || undefined,
      aliases: mergedAliases,
      updatedAt: new Date().toISOString(),
    };

    const changed =
      !existing ||
      existing.username !== next.username ||
      existing.firstName !== next.firstName ||
      existing.lastName !== next.lastName ||
      existing.aliases.length !== next.aliases.length;

    this.users.set(key, next);
    if (changed) {
      this.schedulePersist();
    }
  }

  listUsers(): TelegramDirectoryUser[] {
    return Array.from(this.users.values()).sort((a, b) =>
      this.getDisplayName(a).localeCompare(this.getDisplayName(b), "es", { sensitivity: "base" }),
    );
  }

  getDisplayName(user: TelegramDirectoryUser): string {
    return user.lastName ? `${user.firstName} ${user.lastName}` : user.firstName;
  }

  findByMention(rawQuery: string): TelegramDirectoryUser | null {
    const norm = normalizeMentionToken(rawQuery);
    if (!norm) return null;

    const users = Array.from(this.users.values());

    // 1. Exact username match
    const byUsername = users.find(
      (u) => u.username && normalizeMentionToken(u.username) === norm,
    );
    if (byUsername) return byUsername;

    // 2. Exact custom alias match
    const byAlias = users.find((u) =>
      u.aliases.some((a) => normalizeMentionToken(a) === norm),
    );
    if (byAlias) return byAlias;

    // 3. Exact firstName, first word of firstName, or full name match
    const compact = compactToken(norm);
    const byName = users.find((u) => {
      const firstNorm = normalizeMentionToken(u.firstName);
      const firstWord = firstNorm.split(/\s+/)[0] || "";
      const fullCompact = compactToken(this.getDisplayName(u));
      return firstNorm === norm || firstWord === norm || fullCompact === compact;
    });
    if (byName) return byName;

    // 4. Compact username match (e.g. "kadirdev" -> "kadir.dev")
    const byCompactUsername = users.find(
      (u) => u.username && compactToken(u.username) === compact,
    );
    if (byCompactUsername) return byCompactUsername;

    // 5. Unambiguous prefix match (>= 3 chars)
    if (norm.length >= 3) {
      const prefixMatches = users.filter((u) => {
        const candidates = [
          u.username ? normalizeMentionToken(u.username) : "",
          normalizeMentionToken(u.firstName),
          ...u.aliases.map((a) => normalizeMentionToken(a)),
        ].filter(Boolean);
        return candidates.some((c) => c.startsWith(norm));
      });
      if (prefixMatches.length === 1) {
        return prefixMatches[0];
      }
    }

    return null;
  }

  setAlias(
    rawAlias: string,
    rawTarget: string,
  ): { ok: true; user: TelegramDirectoryUser; alias: string; created: boolean } | { ok: false; reason: string } {
    const alias = normalizeMentionToken(rawAlias);
    if (!alias || !/^[a-z0-9_.\-]+$/i.test(alias)) {
      return {
        ok: false,
        reason: "El alias solo puede contener letras, números, puntos, guiones o guion bajo (sin espacios).",
      };
    }

    const targetTrimmed = rawTarget.trim();
    if (!targetTrimmed) {
      return {
        ok: false,
        reason: "Debes indicar el `@username` o nombre de Telegram. Ejemplo: `!alias kadir @kadir.dev`",
      };
    }

    let user = this.findByMention(targetTrimmed);
    let created = false;

    if (!user) {
      if (!targetTrimmed.startsWith("@")) {
        return {
          ok: false,
          reason:
            `No encontré a "${targetTrimmed}" en el directorio. Si aún no ha hablado en Telegram, pasa su username con @, por ejemplo:\n` +
            `\`!alias ${alias} @usuario_telegram\``,
        };
      }

      const username = targetTrimmed.replace(/^@+/, "").trim();
      if (!username || /\s/.test(username)) {
        return { ok: false, reason: "El username de Telegram no es válido." };
      }

      const key = `uname:${normalizeMentionToken(username)}`;
      user = {
        key,
        username,
        firstName: username,
        aliases: [],
        updatedAt: new Date().toISOString(),
      };
      this.users.set(key, user);
      created = true;
    }

    // Ensure an alias points to only one user
    for (const entry of this.users.values()) {
      entry.aliases = entry.aliases.filter((a) => normalizeMentionToken(a) !== alias);
    }

    user.aliases = Array.from(new Set([...user.aliases, alias]));
    user.updatedAt = new Date().toISOString();
    this.schedulePersist();

    return { ok: true, user, alias, created };
  }

  removeAlias(rawAlias: string): boolean {
    const alias = normalizeMentionToken(rawAlias);
    if (!alias) return false;

    let removed = false;
    for (const entry of this.users.values()) {
      const before = entry.aliases.length;
      entry.aliases = entry.aliases.filter((a) => normalizeMentionToken(a) !== alias);
      if (entry.aliases.length !== before) {
        entry.updatedAt = new Date().toISOString();
        removed = true;
      }
    }
    if (removed) {
      this.schedulePersist();
    }
    return removed;
  }

  /**
   * Resolve `@alias` / `@name` mentions inside already-escaped Telegram HTML,
   * skipping `<pre>`, `<code>`, `<a>`, and raw HTML tags.
   */
  resolveHtmlMentions(html: string): string {
    if (!html || !html.includes("@") || this.users.size === 0) {
      return html;
    }

    const parts = html.split(HTML_PROTECTED_OR_TAG_REGEX);
    return parts
      .map((part, idx) => {
        // Odd indices are matched HTML tags / protected blocks
        if (idx % 2 === 1) return part;

        return part.replace(MENTION_TOKEN_REGEX, (fullMatch, prefix: string, rawToken: string) => {
          let candidate = rawToken;
          let trailing = "";

          let user = this.findByMention(candidate);
          if (!user) {
            const stripped = candidate.replace(/[.,;:!?]+$/, "");
            if (stripped && stripped !== candidate) {
              trailing = candidate.slice(stripped.length);
              candidate = stripped;
              user = this.findByMention(candidate);
            }
          }

          if (!user) return fullMatch;

          if (user.username) {
            return `${prefix}@${escapeHtml(user.username)}${trailing}`;
          }
          if (user.tgUserId) {
            return `${prefix}<a href="tg://user?id=${user.tgUserId}">${escapeHtml(this.getDisplayName(user))}</a>${trailing}`;
          }
          return fullMatch;
        });
      })
      .join("");
  }

  getSuggestedShortcut(user: TelegramDirectoryUser): string {
    if (user.aliases.length > 0) return user.aliases[0];
    const firstWord = normalizeMentionToken(user.firstName).split(/\s+/)[0];
    if (firstWord) return firstWord;
    return user.username || "usuario";
  }

  formatDirectoryForWhatsApp(): string {
    const list = this.listUsers();
    if (list.length === 0) {
      return [
        "👥 *Todavía no hay usuarios de Telegram registrados.*",
        "",
        "Se guardan automáticamente cuando alguien escribe o reacciona en el grupo de Telegram.",
        "También puedes registrar uno manualmente con:",
        "`!alias nombre @username_telegram`",
      ].join("\n");
    }

    const lines = ["👥 *Usuarios de Telegram disponibles:*", ""];
    for (const user of list) {
      const name = this.getDisplayName(user);
      const shortcut = this.getSuggestedShortcut(user);
      const extraAliases = user.aliases
        .filter((a) => normalizeMentionToken(a) !== shortcut)
        .map((a) => `@${a}`);
      const target = user.username ? `@${user.username}` : `mención directa (${name})`;
      const aliasesNote = extraAliases.length > 0 ? ` (aliases: ${extraAliases.join(", ")})` : "";
      lines.push(`• *${name}* → usa \`@${shortcut}\`${aliasesNote} → _${target}_`);
    }

    lines.push(
      "",
      "💡 *Cómo mencionar:* escribe `@nombre` en tu mensaje normal (ej: `Hola @kadir revisa esto`).",
      "➕ *Agregar/cambiar alias:* `!alias <alias> @username_tg`",
    );
    return lines.join("\n");
  }
}
