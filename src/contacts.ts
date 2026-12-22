import { DatabaseSync } from "node:sqlite";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { normalizeHandle } from "./handles.js";

export interface Contact {
  name: string;
  first_name: string | null;
  last_name: string | null;
  organization: string | null;
  handles: string[];
}

const DB_FILE = "AddressBook-v22.abcddb";
const REFRESH_MS = 5 * 60_000;

/**
 * Reads the Mac's Contacts (AddressBook) databases, read-only, so messages show names instead of
 * bare numbers and the bot can look people up. Full Disk Access covers these files too.
 * Missing or unreadable Contacts simply means no names.
 */
export class ContactBook {
  private byHandle = new Map<string, Contact>();
  private all: Contact[] = [];
  private loadedAt = 0;

  constructor(private dir: string) {}

  /** Every AddressBook database: the local one plus one per account (iCloud, Google, …). */
  private files(): string[] {
    const found: string[] = [];
    const top = join(this.dir, DB_FILE);
    if (existsSync(top)) found.push(top);
    const sources = join(this.dir, "Sources");
    try {
      for (const s of readdirSync(sources)) {
        const f = join(sources, s, DB_FILE);
        if (existsSync(f)) found.push(f);
      }
    } catch {
      // no Sources folder
    }
    return found;
  }

  private refresh(): void {
    if (Date.now() - this.loadedAt < REFRESH_MS) return;
    this.loadedAt = Date.now();
    const byHandle = new Map<string, Contact>();
    const all: Contact[] = [];

    for (const file of this.files()) {
      let db: DatabaseSync | null = null;
      try {
        db = new DatabaseSync(file, { readOnly: true });
        const people = new Map<number, Contact>();
        const rows = db
          .prepare("SELECT Z_PK AS id, ZFIRSTNAME AS first, ZLASTNAME AS last, ZORGANIZATION AS org, ZNICKNAME AS nick FROM ZABCDRECORD")
          .all() as Array<{ id: number; first: string | null; last: string | null; org: string | null; nick: string | null }>;
        for (const r of rows) {
          const name = [r.first, r.last].filter(Boolean).join(" ") || r.nick || r.org;
          if (name) people.set(r.id, { name, first_name: r.first, last_name: r.last, organization: r.org, handles: [] });
        }
        const attach = (owner: number, raw: string | null) => {
          const person = people.get(owner);
          if (!person || !raw) return;
          const h = normalizeHandle(raw);
          if (!person.handles.includes(h)) person.handles.push(h);
          if (!byHandle.has(h)) byHandle.set(h, person);
        };
        for (const p of db.prepare("SELECT ZOWNER AS owner, ZFULLNUMBER AS v FROM ZABCDPHONENUMBER").all() as Array<{ owner: number; v: string | null }>) {
          attach(p.owner, p.v);
        }
        for (const e of db.prepare("SELECT ZOWNER AS owner, ZADDRESS AS v FROM ZABCDEMAILADDRESS").all() as Array<{ owner: number; v: string | null }>) {
          attach(e.owner, e.v);
        }
        all.push(...[...people.values()].filter((p) => p.handles.length));
      } catch {
        // Unreadable or a different schema: skip this source.
      } finally {
        db?.close();
      }
    }
    this.byHandle = byHandle;
    this.all = all;
  }

  lookup(handle: string | null | undefined): Contact | null {
    if (!handle) return null;
    this.refresh();
    return this.byHandle.get(normalizeHandle(handle)) ?? null;
  }

  nameFor(handle: string | null | undefined): string | null {
    return this.lookup(handle)?.name ?? null;
  }

  search(query: string, limit = 10): Contact[] {
    this.refresh();
    const q = query.trim().toLowerCase();
    const digits = q.replace(/\D/g, "");
    return this.all
      .filter(
        (c) =>
          c.name.toLowerCase().includes(q) ||
          (c.organization ?? "").toLowerCase().includes(q) ||
          c.handles.some((h) => h.toLowerCase().includes(q) || (digits.length >= 4 && h.replace(/\D/g, "").includes(digits))),
      )
      .slice(0, limit);
  }

  get size(): number {
    this.refresh();
    return this.all.length;
  }
}
