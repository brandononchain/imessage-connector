// Builds a small chat.db with the same tables and columns macOS Messages uses, in WAL mode like the real one.
import { DatabaseSync } from "node:sqlite";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const APPLE_EPOCH = 978_307_200;
export const appleNs = (ms) => BigInt(Math.round((ms / 1000 - APPLE_EPOCH) * 1e9));
export const hoursAgo = (h) => Date.now() - h * 3_600_000;

/** Encode text the way Ventura+ stores it in message.attributedBody (typedstream NSAttributedString). */
export function attributedBody(text) {
  const str = Buffer.from(text, "utf8");
  let len;
  if (str.length < 0x80) len = Buffer.from([str.length]);
  else {
    len = Buffer.alloc(3);
    len[0] = 0x81;
    len.writeUInt16LE(str.length, 1);
  }
  return Buffer.concat([
    Buffer.from([0x04, 0x0b]), Buffer.from("streamtyped"),
    Buffer.from([0x81, 0xe8, 0x03, 0x84, 0x01, 0x40, 0x84, 0x84, 0x84]),
    Buffer.from([0x12]), Buffer.from("NSAttributedString"),
    Buffer.from([0x00, 0x84, 0x84]), Buffer.from([0x08]), Buffer.from("NSObject"),
    Buffer.from([0x00, 0x85, 0x92, 0x84, 0x84, 0x84]), Buffer.from([0x08]), Buffer.from("NSString"),
    Buffer.from([0x01, 0x94, 0x84, 0x01, 0x2b]), len, str,
    Buffer.from([0x86, 0x84, 0x02, 0x69, 0x49, 0x01]),
  ]);
}

export const LONG_TEXT =
  "This is a long message that runs past one hundred and twenty-seven bytes so the length prefix uses the 0x81 two-byte form. 🚗 Done.";
// 1x1 PNG
export const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
  "base64",
);

export const TIMES = { first: hoursAgo(30), reply: hoursAgo(29.9), quote: hoursAgo(10), long: hoursAgo(9.5), group: hoursAgo(9), photo: hoursAgo(8) };

const SCHEMA = `
  CREATE TABLE handle (ROWID INTEGER PRIMARY KEY, id TEXT, service TEXT);
  CREATE TABLE chat (ROWID INTEGER PRIMARY KEY, guid TEXT, chat_identifier TEXT, display_name TEXT, service_name TEXT, style INTEGER);
  CREATE TABLE message (ROWID INTEGER PRIMARY KEY, guid TEXT, text TEXT, attributedBody BLOB, handle_id INTEGER DEFAULT 0,
    service TEXT, date INTEGER, is_from_me INTEGER, cache_has_attachments INTEGER DEFAULT 0,
    associated_message_type INTEGER DEFAULT 0, item_type INTEGER DEFAULT 0,
    error INTEGER DEFAULT 0, is_sent INTEGER DEFAULT 0, is_delivered INTEGER DEFAULT 0,
    date_read INTEGER DEFAULT 0, date_edited INTEGER DEFAULT 0, date_retracted INTEGER DEFAULT 0,
    thread_originator_guid TEXT, associated_message_guid TEXT, associated_message_emoji TEXT);
  CREATE TABLE chat_message_join (chat_id INTEGER, message_id INTEGER, message_date INTEGER);
  CREATE TABLE chat_handle_join (chat_id INTEGER, handle_id INTEGER);
  CREATE TABLE attachment (ROWID INTEGER PRIMARY KEY, guid TEXT, filename TEXT, mime_type TEXT, transfer_name TEXT, total_bytes INTEGER);
  CREATE TABLE message_attachment_join (message_id INTEGER, attachment_id INTEGER);`;

export function openWriter(path) {
  const db = new DatabaseSync(path);
  db.exec("PRAGMA busy_timeout = 3000");
  return db;
}

/** Insert one message the way Messages.app does (message row + chat join + attachments). */
export function insertMessage(db, { chatId, handleId = 0, text = null, body = null, service = "iMessage", ms = Date.now(),
  fromMe = 0, assoc = 0, item = 0, error = 0, sent = fromMe, delivered = fromMe, files = [], guid = `guid-${Math.random()}`,
  readMs = 0, editedMs = 0, retractedMs = 0, threadGuid = null, assocGuid = null, emoji = null }) {
  const { lastInsertRowid } = db
    .prepare(`INSERT INTO message (guid, text, attributedBody, handle_id, service, date, is_from_me, cache_has_attachments,
      associated_message_type, item_type, error, is_sent, is_delivered, date_read, date_edited, date_retracted,
      thread_originator_guid, associated_message_guid, associated_message_emoji) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(guid, text, body, handleId, service, appleNs(ms), fromMe, files.length ? 1 : 0, assoc, item, error, sent, delivered,
      readMs ? appleNs(readMs) : 0, editedMs ? appleNs(editedMs) : 0, retractedMs ? appleNs(retractedMs) : 0, threadGuid, assocGuid, emoji);
  const id = Number(lastInsertRowid);
  db.prepare("INSERT INTO chat_message_join VALUES (?,?,?)").run(chatId, id, appleNs(ms));
  for (const f of files) {
    const att = db
      .prepare("INSERT INTO attachment (guid, filename, mime_type, transfer_name, total_bytes) VALUES (?,?,?,?,?)")
      .run(`att-${Math.random()}`, f.path, f.mime ?? null, f.name, f.size ?? 0);
    db.prepare("INSERT INTO message_attachment_join VALUES (?,?)").run(id, Number(att.lastInsertRowid));
  }
  return id;
}

export function buildFixture(dir) {
  const path = join(dir, "chat.db");
  const photo = join(dir, "IMG_0001.png");
  writeFileSync(photo, PNG);

  const db = openWriter(path);
  db.exec("PRAGMA journal_mode = WAL");
  db.exec(SCHEMA);
  db.exec(`
    INSERT INTO handle VALUES (1, '+13125550142', 'iMessage'), (2, '+17085550199', 'SMS'), (3, 'sam@example.com', 'iMessage');
    INSERT INTO chat VALUES
      (1, 'iMessage;-;+13125550142', '+13125550142', '', 'iMessage', 45),
      (2, 'SMS;-;+17085550199', '+17085550199', '', 'SMS', 45),
      (3, 'iMessage;+;chat987654321', 'chat987654321', 'Fleet team', 'iMessage', 43);
    INSERT INTO chat_handle_join VALUES (1,1), (2,2), (3,1), (3,3);`);

  insertMessage(db, { chatId: 1, handleId: 1, text: "Are we still on for Tuesday?", ms: TIMES.first });
  insertMessage(db, { chatId: 1, handleId: 1, body: attributedBody("Yes, 10am at the dealership"), ms: TIMES.reply, fromMe: 1 });
  insertMessage(db, { chatId: 1, handleId: 1, text: "Loved “Yes, 10am”", ms: TIMES.reply + 1000, assoc: 2000 }); // tapback: hidden
  insertMessage(db, { chatId: 2, handleId: 2, body: attributedBody("Your Silverado EV quote is ready"), service: "SMS", ms: TIMES.quote, fromMe: 1 });
  insertMessage(db, { chatId: 2, handleId: 2, body: attributedBody(LONG_TEXT), service: "SMS", ms: TIMES.long });
  insertMessage(db, { chatId: 3, handleId: 3, text: "Who's covering the ComEd rebate call?", ms: TIMES.group });
  insertMessage(db, { chatId: 3, handleId: 3, ms: TIMES.group + 1000, item: 1 }); // system row: hidden
  insertMessage(db, {
    chatId: 1, handleId: 1, text: "\uFFFC", ms: TIMES.photo,
    files: [
      { path: photo, mime: "image/png", name: "IMG_0001.png", size: PNG.length },
      { path: join(dir, "not-downloaded.mov"), mime: "video/quicktime", name: "clip.mov", size: 999 },
    ],
  });
  db.close();
  return path;
}

/** A minimal Contacts (AddressBook) database in the real layout: <dir>/Sources/<id>/AddressBook-v22.abcddb */
export function buildContacts(dir, people) {
  const src = join(dir, "Sources", "ABCD-1234");
  mkdirSync(src, { recursive: true });
  const db = new DatabaseSync(join(src, "AddressBook-v22.abcddb"));
  db.exec(`
    CREATE TABLE ZABCDRECORD (Z_PK INTEGER PRIMARY KEY, ZFIRSTNAME TEXT, ZLASTNAME TEXT, ZORGANIZATION TEXT, ZNICKNAME TEXT);
    CREATE TABLE ZABCDPHONENUMBER (Z_PK INTEGER PRIMARY KEY, ZOWNER INTEGER, ZFULLNUMBER TEXT);
    CREATE TABLE ZABCDEMAILADDRESS (Z_PK INTEGER PRIMARY KEY, ZOWNER INTEGER, ZADDRESS TEXT);`);
  people.forEach((p, i) => {
    db.prepare("INSERT INTO ZABCDRECORD VALUES (?,?,?,?,NULL)").run(i + 1, p.first ?? null, p.last ?? null, p.org ?? null);
    for (const ph of p.phones ?? []) db.prepare("INSERT INTO ZABCDPHONENUMBER (ZOWNER, ZFULLNUMBER) VALUES (?,?)").run(i + 1, ph);
    for (const e of p.emails ?? []) db.prepare("INSERT INTO ZABCDEMAILADDRESS (ZOWNER, ZADDRESS) VALUES (?,?)").run(i + 1, e);
  });
  db.close();
}
