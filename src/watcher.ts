import { EventEmitter } from "node:events";
import { watch, type FSWatcher } from "node:fs";
import { basename, dirname } from "node:path";
import type { Message, MessagesDB } from "./db.js";

/**
 * Emits "message" for every new message the moment Messages writes it. Uses a file watcher on
 * chat.db and its write-ahead log for instant pickup, plus a 1-second poll as a safety net.
 */
export class Watcher extends EventEmitter {
  private lastId = 0;
  private fsWatcher: FSWatcher | null = null;
  private timer: NodeJS.Timeout | null = null;
  private pending: NodeJS.Timeout | null = null;
  private running = false;

  constructor(
    private getDb: () => MessagesDB,
    private dbPath: string,
    private pollMs = 1000,
  ) {
    super();
    this.setMaxListeners(0);
  }

  start(): void {
    if (this.running) return;
    try {
      this.lastId = this.getDb().latestMessageId();
    } catch (err) {
      console.error(`[watcher] ${(err as Error).message} Retrying in 10s.`);
      setTimeout(() => this.start(), 10_000).unref();
      return;
    }
    this.running = true;
    const file = basename(this.dbPath);
    try {
      this.fsWatcher = watch(dirname(this.dbPath), (_event, name) => {
        if (!name || String(name).startsWith(file)) this.schedule();
      });
    } catch {
      // Polling alone still works.
    }
    this.timer = setInterval(() => this.check(), this.pollMs);
    this.timer.unref();
  }

  stop(): void {
    this.fsWatcher?.close();
    if (this.timer) clearInterval(this.timer);
    this.running = false;
  }

  /** Small debounce: Messages writes the message row, then its chat and attachment rows. */
  private schedule(): void {
    if (this.pending) return;
    this.pending = setTimeout(() => {
      this.pending = null;
      this.check();
    }, 150);
  }

  private check(): void {
    let batch: Message[];
    try {
      batch = this.getDb().messagesAfter(this.lastId);
    } catch (err) {
      console.error(`[watcher] ${(err as Error).message}`);
      return;
    }
    for (const m of batch) {
      this.lastId = Math.max(this.lastId, m.id);
      this.emit("message", m);
    }
  }

  /**
   * Resolve with messages newer than `sinceId` as soon as any exist (or [] after the timeout).
   * Lets an agent block on "wait for the next text" without polling.
   */
  waitFor(sinceId: number, timeoutMs: number, filter: (m: Message) => boolean): Promise<Message[]> {
    return new Promise((resolve) => {
      const lookup = () => this.getDb().messagesAfter(sinceId).filter(filter);
      const finish = (found: Message[]) => {
        clearTimeout(timer);
        this.off("message", onMessage);
        resolve(found);
      };
      const onMessage = (m: Message) => {
        if (m.id > sinceId && filter(m)) finish(lookup());
      };
      const timer = setTimeout(() => finish([]), timeoutMs);
      this.on("message", onMessage);
      const existing = lookup();
      if (existing.length) finish(existing);
    });
  }
}
