export interface ParsedVcardContact {
  fullName: string;
  firstName: string;
  lastName?: string;
  phoneNumber?: string;
  phoneNumbers: string[];
  organization?: string;
  email?: string;
  rawVcard: string;
}

function decodeQuotedPrintable(input: string): string {
  const bytes: number[] = [];
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if (ch === "=" && i + 2 < input.length && /^[0-9A-Fa-f]{2}$/.test(input.slice(i + 1, i + 3))) {
      bytes.push(parseInt(input.slice(i + 1, i + 3), 16));
      i += 2;
    } else {
      bytes.push(...Buffer.from(ch, "utf8"));
    }
  }
  return Buffer.from(bytes).toString("utf8");
}

function unescapeVcardValue(value: string, isQuotedPrintable: boolean): string {
  const decoded = isQuotedPrintable ? decodeQuotedPrintable(value) : value;
  return decoded
    .replace(/\\n/gi, " ")
    .replace(/\\,/g, ",")
    .replace(/\\;/g, ";")
    .replace(/\\\\/g, "\\")
    .trim();
}

function sanitizePhone(raw: string): string {
  const trimmed = raw.replace(/^tel:/i, "").trim();
  const hasPlus = trimmed.startsWith("+");
  const digits = trimmed.replace(/[^\d]/g, "");
  if (!digits) return trimmed;
  return hasPlus ? `+${digits}` : digits;
}

/**
 * Parse a single raw vCard block (2.1 / 3.0 / 4.0) into structured contact fields.
 */
export function parseVcard(rawVcard: string, displayNameHint?: string): ParsedVcardContact | null {
  const trimmed = rawVcard.trim();
  if (!trimmed) return null;

  // Unfold soft line breaks (RFC 6350 / 2426) and quoted-printable continuations
  const unfolded = trimmed
    .replace(/=\r?\n/g, "")
    .replace(/\r?\n[ \t]/g, "");

  const lines = unfolded.split(/\r?\n/);

  let fn = "";
  let nFirst = "";
  let nLast = "";
  let organization: string | undefined;
  let email: string | undefined;
  const phoneSet = new Set<string>();
  const phoneNumbers: string[] = [];

  for (const line of lines) {
    const colonIdx = line.indexOf(":");
    if (colonIdx === -1) continue;

    const header = line.slice(0, colonIdx).trim();
    const rawValue = line.slice(colonIdx + 1);
    const parts = header.split(";");
    const key = (parts[0] || "").replace(/^item\d+\./i, "").toUpperCase();
    const isQP = parts.some((p) => p.toUpperCase().includes("QUOTED-PRINTABLE"));

    if (key === "FN" && !fn) {
      fn = unescapeVcardValue(rawValue, isQP);
    } else if (key === "N" && !nFirst && !nLast) {
      const segs = rawValue.split(";");
      nLast = unescapeVcardValue(segs[0] || "", isQP);
      nFirst = unescapeVcardValue(segs[1] || "", isQP);
    } else if (key === "TEL") {
      // WhatsApp vCards often carry WAID inside the TEL parameter list (e.g. TEL;waid=573001234567:+57 300...)
      const waidMatch = header.match(/waid=(\d+)/i);
      const val = unescapeVcardValue(rawValue, isQP);
      const candidate = val ? sanitizePhone(val) : waidMatch ? `+${waidMatch[1]}` : "";
      if (candidate) {
        const keyDigits = candidate.replace(/[^\d]/g, "");
        if (keyDigits && !phoneSet.has(keyDigits)) {
          phoneSet.add(keyDigits);
          phoneNumbers.push(candidate);
        }
      }
    } else if (key === "ORG" && !organization) {
      const org = unescapeVcardValue(rawValue.replace(/;+/g, ", "), isQP).replace(/^,\s*|,\s*$/g, "");
      if (org) organization = org;
    } else if (key === "EMAIL" && !email) {
      const mail = unescapeVcardValue(rawValue, isQP);
      if (mail) email = mail;
    }
  }

  const fullName =
    fn ||
    [nFirst, nLast].filter(Boolean).join(" ").trim() ||
    displayNameHint?.trim() ||
    phoneNumbers[0] ||
    "Contacto";

  let firstName = nFirst;
  let lastName: string | undefined = nLast || undefined;
  if (!firstName) {
    const tokens = fullName.split(/\s+/);
    firstName = tokens[0] || fullName;
    if (tokens.length > 1) {
      lastName = tokens.slice(1).join(" ");
    }
  }

  return {
    fullName,
    firstName,
    lastName,
    phoneNumber: phoneNumbers[0],
    phoneNumbers,
    organization,
    email,
    rawVcard: trimmed,
  };
}

/**
 * Split and parse one or more vCards contained in a single string or array of strings.
 */
export function parseVcards(input: string | Array<{ vcard: string; displayName?: string }>): ParsedVcardContact[] {
  const entries: Array<{ vcard: string; displayName?: string }> = [];

  if (typeof input === "string") {
    const blocks = input.match(/BEGIN:VCARD[\s\S]*?END:VCARD/gi);
    if (blocks && blocks.length > 0) {
      for (const b of blocks) entries.push({ vcard: b });
    } else if (input.trim()) {
      entries.push({ vcard: input });
    }
  } else {
    for (const item of input) {
      if (!item?.vcard) continue;
      const blocks = item.vcard.match(/BEGIN:VCARD[\s\S]*?END:VCARD/gi);
      if (blocks && blocks.length > 1) {
        for (const b of blocks) entries.push({ vcard: b });
      } else {
        entries.push(item);
      }
    }
  }

  const results: ParsedVcardContact[] = [];
  for (const entry of entries) {
    const parsed = parseVcard(entry.vcard, entry.displayName);
    if (parsed) results.push(parsed);
  }
  return results;
}
