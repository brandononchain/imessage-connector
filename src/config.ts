import { homedir } from "node:os";
import { join } from "node:path";
import { normalizeHandle } from "./handles.js";

export type ApprovalRule = "all" | "new_recipients" | "groups" | "attachments";
const RULES: ApprovalRule[] = ["all", "new_recipients", "groups", "attachments"];

/** All settings come from environment variables, so each bot can be configured on its own. */
export interface Config {
  dbPath: string;
  /** Where the connector keeps its own data: send queue, opt-outs, audit log, search index. */
  stateDir: string;
  contactsDir: string;
  readOnly: boolean;
  /** If set, the bot may only text these handles. Leave unset to allow any number, including new ones. */
  allowedRecipients: string[] | null;
  /** Cap on first-time recipients per rolling 24h (0 = no cap). Protects the Apple ID from spam flags. */
  maxNewRecipientsPerDay: number;
  /** How long a waiting send blocks for Messages to confirm before returning "pending". */
  deliveryTimeoutMs: number;
  outboxDir: string;
  maxAttachmentBytes: number;
  maxInlineBytes: number;

  /** Your own phone or email. Approval requests and control commands go through this conversation. */
  ownerHandle: string | null;
  /** Which sends need your OK before they go out. */
  requireApproval: ApprovalRule[];
  approvalTimeoutHours: number;

  /** Minimum gap between any two sends. */
  minSendIntervalMs: number;
  /** Average gap between texts to first-time recipients (±30% jitter). */
  newRecipientIntervalSec: number;
  /** First-time texts are held outside these hours, e.g. "21:00-08:00". null = off. */
  quietHours: { start: number; end: number } | null;
  timezone: string;
  /** Optional one-time reply when someone opts out. Empty = no reply. */
  optOutReply: string | null;

  transcribe: { url: string | null; apiKey: string | null; model: string };
  webhook: { url: string | null; secret: string | null; includeFromMe: boolean };
  http: { host: string; port: number; token: string | null; adminToken: string | null };
  /** Screen, click, and type on the same connector. Off until MAC_SCREEN_CONTROL=1. */
  screen: { enabled: boolean; helper: string | null };
}

function list(value: string | undefined): string[] | null {
  const items = (value ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  return items.length ? items : null;
}
const flag = (v: string | undefined) => v === "1" || v === "true";
const num = (v: string | undefined, fallback: number) => (v !== undefined && v !== "" ? Number(v) : fallback);

/** "21:00-08:00" → minutes of the day. "off" or "" → null. */
export function parseQuietHours(value: string | undefined): Config["quietHours"] {
  const v = (value ?? "21:00-08:00").trim().toLowerCase();
  if (!v || v === "off" || v === "none") return null;
  const m = v.match(/^(\d{1,2}):?(\d{2})?\s*-\s*(\d{1,2}):?(\d{2})?$/);
  if (!m) throw new Error(`IMESSAGE_QUIET_HOURS must look like 21:00-08:00 (got "${value}").`);
  const start = Number(m[1]) * 60 + Number(m[2] ?? 0);
  const end = Number(m[3]) * 60 + Number(m[4] ?? 0);
  if (start >= 1440 || end >= 1440) throw new Error(`IMESSAGE_QUIET_HOURS has an invalid time: "${value}".`);
  return { start, end };
}

function parseRules(value: string | undefined, hasOwner: boolean): ApprovalRule[] {
  // With an owner set, the safe default is to approve first-time and group texts.
  if (value === undefined) return hasOwner ? ["new_recipients", "groups"] : [];
  const items = list(value) ?? [];
  if (items.length === 1 && items[0] === "none") return [];
  for (const r of items) {
    if (!RULES.includes(r as ApprovalRule)) {
      throw new Error(`IMESSAGE_REQUIRE_APPROVAL: unknown rule "${r}". Use any of ${RULES.join(", ")}, or none.`);
    }
  }
  return items as ApprovalRule[];
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const home = homedir();
  const owner = env.IMESSAGE_OWNER_HANDLE ? normalizeHandle(env.IMESSAGE_OWNER_HANDLE) : null;
  return {
    dbPath: env.IMESSAGE_DB_PATH ?? join(home, "Library", "Messages", "chat.db"),
    stateDir: env.IMESSAGE_STATE_DIR ?? join(home, ".imessage-connector"),
    contactsDir: env.IMESSAGE_CONTACTS_DIR ?? join(home, "Library", "Application Support", "AddressBook"),
    readOnly: flag(env.IMESSAGE_READ_ONLY),
    allowedRecipients: list(env.IMESSAGE_ALLOWED_RECIPIENTS),
    maxNewRecipientsPerDay: num(env.IMESSAGE_MAX_NEW_RECIPIENTS_PER_DAY, 100),
    deliveryTimeoutMs: num(env.IMESSAGE_DELIVERY_TIMEOUT_MS, 15_000),
    outboxDir: env.IMESSAGE_OUTBOX_DIR ?? join(home, "Pictures", "imessage-connector-outbox"),
    maxAttachmentBytes: num(env.IMESSAGE_MAX_ATTACHMENT_BYTES, 100 * 1024 * 1024),
    maxInlineBytes: num(env.IMESSAGE_MAX_INLINE_BYTES, 8 * 1024 * 1024),

    ownerHandle: owner,
    requireApproval: parseRules(env.IMESSAGE_REQUIRE_APPROVAL, !!owner),
    approvalTimeoutHours: num(env.IMESSAGE_APPROVAL_TIMEOUT_HOURS, 24),

    minSendIntervalMs: num(env.IMESSAGE_MIN_SEND_INTERVAL_MS, 1000),
    newRecipientIntervalSec: num(env.IMESSAGE_NEW_RECIPIENT_INTERVAL_SEC, 30),
    quietHours: parseQuietHours(env.IMESSAGE_QUIET_HOURS),
    timezone: env.IMESSAGE_TIMEZONE || Intl.DateTimeFormat().resolvedOptions().timeZone,
    optOutReply: env.IMESSAGE_OPT_OUT_REPLY || null,

    transcribe: {
      url: env.IMESSAGE_TRANSCRIBE_URL || null,
      apiKey: env.IMESSAGE_TRANSCRIBE_API_KEY || null,
      model: env.IMESSAGE_TRANSCRIBE_MODEL || "whisper-1",
    },
    webhook: {
      url: env.IMESSAGE_WEBHOOK_URL || null,
      secret: env.IMESSAGE_WEBHOOK_SECRET || null,
      includeFromMe: flag(env.IMESSAGE_WEBHOOK_INCLUDE_FROM_ME),
    },
    http: {
      host: env.IMESSAGE_HTTP_HOST ?? "127.0.0.1",
      port: num(env.IMESSAGE_HTTP_PORT, 8787),
      token: env.IMESSAGE_HTTP_TOKEN || null,
      adminToken: env.IMESSAGE_ADMIN_TOKEN || null,
    },
    screen: {
      // MAC_SCREEN_TOKEN still turns this on, so an earlier setup keeps working.
      enabled: flag(env.MAC_SCREEN_CONTROL) || !!env.MAC_SCREEN_TOKEN,
      helper: env.MAC_SCREEN_HELPER || null,
    },
  };
}
