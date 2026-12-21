#!/usr/bin/env node
// Stands in for `osascript` + Messages.app in tests: records the send in chat.db the way Messages does.
//  - Numbers ending in 0000 aren't on iMessage, so an iMessage send to them fails (error 22).
//  - +15550009999 makes the script itself error, like an unreachable participant.
//  - Rows start pending and settle ~400ms later from a detached helper, like real delivery receipts.
import { appendFileSync } from "node:fs";
import { spawn } from "node:child_process";
import { openWriter, insertMessage } from "./fixture.mjs";

const dbPath = process.env.IMESSAGE_DB_PATH;
const [, , ...argv] = process.argv;

if (argv[0] === "--settle") {
  await new Promise((r) => setTimeout(r, 400));
  const db = openWriter(dbPath);
  for (const spec of argv.slice(1)) {
    const [id, error] = spec.split(":").map(Number);
    if (error) db.prepare("UPDATE message SET error = ? WHERE ROWID = ?").run(error, id);
    else db.prepare("UPDATE message SET is_sent = 1, is_delivered = 1 WHERE ROWID = ?").run(id);
  }
  db.close();
  process.exit(0);
}

const [, , mode, service, target, text, ...files] = argv; // argv[0..1] = "-e", script
if (process.env.IMESSAGE_FAKE_LOG) appendFileSync(process.env.IMESSAGE_FAKE_LOG, JSON.stringify({ mode, service, target, text, files }) + "\n");

if (target === "+15550009999") {
  console.error("execution error: Messages got an error: Can't get participant \"+15550009999\". (-1728)");
  process.exit(1);
}

const db = openWriter(dbPath);
let chatRow, handleRow = 0;
if (mode === "chat") {
  chatRow = db.prepare("SELECT ROWID AS id FROM chat WHERE guid = ?").get(target)?.id;
  if (!chatRow) { console.error("Can't get chat id"); process.exit(1); }
} else {
  handleRow = db.prepare("SELECT ROWID AS id FROM handle WHERE id = ? AND service = ?").get(target, service)?.id
    ?? Number(db.prepare("INSERT INTO handle (id, service) VALUES (?, ?)").run(target, service).lastInsertRowid);
  const guid = `${service};-;${target}`;
  chatRow = db.prepare("SELECT ROWID AS id FROM chat WHERE guid = ?").get(guid)?.id;
  if (!chatRow) {
    chatRow = Number(db.prepare("INSERT INTO chat (guid, chat_identifier, display_name, service_name, style) VALUES (?,?,?,?,45)")
      .run(guid, target, "", service).lastInsertRowid);
    db.prepare("INSERT INTO chat_handle_join VALUES (?, ?)").run(chatRow, handleRow);
  }
}

const error = service === "iMessage" && mode === "person" && target.endsWith("0000") ? 22 : 0;
const ids = [];
const base = { chatId: chatRow, handleId: handleRow, service, fromMe: 1, sent: 0, delivered: 0 };
if (text) ids.push(insertMessage(db, { ...base, text }));
for (const f of files) {
  ids.push(insertMessage(db, { ...base, text: "\uFFFC", files: [{ path: f, name: f.split("/").pop(), size: 1 }] }));
}
db.close();

spawn(process.execPath, [new URL(import.meta.url).pathname, "--settle", ...ids.map((id) => `${id}:${error}`)], {
  detached: true, stdio: "ignore", env: process.env,
}).unref();
