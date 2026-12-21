import { homedir } from "node:os";
import { join } from "node:path";

/** All settings come from environment variables, so the harness can configure the connector per bot. */
export interface Config {
  dbPath: string;
  readOnly: boolean;
  /** If set, the bot may only text these handles. Leave unset to allow any number, including new ones. */
  allowedRecipients: string[] | null;
  /** Cap on first-time recipients per rolling 24h (0 = no cap). Protects the Apple ID from spam flags. */
  maxNewRecipientsPerDay: number;
  /** How long to wait for Messages to confirm a send before reporting "pending". */
  deliveryTimeoutMs: number;
  /** Outgoing files are staged here; Messages can only send files from locations it can read. */
  outboxDir: string;
  maxAttachmentBytes: number;
  /** Largest attachment returned inline by get_attachment; bigger files use GET /attachments/:id. */
  maxInlineBytes: number;
  webhook: { url: string | null; secret: string | null; includeFromMe: boolean };
  http: { host: string; port: number; token: string | null };
}

function list(value: string | undefined): string[] | null {
  const items = (value ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  return items.length ? items : null;
}
const flag = (v: string | undefined) => v === "1" || v === "true";
const num = (v: string | undefined, fallback: number) => (v !== undefined && v !== "" ? Number(v) : fallback);

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  return {
    dbPath: env.IMESSAGE_DB_PATH ?? join(homedir(), "Library", "Messages", "chat.db"),
    readOnly: flag(env.IMESSAGE_READ_ONLY),
    allowedRecipients: list(env.IMESSAGE_ALLOWED_RECIPIENTS),
    maxNewRecipientsPerDay: num(env.IMESSAGE_MAX_NEW_RECIPIENTS_PER_DAY, 100),
    deliveryTimeoutMs: num(env.IMESSAGE_DELIVERY_TIMEOUT_MS, 15_000),
    outboxDir: env.IMESSAGE_OUTBOX_DIR ?? join(homedir(), "Pictures", "imessage-connector-outbox"),
    maxAttachmentBytes: num(env.IMESSAGE_MAX_ATTACHMENT_BYTES, 100 * 1024 * 1024),
    maxInlineBytes: num(env.IMESSAGE_MAX_INLINE_BYTES, 8 * 1024 * 1024),
    webhook: {
      url: env.IMESSAGE_WEBHOOK_URL || null,
      secret: env.IMESSAGE_WEBHOOK_SECRET || null,
      includeFromMe: flag(env.IMESSAGE_WEBHOOK_INCLUDE_FROM_ME),
    },
    http: {
      host: env.IMESSAGE_HTTP_HOST ?? "127.0.0.1",
      port: num(env.IMESSAGE_HTTP_PORT, 8787),
      token: env.IMESSAGE_HTTP_TOKEN || null,
    },
  };
}
