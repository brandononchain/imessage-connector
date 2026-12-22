import { EventEmitter } from "node:events";
import { loadConfig, type Config } from "./config.js";
import { ContactBook } from "./contacts.js";
import { Control } from "./control.js";
import { MessagesDB, type Message } from "./db.js";
import { Outbox, type SendView } from "./outbox.js";
import { SearchIndex } from "./search.js";
import { StateStore } from "./state.js";
import { Watcher } from "./watcher.js";
import { startWebhook } from "./webhook.js";

export type BusEvent =
  | { type: "message.received" | "message.sent"; message: Message }
  | { type: "send.updated"; send: SendView }
  | { type: "opt_out" | "opt_in"; handle: string; message_id: number }
  | { type: "bot.paused" | "bot.resumed" };

/** Everything shared by every MCP session and HTTP route, created once per process. */
export interface Runtime {
  config: Config;
  db: () => MessagesDB;
  state: StateStore;
  contacts: ContactBook;
  watcher: Watcher;
  search: SearchIndex;
  outbox: Outbox;
  control: Control;
  /** Emits "event" with a BusEvent for the event stream and webhook. */
  bus: EventEmitter;
}

export function createRuntime(config: Config = loadConfig()): Runtime {
  const state = new StateStore(config.stateDir);
  const contacts = new ContactBook(config.contactsDir);
  // Opened lazily so a missing Full Disk Access grant shows up as a clear error, not a crash.
  let db: MessagesDB | null = null;
  const getDb = () => (db ??= new MessagesDB(config.dbPath, { names: (h) => contacts.nameFor(h) }));

  const watcher = new Watcher(getDb, config.dbPath);
  const search = new SearchIndex(state, getDb);
  const outbox = new Outbox(getDb, state, config, contacts);
  const control = new Control(getDb, state, config, outbox);
  const bus = new EventEmitter();
  bus.setMaxListeners(0);

  watcher.on("message", (m: Message) => {
    bus.emit("event", { type: m.is_from_me ? "message.sent" : "message.received", message: m } satisfies BusEvent);
    control.handle(m).catch((err) => console.error(`[control] ${(err as Error).message}`));
    try {
      search.catchUp();
    } catch {
      // indexed on the next pass
    }
  });
  outbox.on("send", (item) => bus.emit("event", { type: "send.updated", send: outbox.view(item) } satisfies BusEvent));
  control.on("event", (e: BusEvent) => bus.emit("event", e));

  startWebhook(bus, config);
  watcher.start();
  search.start();
  if (!config.readOnly) outbox.start();
  return { config, db: getDb, state, contacts, watcher, search, outbox, control, bus };
}
