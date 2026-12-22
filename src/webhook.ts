import { createHmac } from "node:crypto";
import type { EventEmitter } from "node:events";
import type { Config } from "./config.js";
import type { BusEvent } from "./runtime.js";

/** HMAC-SHA256 of the raw body, hex, sent as `X-iMessage-Signature: sha256=<hex>`. */
export const sign = (secret: string, body: string) => `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;

const eventId = (e: BusEvent) =>
  e.type === "message.received" || e.type === "message.sent"
    ? String(e.message.id)
    : e.type === "send.updated"
      ? `send:${e.send.request_id}:${e.send.status}`
      : `${e.type}:${"handle" in e ? e.handle : ""}:${Date.now()}`;

/**
 * POST events to IMESSAGE_WEBHOOK_URL, retrying on failure: new texts (message.received),
 * queue changes (send.updated), opt-outs (opt_out / opt_in) and pause/resume.
 */
export function startWebhook(bus: EventEmitter, config: Config): void {
  const { url, secret, includeFromMe } = config.webhook;
  if (!url) return;
  bus.on("event", (e: BusEvent) => {
    if (e.type === "message.sent" && !includeFromMe) return;
    void post(url, secret, e);
  });
  console.error(`[webhook] posting events to ${url}`);
}

async function post(url: string, secret: string | null, payload: BusEvent) {
  const body = JSON.stringify(payload);
  const headers: Record<string, string> = {
    "content-type": "application/json",
    "x-imessage-event": payload.type,
    "x-imessage-event-id": eventId(payload),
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
  console.error(`[webhook] gave up delivering ${payload.type} ${eventId(payload)}`);
}
