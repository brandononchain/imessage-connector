import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { copyFile, mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, extname, join } from "node:path";
import { promisify } from "node:util";
import type { Attachment } from "./db.js";

const run = promisify(execFile);

/** A file to send: a path on the Mac, a URL to download, or base64 data from the harness. */
export interface AttachmentInput {
  path?: string;
  url?: string;
  data_base64?: string;
  filename?: string;
}

const MIME: Record<string, string> = {
  ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png", ".gif": "image/gif",
  ".heic": "image/heic", ".webp": "image/webp", ".mp4": "video/mp4", ".mov": "video/quicktime",
  ".m4a": "audio/mp4", ".mp3": "audio/mpeg", ".caf": "audio/x-caf", ".pdf": "application/pdf",
  ".txt": "text/plain", ".vcf": "text/vcard", ".csv": "text/csv", ".zip": "application/zip",
};
export const mimeFor = (name: string) => MIME[extname(name).toLowerCase()] ?? "application/octet-stream";

const safeName = (name: string) => basename(name).replace(/[^\w.\- ]+/g, "_").slice(0, 120) || "file";

/**
 * Copy every input into a fresh folder under the outbox. Messages.app is sandboxed and silently
 * fails on files it can't read, so everything we send comes from one known location.
 */
export async function stageAttachments(inputs: AttachmentInput[], outboxDir: string, maxBytes: number): Promise<string[]> {
  if (!inputs.length) return [];
  const dir = join(outboxDir, randomUUID());
  await mkdir(dir, { recursive: true });
  const staged: string[] = [];

  for (const [i, input] of inputs.entries()) {
    const given = [input.path, input.url, input.data_base64].filter(Boolean).length;
    if (given !== 1) throw new Error(`Attachment ${i + 1}: give exactly one of path, url or data_base64.`);

    if (input.path) {
      const info = await stat(input.path).catch(() => null);
      if (!info?.isFile()) throw new Error(`Attachment ${i + 1}: no file at ${input.path}.`);
      if (info.size > maxBytes) throw new Error(`Attachment ${i + 1} is larger than ${maxBytes} bytes.`);
      const dest = join(dir, safeName(input.filename ?? input.path));
      await copyFile(input.path, dest);
      staged.push(dest);
    } else if (input.url) {
      const { data, name } = await download(input.url, maxBytes, i + 1);
      const dest = join(dir, safeName(input.filename ?? name));
      await writeFile(dest, data);
      staged.push(dest);
    } else {
      const data = Buffer.from(input.data_base64!, "base64");
      if (!data.length) throw new Error(`Attachment ${i + 1}: data_base64 is empty.`);
      if (data.length > maxBytes) throw new Error(`Attachment ${i + 1} is larger than ${maxBytes} bytes.`);
      if (!input.filename) throw new Error(`Attachment ${i + 1}: filename is required with data_base64 (e.g. photo.jpg).`);
      const dest = join(dir, safeName(input.filename));
      await writeFile(dest, data);
      staged.push(dest);
    }
  }
  return staged;
}

async function download(url: string, maxBytes: number, n: number): Promise<{ data: Buffer; name: string }> {
  const parsed = new URL(url);
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new Error(`Attachment ${n}: only http(s) URLs are supported.`);
  }
  const res = await fetch(parsed, { redirect: "follow", signal: AbortSignal.timeout(60_000) });
  if (!res.ok || !res.body) throw new Error(`Attachment ${n}: download failed (HTTP ${res.status}).`);
  if (Number(res.headers.get("content-length") ?? 0) > maxBytes) {
    throw new Error(`Attachment ${n} is larger than ${maxBytes} bytes.`);
  }
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of res.body as AsyncIterable<Uint8Array>) {
    size += chunk.length;
    if (size > maxBytes) throw new Error(`Attachment ${n} is larger than ${maxBytes} bytes.`);
    chunks.push(Buffer.from(chunk));
  }
  const disposition = res.headers.get("content-disposition")?.match(/filename\*?=(?:UTF-8'')?"?([^";]+)/i)?.[1];
  let name = disposition ? decodeURIComponent(disposition) : basename(parsed.pathname) || "download";
  if (!extname(name)) {
    const type = res.headers.get("content-type")?.split(";")[0];
    const ext = Object.entries(MIME).find(([, m]) => m === type)?.[0];
    if (ext) name += ext;
  }
  return { data: Buffer.concat(chunks), name };
}

/** Delete staged folders older than a day. Messages copies files when it sends, but needs them until then. */
export async function cleanOutbox(outboxDir: string, maxAgeMs = 86_400_000): Promise<void> {
  const entries = await readdir(outboxDir, { withFileTypes: true }).catch(() => []);
  for (const e of entries) {
    const p = join(outboxDir, e.name);
    const info = await stat(p).catch(() => null);
    if (info && Date.now() - info.mtimeMs > maxAgeMs) await rm(p, { recursive: true, force: true });
  }
}

/**
 * Read a received attachment for the bot. iPhone photos are HEIC, which most models can't view,
 * so on macOS they're converted to JPEG with the built-in `sips` tool.
 */
export async function loadAttachment(att: Attachment): Promise<{ data: Buffer; mimeType: string; name: string }> {
  if (!att.path || !att.downloaded) {
    throw new Error(`Attachment ${att.id} isn't on this Mac yet (it may still be downloading from iCloud). Try again shortly.`);
  }
  const name = att.name ?? basename(att.path);
  const mimeType = att.mime_type ?? mimeFor(name);
  const isHeic = /heic|heif/i.test(mimeType) || /\.hei[cf]$/i.test(name);
  if (isHeic && process.platform === "darwin") {
    const out = join(tmpdir(), `${randomUUID()}.jpg`);
    try {
      await run("sips", ["-s", "format", "jpeg", att.path, "--out", out], { timeout: 30_000 });
      return { data: await readFile(out), mimeType: "image/jpeg", name: name.replace(/\.hei[cf]$/i, ".jpg") };
    } catch {
      // Fall through and return the original HEIC.
    } finally {
      await rm(out, { force: true });
    }
  }
  return { data: await readFile(att.path), mimeType, name };
}
