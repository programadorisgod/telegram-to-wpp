import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

/** Telegram Bot API hard limit for video stickers (.webm VP9). */
export const MAX_TELEGRAM_VIDEO_STICKER_BYTES = 256 * 1024;

const FFMPEG_TIMEOUT_MS = 20_000;
const FFMPEG_MAX_BUFFER = 4 * 1024 * 1024;

/**
 * Inspect a RIFF/WebP buffer and return true if it contains animation metadata
 * (`VP8X` animation bit `0x02` or an `ANIM` chunk).
 */
export function isAnimatedWebp(buffer: Buffer): boolean {
  if (buffer.length < 16) return false;
  if (buffer.toString("ascii", 0, 4) !== "RIFF") return false;
  if (buffer.toString("ascii", 8, 12) !== "WEBP") return false;

  let offset = 12;
  while (offset + 8 <= buffer.length) {
    const chunkId = buffer.toString("ascii", offset, offset + 4);
    const chunkSize = buffer.readUInt32LE(offset + 4);
    const dataStart = offset + 8;

    if (chunkId === "ANIM") {
      return true;
    }

    if (chunkId === "VP8X" && chunkSize >= 1 && dataStart < buffer.length) {
      const flags = buffer[dataStart];
      if ((flags & 0x02) !== 0) {
        return true;
      }
    }

    // Chunks are padded to an even byte boundary.
    const nextOffset = dataStart + chunkSize + (chunkSize % 2);
    if (nextOffset <= offset) break;
    offset = nextOffset;
  }

  return false;
}

async function withTempDir<T>(prefix: string, fn: (tmpDir: string) => Promise<T>): Promise<T> {
  const tmpDir = path.join(os.tmpdir(), `${prefix}-${crypto.randomBytes(6).toString("hex")}`);
  await fs.mkdir(tmpDir, { recursive: true });
  try {
    return await fn(tmpDir);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * Convert an animated WebP buffer (WhatsApp sticker) into a Telegram-compliant
 * video sticker: WebM (VP9), alpha preserved (`yuva420p`), max side 512px,
 * max 3 seconds, no audio, <= 256 KB.
 */
export async function convertAnimatedWebpToWebm(input: Buffer): Promise<Buffer> {
  return withTempDir("tg-sticker-webm", async (tmpDir) => {
    const inputPath = path.join(tmpDir, "in.webp");
    const outputPath = path.join(tmpDir, "out.webm");
    await fs.writeFile(inputPath, input);

    const profiles: ReadonlyArray<{ fps: number; crf: number }> = [
      { fps: 20, crf: 32 },
      { fps: 15, crf: 40 },
      { fps: 12, crf: 48 },
    ];

    let lastSize = 0;
    for (const { fps, crf } of profiles) {
      await execFileAsync(
        "ffmpeg",
        [
          "-y",
          "-hide_banner",
          "-loglevel", "error",
          "-i", inputPath,
          "-vf", `scale='if(gte(iw,ih),512,-2)':'if(gte(iw,ih),-2,512)',fps=${fps}`,
          "-c:v", "libvpx-vp9",
          "-pix_fmt", "yuva420p",
          "-auto-alt-ref", "0",
          "-row-mt", "1",
          "-b:v", "0",
          "-crf", String(crf),
          "-an",
          "-t", "3",
          outputPath,
        ],
        { timeout: FFMPEG_TIMEOUT_MS, maxBuffer: FFMPEG_MAX_BUFFER },
      );

      const outBuf = await fs.readFile(outputPath);
      lastSize = outBuf.length;
      if (outBuf.length > 0 && outBuf.length <= MAX_TELEGRAM_VIDEO_STICKER_BYTES) {
        return outBuf;
      }
    }

    throw new Error(
      `Converted WebM sticker exceeds Telegram 256 KB limit (last size: ${lastSize} bytes)`,
    );
  });
}

/**
 * Fallback converter: animated WebP -> MP4 (H.264, no audio) for Telegram `sendAnimation` (GIF).
 */
export async function convertAnimatedWebpToMp4(input: Buffer): Promise<Buffer> {
  return withTempDir("tg-sticker-mp4", async (tmpDir) => {
    const inputPath = path.join(tmpDir, "in.webp");
    const outputPath = path.join(tmpDir, "out.mp4");
    await fs.writeFile(inputPath, input);

    await execFileAsync(
      "ffmpeg",
      [
        "-y",
        "-hide_banner",
        "-loglevel", "error",
        "-i", inputPath,
        "-vf", "scale='if(gte(iw,ih),512,-2)':'if(gte(iw,ih),-2,512)',format=yuv420p",
        "-c:v", "libx264",
        "-preset", "fast",
        "-crf", "26",
        "-movflags", "+faststart",
        "-an",
        "-t", "10",
        outputPath,
      ],
      { timeout: FFMPEG_TIMEOUT_MS, maxBuffer: FFMPEG_MAX_BUFFER },
    );

    const outBuf = await fs.readFile(outputPath);
    if (outBuf.length === 0) {
      throw new Error("Converted MP4 animation is empty");
    }
    return outBuf;
  });
}
