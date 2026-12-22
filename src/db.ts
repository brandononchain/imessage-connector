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

const toISO = (unix: number | null) => (unix && unix > APPLE_EPOCH ? new Date(unix * 1000).toISOString() : null);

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

export interface Reaction {
  type: "love" | "like" | "dislike" | "laugh" | "emphasize" | "question" | "emoji";
  emoji?: string;
  from: string;
}

export interface Chat {
  chat_id: string;
  /** The chat's own name, or the participants' contact names. */
  title: string;
  name: string | null;
  service: string;
  is_group: boolean;
  participants: string[];
  participant_names: Array<string | null>;
  last_message_at: string | null;
  last_message: string | null;
}

export interface Message {
  id: number;
  guid: string | null;
  chat_id: string | null;
  /** "me" for messages you sent, otherwise the sender's phone or email. */
  from: string;
  /** The other person's handle in a 1:1 chat (for outgoing messages, who it went to). */
  handle: string | null;
  /** Name from the Mac's Contacts for `handle`, if any. */
  contact_name: string | null;
  is_from_me: boolean;
  service: string;
  sent_at: string | null;
  text: string | null;
  attachments: Attachment[];
  reactions: Reaction[];
  /** Id of the message this one replies to, in a threaded reply. */
  reply_to_id?: number;
  edited?: boolean;
  /** The sender unsent it; the text is gone. */
  unsent?: boolean;
  /** Only for messages you sent. */
  status?: Status;
  error_code?: number;
  /** When the recipient read it (iMessage, if they share read receipts). */
  read_at?: string | null;
}

interface MessageRow {
  id: number;
  guid: string | null;
  text: string | null;
  attributedBody: Uint8Array | null;
  is_from_me: number;
  service: string | null;
  unix: number | null;
  read_unix: number | null;
  edited_unix: number | null;
  retracted_unix: number | null;
  thread_guid: string | null;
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

const REACTIONS: Record<number, Reaction["type"]> = {
  0: "love", 1: "like", 2: "dislike", 3: "laugh", 4: "emphasize", 5: "question", 6: "emoji",
};

const placeholders = (n: number) => Array(n).fill("?").join(",");
const expandHome = (p: string | null) => (p ? p.replace(/^~(?=\/)/, homedir()) : null);

export interface MessagesDBOptions {
  /** Resolve a handle to a contact name. */
  names?: (handle: string) => string | null;
}

export class MessagesDB {
  private db: DatabaseSync;
  private names: (handle: string) => string | null;
  private select: string;
  private hasColumn: (c: string) => boolean;
  private handleCache: { key: string; map: Map<string, number[]> } = { key: "", map: new Map() };

  constructor(path: string, opts: MessagesDBOptions = {}) {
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
    this.names = opts.names ?? (() => null);

    // Newer macOS versions add columns (edits, unsends, threads). Use them only where they exist.
    const cols = new Set((this.db.prepare("PRAGMA table_info(message)").all() as Array<{ name: string }>).map((c) => c.name));
    this.hasColumn = (c) => cols.has(c);
    const opt = (col: string, expr: string, alias: string) => `${cols.has(col) ? expr : "NULL"} AS ${alias}`;
    this.select = `
      SELECT m.ROWID AS id, m.guid, m.text, m.attributedBody, m.is_from_me, m.service,
             ${unixSeconds("m.date")} AS unix,
             ${opt("date_read", `CASE WHEN m.date_read > 0 THEN ${unixSeconds("m.date_read")} END`, "read_unix")},
             ${opt("date_edited", `CASE WHEN m.date_edited > 0 THEN ${unixSeconds("m.date_edited")} END`, "edited_unix")},
             ${opt("date_retracted", `CASE WHEN m.date_retracted > 0 THEN ${unixSeconds("m.date_retracted")} END`, "retracted_unix")},
             ${opt("thread_originator_guid", "m.thread_originator_guid", "thread_guid")},
             m.cache_has_attachments AS has_attachments, m.error, m.is_sent, m.is_delivered,
             h.id AS handle, c.guid AS chat_guid
      FROM message m
      LEFT JOIN handle h ON h.ROWID = m.handle_id
      LEFT JOIN chat_message_join cmj ON cmj.message_id = m.ROWID
      LEFT JOIN chat c ON c.ROWID = cmj.chat_id`;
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
    const lastStmt = this.db.prepare(`${this.select} WHERE cmj.chat_id = ? AND ${REAL_MESSAGE} ORDER BY m.date DESC LIMIT 1`);

    return rows.map((r) => {
      const last = lastStmt.get(r.rowid) as MessageRow | undefined;
      const participants = (participantsStmt.all(r.rowid) as Array<{ id: string }>).map((p) => p.id);
      const participantNames = participants.map((p) => this.names(p));
      return {
        chat_id: r.guid,
        title: r.display_name || participants.map((p, i) => participantNames[i] ?? p).join(", ") || r.guid,
        name: r.display_name || null,
        service: r.service_name ?? "iMessage",
        is_group: r.style === 43,
        participants,
        participant_names: participantNames,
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

  isGroupChat(chatId: string): boolean {
    const row = this.db.prepare("SELECT style FROM chat WHERE guid = ?").get(chatId) as { style: number } | undefined;
    return row?.style === 43;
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

    const sql = `${this.select} WHERE ${where.join(" AND ")} ORDER BY m.date DESC LIMIT ?`;
    params.push(opts.limit ?? 30);
    return this.hydrate(this.db.prepare(sql).all(...params) as unknown as MessageRow[]).reverse();
  }

  /** Every message (any chat) with id greater than `afterId`, oldest first. Drives alerts. */
  messagesAfter(afterId: number, limit = 200): Message[] {
    const rows = this.db
      .prepare(`${this.select} WHERE ${REAL_MESSAGE} AND m.ROWID > ? ORDER BY m.ROWID ASC LIMIT ?`)
      .all(afterId, limit) as unknown as MessageRow[];
    return this.hydrate(rows);
  }

  getMessage(id: number): Message | null {
    return this.getMessages([id])[0] ?? null;
  }

  /** Messages by id, in the order given. */
  getMessages(ids: number[]): Message[] {
    if (!ids.length) return [];
    const rows = this.db
      .prepare(`${this.select} WHERE m.ROWID IN (${placeholders(ids.length)})`)
      .all(...ids) as unknown as MessageRow[];
    const byId = new Map(this.hydrate(rows).map((m) => [m.id, m]));
    return ids.map((id) => byId.get(id)).filter((m): m is Message => !!m);
  }

  /** Lightweight id + text pairs, for building the search index. */
  bodiesAfter(afterId: number, limit = 2000): Array<{ id: number; body: string | null }> {
    const rows = this.db
      .prepare(`SELECT m.ROWID AS id, m.text, m.attributedBody FROM message m WHERE ${REAL_MESSAGE} AND m.ROWID > ? ORDER BY m.ROWID LIMIT ?`)
      .all(afterId, limit) as unknown as MessageRow[];
    return rows.map((r) => ({ id: Number(r.id), body: bodyOf(r) }));
  }

  /**
   * Case-insensitive search by scanning recent messages. Used until the full-text index has
   * caught up. Encoded bodies can't be matched in SQL (they contain NUL bytes), so this decodes them.
   */
  scanSearch(query: string, limit = 20, scanLimit = 50_000): Message[] {
    const like = `%${query.replace(/[%_\\]/g, (c) => `\\${c}`)}%`;
    const stmt = this.db.prepare(
      `${this.select}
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
    if (!rows.length) return [];
    const ids = rows.map((r) => Number(r.id));

    // Attachments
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

    const guids = rows.map((r) => r.guid).filter((g): g is string => !!g);
    const reactions = this.reactionsFor(guids);

    // Threaded replies: map the originator guid back to a message id.
    const threadGuids = [...new Set(rows.map((r) => r.thread_guid).filter((g): g is string => !!g))];
    const guidToId = new Map<string, number>();
    if (threadGuids.length) {
      const found = this.db
        .prepare(`SELECT ROWID AS id, guid FROM message WHERE guid IN (${placeholders(threadGuids.length)})`)
        .all(...threadGuids) as Array<{ id: number; guid: string }>;
      for (const f of found) guidToId.set(f.guid, Number(f.id));
    }

    return rows.map((r, i) =>
      toMessage(r, {
        attachments: files.get(ids[i]) ?? [],
        reactions: (r.guid && reactions.get(r.guid)) || [],
        replyToId: r.thread_guid ? guidToId.get(r.thread_guid) : undefined,
        contactName: r.handle ? this.names(r.handle) : null,
      }),
    );
  }

  /** Current tapbacks on each message, with later removals applied. */
  private reactionsFor(guids: string[]): Map<string, Reaction[]> {
    const out = new Map<string, Reaction[]>();
    if (!guids.length || !this.hasColumn("associated_message_guid")) return out;
    const emojiCol = this.hasColumn("associated_message_emoji") ? "m.associated_message_emoji" : "NULL";
    // associated_message_guid looks like "p:0/<guid>" or "bp:<guid>".
    const target = `CASE WHEN instr(m.associated_message_guid, '/') > 0
        THEN substr(m.associated_message_guid, instr(m.associated_message_guid, '/') + 1)
        WHEN m.associated_message_guid LIKE 'bp:%' THEN substr(m.associated_message_guid, 4)
        ELSE m.associated_message_guid END`;
    const rows = this.db
      .prepare(
        `SELECT ${target} AS target, m.associated_message_type AS kind, m.is_from_me, h.id AS handle, ${emojiCol} AS emoji
         FROM message m LEFT JOIN handle h ON h.ROWID = m.handle_id
         WHERE m.associated_message_type BETWEEN 2000 AND 3006 AND ${target} IN (${placeholders(guids.length)})
         ORDER BY m.date`,
      )
      .all(...guids) as Array<{ target: string; kind: number; is_from_me: number; handle: string | null; emoji: string | null }>;

    for (const r of rows) {
      const from = r.is_from_me ? "me" : (r.handle ?? "unknown");
      const type = REACTIONS[r.kind % 1000];
      if (!type) continue;
      const list = (out.get(r.target) ?? []).filter((x) => !(x.from === from && x.type === type && (type !== "emoji" || x.emoji === (r.emoji ?? undefined))));
      if (r.kind < 3000) list.push(type === "emoji" && r.emoji ? { type, emoji: r.emoji, from } : { type, from });
      out.set(r.target, list);
    }
    return out;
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

  /** Handle lookups use an in-memory index, rebuilt only when the handle table changes. */
  private findHandleIds(handle: string): number[] {
    const stamp = this.db.prepare("SELECT COUNT(*) AS n, MAX(ROWID) AS max FROM handle").get() as { n: number; max: number | null };
    const key = `${stamp.n}:${stamp.max}`;
    if (key !== this.handleCache.key) {
      const map = new Map<string, number[]>();
      for (const r of this.db.prepare("SELECT ROWID AS rowid, id FROM handle").all() as Array<{ rowid: number; id: string }>) {
        const k = normalizeHandle(r.id);
        map.set(k, [...(map.get(k) ?? []), Number(r.rowid)]);
      }
      this.handleCache = { key, map };
    }
    return this.handleCache.map.get(normalizeHandle(handle)) ?? [];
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
function bodyOf(r: Pick<MessageRow, "text" | "attributedBody">): string | null {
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

function toMessage(
  r: MessageRow,
  extra: { attachments: Attachment[]; reactions: Reaction[]; replyToId?: number; contactName: string | null },
): Message {
  const fromMe = r.is_from_me === 1;
  const unsent = !!r.retracted_unix;
  const msg: Message = {
    id: Number(r.id),
    guid: r.guid,
    chat_id: r.chat_guid,
    from: fromMe ? "me" : (r.handle ?? "unknown"),
    handle: r.handle,
    contact_name: extra.contactName,
    is_from_me: fromMe,
    service: r.service ?? "iMessage",
    sent_at: toISO(r.unix),
    text: unsent ? null : bodyOf(r),
    attachments: extra.attachments,
    reactions: extra.reactions,
  };
  if (extra.replyToId) msg.reply_to_id = extra.replyToId;
  if (r.edited_unix) msg.edited = true;
  if (unsent) msg.unsent = true;
  if (fromMe) {
    msg.status = statusOf(r);
    if (r.error) msg.error_code = Number(r.error);
    msg.read_at = toISO(r.read_unix);
  }
  return msg;
}
