import { loadConfig, type Config } from "./config.js";
import { MessagesDB } from "./db.js";
import { Watcher } from "./watcher.js";
import { startWebhook } from "./webhook.js";

/** One database connection and one watcher, shared by every MCP session and HTTP route. */
export interface Runtime {
  config: Config;
  db: () => MessagesDB;
  watcher: Watcher;
}

export function createRuntime(config: Config = loadConfig()): Runtime {
  // Opened lazily so a missing Full Disk Access grant shows up as a clear error, not a crash.
  let db: MessagesDB | null = null;
  const getDb = () => (db ??= new MessagesDB(config.dbPath));
  const watcher = new Watcher(getDb, config.dbPath);
  startWebhook(watcher, config);
  watcher.start();
  return { config, db: getDb, watcher };
}
