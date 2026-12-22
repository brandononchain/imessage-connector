import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, extname, join } from "node:path";
import { promisify } from "node:util";
import type { Config } from "./config.js";
import type { Attachment } from "./db.js";

const run = promisify(execFile);
const AUDIO_EXT = new Set([".caf", ".m4a", ".mp3", ".wav", ".aac", ".amr", ".mp4", ".ogg", ".webm"]);

export const isAudio = (a: Attachment) =>
  /^audio\//.test(a.mime_type ?? "") || AUDIO_EXT.has(extname(a.name ?? a.path ?? "").toLowerCase());

/**
 * Transcribe a voice message with any OpenAI-compatible speech-to-text endpoint
 * (OpenAI, Groq, a local whisper.cpp server…). iPhone voice notes are .caf, which most APIs
 * reject, so on macOS they're converted to .m4a with the built-in `afconvert` first.
 */
export async function transcribe(att: Attachment, cfg: Config["transcribe"]): Promise<string> {
  if (!cfg.url) {
    throw new Error(
      "Voice transcription isn't set up. Set IMESSAGE_TRANSCRIBE_URL (e.g. https://api.openai.com/v1/audio/transcriptions) " +
        "and IMESSAGE_TRANSCRIBE_API_KEY.",
    );
  }
  if (!isAudio(att)) throw new Error(`Attachment ${att.id} isn't audio (${att.mime_type ?? att.name}).`);
  if (!att.path || !att.downloaded) throw new Error(`Attachment ${att.id} isn't on this Mac yet. Try again shortly.`);

  let file = att.path;
  let converted: string | null = null;
  if (/\.(caf|amr)$/i.test(file) && process.platform === "darwin") {
    converted = join(tmpdir(), `${randomUUID()}.m4a`);
    await run("afconvert", ["-f", "m4af", "-d", "aac", file, converted], { timeout: 60_000 });
    file = converted;
  }
  try {
    const form = new FormData();
    form.append("file", new Blob([await readFile(file)]), basename(file));
    form.append("model", cfg.model);
    const res = await fetch(cfg.url, {
      method: "POST",
      headers: cfg.apiKey ? { authorization: `Bearer ${cfg.apiKey}` } : {},
      body: form,
      signal: AbortSignal.timeout(120_000),
    });
    const body = await res.text();
    if (!res.ok) throw new Error(`Transcription failed (HTTP ${res.status}): ${body.slice(0, 300)}`);
    try {
      return String(JSON.parse(body).text ?? "").trim();
    } catch {
      return body.trim(); // some servers return plain text
    }
  } finally {
    if (converted) await rm(converted, { force: true });
  }
}
