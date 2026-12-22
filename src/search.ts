import type { MessagesDB, Message } from "./db.js";
import type { StateStore } from "./state.js";

/**
 * Full-text index of every message body, kept in the connector's own database. It backfills
 * history in small batches at startup, then stays current as the watcher sees new messages.
 * Until the backfill finishes, search falls back to scanning recent messages.
 */
export class SearchIndex {
  private lastId: number;
  private ready = false;
  private running = false;

  constructor(
    private state: StateStore,
    private getDb: () => MessagesDB,
  ) {
    this.lastId = Number(state.get("fts_last_id") ?? 0);
  }

  get progress(): { indexed_through_id: number; ready: boolean } {
    return { indexed_through_id: this.lastId, ready: this.ready };
  }

  /** Index history in the background without blocking requests. */
  start(): void {
    const step = () => {
      try {
        const n = this.catchUp(2000);
        if (n > 0) return void setImmediate(step);
        this.ready = true;
      } catch {
        setTimeout(step, 10_000).unref(); // Messages DB not readable yet
      }
    };
    step();
  }

  /** Index up to `batch` messages newer than what's indexed. Returns how many it saw. */
  catchUp(batch = 500): number {
    if (this.running) return 0;
    this.running = true;
    try {
      const rows = this.getDb().bodiesAfter(this.lastId, batch);
      if (!rows.length) return 0;
      const insert = this.state.db.prepare("INSERT OR REPLACE INTO message_fts (rowid, body) VALUES (?, ?)");
      this.state.db.exec("BEGIN");
      try {
        for (const r of rows) if (r.body) insert.run(r.id, r.body);
        this.state.db.exec("COMMIT");
      } catch (err) {
        this.state.db.exec("ROLLBACK");
        throw err;
      }
      this.lastId = rows[rows.length - 1].id;
      this.state.set("fts_last_id", this.lastId);
      return rows.length;
    } finally {
      this.running = false;
    }
  }

  /** Newest matches first. Every word must appear (as a word or word prefix). */
  search(query: string, limit = 20): Message[] {
    const words = query.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
    const db = this.getDb();
    if (!this.ready || !words.length) return db.scanSearch(query, limit);
    const match = words.map((w) => `"${w}"*`).join(" ");
    const ids = (
      this.state.db
        .prepare("SELECT rowid AS id FROM message_fts WHERE message_fts MATCH ? ORDER BY rowid DESC LIMIT ?")
        .all(match, limit) as Array<{ id: number }>
    ).map((r) => Number(r.id));
    return db.getMessages(ids);
  }
}
