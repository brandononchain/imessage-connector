import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { join } from "node:path";

export type SendStatus =
  | "awaiting_approval"
  | "scheduled"
  | "queued"
  | "sending"
  | "delivered"
  | "sent"
  | "pending"
  | "failed"
  | "rejected"
  | "expired"
  | "cancelled";

export const OPEN_STATUSES: SendStatus[] = ["awaiting_approval", "scheduled", "queued", "sending"];
const TERMINAL: SendStatus[] = ["delivered", "sent", "pending", "failed", "rejected", "expired", "cancelled"];
export const isTerminal = (s: SendStatus) => TERMINAL.includes(s);

/** What the queue stores for each send; attachments are already staged to local paths. */
export interface QueuedRequest {
  to?: string;
  chat_id?: string;
  text: string;
  service: "auto" | "iMessage" | "SMS";
  files: string[];
  new_recipient: boolean;
  recipient_name?: string | null;
}

export interface OutboxItem {
  id: string;
  status: SendStatus;
  created_at: string;
  updated_at: string;
  send_after: string | null;
  request: QueuedRequest;
  approval_reasons: string[];
  approval_code: string | null;
  result: unknown;
  error: string | null;
}

export interface AuditEntry {
  id: number;
  at: string;
  event: string;
  handle: string | null;
  request_id: string | null;
  detail: unknown;
}

interface OutboxRow {
  id: string;
  status: SendStatus;
  created_at: number;
  updated_at: number;
  send_after: number | null;
  request: string;
  reasons: string | null;
  approval_code: string | null;
  result: string | null;
  error: string | null;
}

const iso = (ms: number | null) => (ms ? new Date(ms).toISOString() : null);

/**
 * The connector's own writable database (Messages' chat.db is only ever read).
 * Holds the send queue, opt-outs, the audit log, cached transcripts and the search index.
 */
export class StateStore {
  readonly db: DatabaseSync;

  constructor(dir: string) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(join(dir, "state.db"));
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 3000;
      CREATE TABLE IF NOT EXISTS outbox (
        id TEXT PRIMARY KEY, status TEXT NOT NULL, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
        send_after INTEGER, request TEXT NOT NULL, reasons TEXT, approval_code TEXT, result TEXT, error TEXT);
      CREATE INDEX IF NOT EXISTS outbox_status ON outbox(status, send_after);
      CREATE TABLE IF NOT EXISTS opt_outs (handle TEXT PRIMARY KEY, at INTEGER NOT NULL, source TEXT, keyword TEXT);
      CREATE TABLE IF NOT EXISTS audit (
        id INTEGER PRIMARY KEY, at INTEGER NOT NULL, event TEXT NOT NULL, handle TEXT, request_id TEXT, detail TEXT);
      CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT);
      CREATE TABLE IF NOT EXISTS transcripts (attachment_id INTEGER PRIMARY KEY, text TEXT NOT NULL, at INTEGER NOT NULL);
      CREATE VIRTUAL TABLE IF NOT EXISTS message_fts USING fts5(body, tokenize = 'unicode61 remove_diacritics 2');
    `);
  }

  close(): void {
    this.db.close();
  }

  // ---- settings ----
  get(key: string): string | null {
    const row = this.db.prepare("SELECT value FROM settings WHERE key = ?").get(key) as { value: string } | undefined;
    return row?.value ?? null;
  }
  set(key: string, value: string | number | boolean): void {
    this.db.prepare("INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, String(value));
  }
  get paused(): boolean {
    return this.get("paused") === "1";
  }

  // ---- outbox ----
  insertSend(item: {
    id: string;
    status: SendStatus;
    sendAfter: number | null;
    request: QueuedRequest;
    reasons: string[];
    approvalCode: string | null;
  }): void {
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO outbox (id, status, created_at, updated_at, send_after, request, reasons, approval_code)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(item.id, item.status, now, now, item.sendAfter, JSON.stringify(item.request), JSON.stringify(item.reasons), item.approvalCode);
  }

  updateSend(id: string, patch: { status?: SendStatus; sendAfter?: number | null; result?: unknown; error?: string | null }): void {
    const sets = ["updated_at = ?"];
    const params: Array<string | number | null> = [Date.now()];
    if (patch.status) (sets.push("status = ?"), params.push(patch.status));
    if (patch.sendAfter !== undefined) (sets.push("send_after = ?"), params.push(patch.sendAfter));
    if (patch.result !== undefined) (sets.push("result = ?"), params.push(JSON.stringify(patch.result)));
    if (patch.error !== undefined) (sets.push("error = ?"), params.push(patch.error));
    params.push(id);
    this.db.prepare(`UPDATE outbox SET ${sets.join(", ")} WHERE id = ?`).run(...params);
  }

  /**
   * Atomically move a due send to "sending". Returns false if another connector process
   * (e.g. stdio and HTTP running side by side) claimed it first, so nothing is sent twice.
   */
  claim(id: string): boolean {
    const r = this.db
      .prepare("UPDATE outbox SET status = 'sending', updated_at = ? WHERE id = ? AND status IN ('queued', 'scheduled')")
      .run(Date.now(), id);
    return Number(r.changes) === 1;
  }

  getSend(id: string): OutboxItem | null {
    const row = this.db.prepare("SELECT * FROM outbox WHERE id = ?").get(id) as unknown as OutboxRow | undefined;
    return row ? toItem(row) : null;
  }

  findByCode(code: string): OutboxItem | null {
    const row = this.db
      .prepare("SELECT * FROM outbox WHERE approval_code = ? AND status = 'awaiting_approval'")
      .get(code.toUpperCase()) as unknown as OutboxRow | undefined;
    return row ? toItem(row) : null;
  }

  listSends(statuses: SendStatus[] | null, limit = 50): OutboxItem[] {
    const rows = statuses?.length
      ? this.db
          .prepare(`SELECT * FROM outbox WHERE status IN (${statuses.map(() => "?").join(",")}) ORDER BY created_at DESC LIMIT ?`)
          .all(...statuses, limit)
      : this.db.prepare("SELECT * FROM outbox ORDER BY created_at DESC LIMIT ?").all(limit);
    return (rows as unknown as OutboxRow[]).map(toItem);
  }

  /** The next send that's allowed to go out now, oldest first. */
  nextDue(now: number): OutboxItem | null {
    const row = this.db
      .prepare(
        `SELECT * FROM outbox WHERE status IN ('queued', 'scheduled') AND COALESCE(send_after, 0) <= ?
         ORDER BY COALESCE(send_after, created_at), created_at LIMIT 1`,
      )
      .get(now) as unknown as OutboxRow | undefined;
    return row ? toItem(row) : null;
  }

  /** Open sends to first-time recipients, so the daily cap counts what's already queued. */
  openNewRecipientSends(): number {
    return this.listSends(OPEN_STATUSES, 10_000).filter((s) => s.request.new_recipient).length;
  }

  // ---- opt-outs ----
  isOptedOut(handle: string): boolean {
    return !!this.db.prepare("SELECT 1 FROM opt_outs WHERE handle = ?").get(handle);
  }
  addOptOut(handle: string, source: string, keyword: string | null): boolean {
    const r = this.db
      .prepare("INSERT OR IGNORE INTO opt_outs (handle, at, source, keyword) VALUES (?, ?, ?, ?)")
      .run(handle, Date.now(), source, keyword);
    return Number(r.changes) > 0;
  }
  removeOptOut(handle: string): boolean {
    return Number(this.db.prepare("DELETE FROM opt_outs WHERE handle = ?").run(handle).changes) > 0;
  }
  listOptOuts(): Array<{ handle: string; at: string; source: string; keyword: string | null }> {
    return (this.db.prepare("SELECT * FROM opt_outs ORDER BY at DESC").all() as Array<{ handle: string; at: number; source: string; keyword: string | null }>).map(
      (r) => ({ ...r, at: iso(r.at)! }),
    );
  }

  // ---- audit ----
  audit(event: string, fields: { handle?: string | null; requestId?: string | null; detail?: unknown } = {}): void {
    this.db
      .prepare("INSERT INTO audit (at, event, handle, request_id, detail) VALUES (?, ?, ?, ?, ?)")
      .run(Date.now(), event, fields.handle ?? null, fields.requestId ?? null, fields.detail === undefined ? null : JSON.stringify(fields.detail));
  }
  auditLog(opts: { limit?: number; handle?: string; requestId?: string } = {}): AuditEntry[] {
    const where: string[] = [];
    const params: Array<string | number> = [];
    if (opts.handle) (where.push("handle = ?"), params.push(opts.handle));
    if (opts.requestId) (where.push("request_id = ?"), params.push(opts.requestId));
    params.push(opts.limit ?? 50);
    const rows = this.db
      .prepare(`SELECT * FROM audit ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY id DESC LIMIT ?`)
      .all(...params) as Array<{ id: number; at: number; event: string; handle: string | null; request_id: string | null; detail: string | null }>;
    return rows.map((r) => ({ ...r, at: iso(r.at)!, detail: r.detail ? JSON.parse(r.detail) : null }));
  }

  // ---- transcripts ----
  transcript(attachmentId: number): string | null {
    const row = this.db.prepare("SELECT text FROM transcripts WHERE attachment_id = ?").get(attachmentId) as { text: string } | undefined;
    return row?.text ?? null;
  }
  saveTranscript(attachmentId: number, text: string): void {
    this.db.prepare("INSERT OR REPLACE INTO transcripts (attachment_id, text, at) VALUES (?, ?, ?)").run(attachmentId, text, Date.now());
  }
}

function toItem(r: OutboxRow): OutboxItem {
  return {
    id: r.id,
    status: r.status,
    created_at: iso(r.created_at)!,
    updated_at: iso(r.updated_at)!,
    send_after: iso(r.send_after),
    request: JSON.parse(r.request),
    approval_reasons: r.reasons ? JSON.parse(r.reasons) : [],
    approval_code: r.approval_code,
    result: r.result ? JSON.parse(r.result) : null,
    error: r.error,
  };
}
