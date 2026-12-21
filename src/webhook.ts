import { createHmac } from "node:crypto";
import type { Config } from "./config.js";
import type { Message } from "./db.js";
import type { Watcher } from "./watcher.js";

/** HMAC-SHA256 of the raw body, hex, sent as `X-iMessage-Signature: sha256=<hex>`. */
export const sign = (secret: string, body: string) => `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;

/** POST each new message to IMESSAGE_WEBHOOK_URL, retrying a few times on failure. */
export function startWebhook(watcher: Watcher, config: Config): void {
  const { url, secret, includeFromMe } = config.webhook;
  if (!url) return;

  watcher.on("message", (m: Message) => {
    if (m.is_from_me && !includeFromMe) return;
    void post(url, secret, { type: "message.received", message: m });
  });
  console.error(`[webhook] posting new messages to ${url}`);
}

async function post(url: string, secret: string | null, payload: { type: string; message: Message }) {
  const body = JSON.stringify(payload);
  const headers: Record<string, string> = {
    "content-type": "application/json",
    "x-imessage-event-id": String(payload.message.id),
  };
  if (secret) headers["x-imessage-signature"] = sign(secret, body);

  for (const delay of [0, 1000, 4000, 15000]) {
    if (delay) await new Promise((r) => setTimeout(r, delay));
    try {
      const res = await fetch(url, { method: "POST", headers, body, signal: AbortSignal.timeout(10_000) });
      if (res.ok) return;
      if (res.status >= 400 && res.status < 500 && res.status !== 429) break; // receiver rejected it; don't retry
    } catch {
      // network error: retry
    }
  }
  console.error(`[webhook] gave up delivering message ${payload.message.id}`);
}
