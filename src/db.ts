import { DatabaseSync } from "node:sqlite";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { decodeAttributedBody } from "./attributedBody.js";
import { normalizeHandle } from "./handles.js";

/** Seconds between the Unix epoch and Apple's (2001-01-01 UTC). */
const APPLE_EPOCH = 978_307_200;

/**
 * Messages stores dates as nanoseconds since 2001 on modern macOS (seconds on old versions).
 * Those values overflow JS numbers, so convert to Unix seconds inside SQLite.
 */
const unixSeconds = (col: string) =>
  `(CASE WHEN ${col} > 1000000000000 THEN ${col} / 1000000000.0 ELSE ${col} END) + ${APPLE_EPOCH}`;

const toISO = (unix: number | null) =>
  unix && unix > APPLE_EPOCH ? new Date(unix * 1000).toISOString() : null;

export type Status = "pending" | "sent" | "delivered" | "failed";

export interface Attachment {
  id: number;
  name: string | null;
  mime_type: string | null;
  size: number;
  /** Absolute path on the Mac; null if Messages hasn't recorded one. */
  path: string | null;
  /** False while an incoming file is still downloading from iCloud. */
  downloaded: boolean;
}

export interface Chat {
  chat_id: string;
  name: string | null;
  service: string;
  is_group: boolean;
  participants: string[];
  last_message_at: string | null;
  last_message: string | null;
}

export interface Message {
  id: number;
  chat_id: string | null;
  /** "me" for messages you sent, otherwise the sender's phone or email. */
  from: string;
  /** The other person's handle in a 1:1 chat (for outgoing messages, who it went to). */
  handle: string | null;
  is_from_me: boolean;
  service: string;
  sent_at: string | null;
  text: string | null;
  attachments: Attachment[];
  /** Only for messages you sent. */
  status?: Status;
  error_code?: number;
}

interface MessageRow {
  id: number;
  text: string | null;
  attributedBody: Uint8Array | null;
  is_from_me: number;
  service: string | null;
  unix: number | null;
  has_attachments: number;
  error: number | null;
  is_sent: number | null;
  is_delivered: number | null;
  handle: string | null;
  chat_guid: string | null;
}

// Only real messages: skip tapbacks/reactions (associated_message_type != 0) and
// system rows like "named the conversation" (item_type != 0).
const REAL_MESSAGE = "m.associated_message_type = 0 AND m.item_type = 0";

const MESSAGE_SELECT = `
  SELECT m.ROWID AS id, m.text, m.attributedBody, m.is_from_me, m.service,
         ${unixSeconds("m.date")} AS unix,
         m.cache_has_attachments AS has_attachments, m.error, m.is_sent, m.is_delivered,
         h.id AS handle, c.guid AS chat_guid
  FROM message m
  LEFT JOIN handle h ON h.ROWID = m.handle_id
  LEFT JOIN chat_message_join cmj ON cmj.message_id = m.ROWID
  LEFT JOIN chat c ON c.ROWID = cmj.chat_id`;

const placeholders = (n: number) => Array(n).fill("?").join(",");
const expandHome = (p: string | null) => (p ? p.replace(/^~(?=\/)/, homedir()) : null);

export class MessagesDB {
  private db: DatabaseSync;

  constructor(path: string) {
    try {
      this.db = new DatabaseSync(path, { readOnly: true });
      this.db.exec("PRAGMA busy_timeout = 3000");
      this.db.prepare("SELECT 1 FROM message LIMIT 1").get();
    } catch (err) {
      throw new Error(
        `Can't open the Messages database at ${path}. On macOS, give the app running this ` +
          `connector (Terminal, or the node binary for a background service) Full Disk Access in ` +
          `System Settings > Privacy & Security, then restart it. (${(err as Error).message})`,
      );
    }
  }

  close(): void {
    this.db.close();
  }

  listChats(limit = 20): Chat[] {
    const rows = this.db
      .prepare(
        `SELECT c.ROWID AS rowid, c.guid, c.display_name, c.service_name, c.style,
                ${unixSeconds("MAX(cmj.message_date)")} AS last_date
         FROM chat c
         JOIN chat_message_join cmj ON cmj.chat_id = c.ROWID
         GROUP BY c.ROWID
         ORDER BY MAX(cmj.message_date) DESC
         LIMIT ?`,
      )
      .all(limit) as Array<{
      rowid: number;
      guid: string;
      display_name: string | null;
      service_name: string | null;
      style: number;
      last_date: number | null;
    }>;

    const participantsStmt = this.db.prepare(
      `SELECT h.id FROM chat_handle_join chj JOIN handle h ON h.ROWID = chj.handle_id
       WHERE chj.chat_id = ? ORDER BY h.id`,
    );
    const lastStmt = this.db.prepare(
      `${MESSAGE_SELECT} WHERE cmj.chat_id = ? AND ${REAL_MESSAGE} ORDER BY m.date DESC LIMIT 1`,
    );

    return rows.map((r) => {
      const last = lastStmt.get(r.rowid) as MessageRow | undefined;
      return {
        chat_id: r.guid,
        name: r.display_name || null,
        service: r.service_name ?? "iMessage",
        is_group: r.style === 43,
        participants: (participantsStmt.all(r.rowid) as Array<{ id: string }>).map((p) => p.id),
        last_message_at: toISO(r.last_date),
        last_message: last ? bodyOf(last) : null,
      };
    });
  }

  chatParticipants(chatId: string): string[] | null {
    if (!this.chatExists(chatId)) return null;
    return (
      this.db
        .prepare(
          `SELECT h.id FROM chat c JOIN chat_handle_join chj ON chj.chat_id = c.ROWID
           JOIN handle h ON h.ROWID = chj.handle_id WHERE c.guid = ?`,
        )
        .all(chatId) as Array<{ id: string }>
    ).map((r) => r.id);
  }

  /** Messages in one conversation, oldest first. Pass `sinceId` to get only newer messages. */
  readMessages(opts: { chatId?: string; handle?: string; limit?: number; sinceId?: number }): Message[] {
    const where: string[] = [REAL_MESSAGE];
    const params: Array<string | number> = [];

    if (opts.chatId) {
      where.push("c.guid = ?");
      params.push(opts.chatId);
    } else if (opts.handle) {
      // A person can have both an iMessage and an SMS 1:1 chat; read both.
      const chatIds = this.directChatIds(opts.handle);
      if (!chatIds.length) return [];
      where.push(`c.ROWID IN (${placeholders(chatIds.length)})`);
      params.push(...chatIds);
    }
    if (opts.sinceId) {
      where.push("m.ROWID > ?");
      params.push(opts.sinceId);
    }

    const sql = `${MESSAGE_SELECT} WHERE ${where.join(" AND ")} ORDER BY m.date DESC LIMIT ?`;
    params.push(opts.limit ?? 30);
    return this.hydrate(this.db.prepare(sql).all(...params) as unknown as MessageRow[]).reverse();
  }

  /** Every message (any chat) with id greater than `afterId`, oldest first. Drives alerts. */
  messagesAfter(afterId: number, limit = 200): Message[] {
    const rows = this.db
      .prepare(`${MESSAGE_SELECT} WHERE ${REAL_MESSAGE} AND m.ROWID > ? ORDER BY m.ROWID ASC LIMIT ?`)
      .all(afterId, limit) as unknown as MessageRow[];
    return this.hydrate(rows);
  }

  getMessage(id: number): Message | null {
    const row = this.db.prepare(`${MESSAGE_SELECT} WHERE m.ROWID = ?`).get(id) as MessageRow | undefined;
    return row ? this.hydrate([row])[0] : null;
  }

  /**
   * Case-insensitive search across message bodies, newest first. Encoded bodies can't be matched
   * in SQL (they contain NUL bytes), so this decodes and scans the most recent `scanLimit` messages.
   */
  searchMessages(query: string, limit = 20, scanLimit = 50_000): Message[] {
    const like = `%${query.replace(/[%_\\]/g, (c) => `\\${c}`)}%`;
    const stmt = this.db.prepare(
      `${MESSAGE_SELECT}
       WHERE ${REAL_MESSAGE}
         AND (m.text LIKE ? ESCAPE '\\' OR (m.text IS NULL AND m.attributedBody IS NOT NULL))
       ORDER BY m.date DESC LIMIT ?`,
    );
    const needle = query.toLowerCase();
    const hits: MessageRow[] = [];
    for (const row of stmt.iterate(like, scanLimit) as Iterable<MessageRow>) {
      if (bodyOf(row)?.toLowerCase().includes(needle)) hits.push(row);
      if (hits.length >= limit) break;
    }
    return this.hydrate(hits);
  }

  latestMessageId(): number {
    const row = this.db.prepare("SELECT MAX(ROWID) AS id FROM message").get() as { id: number | null };
    return row.id ?? 0;
  }

  getAttachment(id: number): Attachment | null {
    const row = this.db
      .prepare("SELECT ROWID AS id, filename, mime_type, transfer_name, total_bytes FROM attachment WHERE ROWID = ?")
      .get(id) as unknown as AttachmentRow | undefined;
    return row ? toAttachment(row) : null;
  }

  /** Which service ("iMessage" or "SMS") we last used with this person, or null if we've never texted. */
  lastServiceFor(handle: string): string | null {
    const ids = this.findHandleIds(handle);
    if (!ids.length) return null;
    const row = this.db
      .prepare(
        `SELECT service FROM message WHERE handle_id IN (${placeholders(ids.length)})
         AND service IS NOT NULL ORDER BY date DESC LIMIT 1`,
      )
      .get(...ids) as { service: string } | undefined;
    return row?.service ?? null;
  }

  hasHistoryWith(handle: string): boolean {
    return this.lastServiceFor(handle) !== null;
  }

  /** People you texted for the first time in the last 24 hours. */
  newRecipientsLast24h(): number {
    const since = BigInt(Math.floor(Date.now() / 1000) - 86_400 - APPLE_EPOCH) * 1_000_000_000n;
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS n FROM (
           SELECT handle_id FROM message WHERE handle_id != 0 GROUP BY handle_id
           HAVING MIN(date) >= ? AND SUM(is_from_me) > 0)`,
      )
      .get(since) as { n: number };
    return Number(row.n);
  }

  chatExists(chatId: string): boolean {
    return !!this.db.prepare("SELECT 1 FROM chat WHERE guid = ?").get(chatId);
  }

  private hydrate(rows: MessageRow[]): Message[] {
    const withFiles = rows.filter((r) => r.has_attachments).map((r) => Number(r.id));
    const files = new Map<number, Attachment[]>();
    if (withFiles.length) {
      const attRows = this.db
        .prepare(
          `SELECT maj.message_id, a.ROWID AS id, a.filename, a.mime_type, a.transfer_name, a.total_bytes
           FROM message_attachment_join maj JOIN attachment a ON a.ROWID = maj.attachment_id
           WHERE maj.message_id IN (${placeholders(withFiles.length)}) ORDER BY a.ROWID`,
        )
        .all(...withFiles) as unknown as Array<AttachmentRow & { message_id: number }>;
      for (const a of attRows) {
        const key = Number(a.message_id);
        files.set(key, [...(files.get(key) ?? []), toAttachment(a)]);
      }
    }
    return rows.map((r) => toMessage(r, files.get(Number(r.id)) ?? []));
  }

  private directChatIds(handle: string): number[] {
    const ids = this.findHandleIds(handle);
    if (!ids.length) return [];
    const rows = this.db
      .prepare(
        `SELECT DISTINCT chj.chat_id FROM chat_handle_join chj
         JOIN chat c ON c.ROWID = chj.chat_id
         WHERE c.style = 45 AND chj.handle_id IN (${placeholders(ids.length)})`,
      )
      .all(...ids) as Array<{ chat_id: number }>;
    return rows.map((r) => r.chat_id);
  }

  private findHandleIds(handle: string): number[] {
    const target = normalizeHandle(handle);
    const rows = this.db.prepare("SELECT ROWID AS rowid, id FROM handle").all() as Array<{ rowid: number; id: string }>;
    return rows.filter((r) => normalizeHandle(r.id) === target).map((r) => r.rowid);
  }
}

interface AttachmentRow {
  id: number;
  filename: string | null;
  mime_type: string | null;
  transfer_name: string | null;
  total_bytes: number | null;
}

function toAttachment(a: AttachmentRow): Attachment {
  const path = expandHome(a.filename);
  return {
    id: Number(a.id),
    name: a.transfer_name ?? path?.split("/").pop() ?? null,
    mime_type: a.mime_type,
    size: Number(a.total_bytes ?? 0),
    path,
    downloaded: !!path && existsSync(path),
  };
}

/** Attachment-only messages carry U+FFFC placeholders in their text; strip them. */
function bodyOf(r: MessageRow): string | null {
  const raw = r.text ?? decodeAttributedBody(r.attributedBody);
  const clean = raw?.replace(/\uFFFC/g, "").trim();
  return clean ? clean : null;
}

function statusOf(r: MessageRow): Status {
  if (r.error) return "failed";
  if (r.is_delivered) return "delivered";
  if (r.is_sent) return "sent";
  return "pending";
}

function toMessage(r: MessageRow, attachments: Attachment[]): Message {
  const fromMe = r.is_from_me === 1;
  const msg: Message = {
    id: Number(r.id),
    chat_id: r.chat_guid,
    from: fromMe ? "me" : (r.handle ?? "unknown"),
    handle: r.handle,
    is_from_me: fromMe,
    service: r.service ?? "iMessage",
    sent_at: toISO(r.unix),
    text: bodyOf(r),
    attachments,
  };
  if (fromMe) {
    msg.status = statusOf(r);
    if (r.error) msg.error_code = Number(r.error);
  }
  return msg;
}
