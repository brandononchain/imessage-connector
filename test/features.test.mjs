// Tests for approvals, the kill switch, opt-outs, pacing, quiet hours, scheduling, templates,
// contacts, reactions/edits/threads, full-text search, transcription and the admin API.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { buildContacts, buildFixture, hoursAgo, insertMessage, openWriter } from "./fixture.mjs";
import { nextAllowedTime, parseControl, parseOptKeyword, renderTemplate } from "../dist/policy.js";
import { parseQuietHours } from "../dist/config.js";

const entry = new URL("../dist/index.js", import.meta.url).pathname;
const fakeOsascript = new URL("./fake-osascript.mjs", import.meta.url).pathname;
chmodSync(fakeOsascript, 0o755);
const OWNER = "+13125550111";

const cleanup = [];
after(async () => {
  for (const fn of cleanup.reverse()) await fn();
});

function setup(extraEnv = {}) {
  const dir = mkdtempSync(join(tmpdir(), "imsg-f-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const dbPath = buildFixture(dir);
  buildContacts(join(dir, "contacts"), [
    { first: "Mike", last: "Ross", org: "Fleet Services", phones: ["(312) 555-0142"] },
    { first: "Dana", last: "Lee", phones: ["773-555-0123"] },
    { first: "Sam", emails: ["Sam@Example.com"] },
  ]);
  const env = {
    IMESSAGE_DB_PATH: dbPath,
    IMESSAGE_OSASCRIPT: fakeOsascript,
    IMESSAGE_OUTBOX_DIR: join(dir, "outbox"),
    IMESSAGE_FAKE_LOG: join(dir, "sends.log"),
    IMESSAGE_DELIVERY_TIMEOUT_MS: "5000",
    IMESSAGE_STATE_DIR: join(dir, "state"),
    IMESSAGE_CONTACTS_DIR: join(dir, "contacts"),
    IMESSAGE_QUIET_HOURS: "off",
    IMESSAGE_NEW_RECIPIENT_INTERVAL_SEC: "0",
    ...extraEnv,
  };
  const sends = () =>
    existsSync(env.IMESSAGE_FAKE_LOG) ? readFileSync(env.IMESSAGE_FAKE_LOG, "utf8").trim().split("\n").map(JSON.parse) : [];
  return { dir, dbPath, env, sends };
}

async function connect(env) {
  const client = new Client({ name: "test", version: "0" });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [entry], env: { ...process.env, ...env }, stderr: "ignore" }));
  cleanup.push(() => client.close().catch(() => {}));
  return client;
}
async function call(client, name, args = {}) {
  const res = await client.callTool({ name, arguments: args }, undefined, { timeout: 60_000 });
  if (res.isError) return { error: res.content[0].text, res };
  return { data: JSON.parse(res.content[0].text), res };
}
async function until(fn, ms = 8000, label = "condition") {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`Timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 150));
  }
}

/** Insert a message into the owner's 1:1 chat, as if typed by the owner. */
function ownerSays(dbPath, text, { fromMe = 0 } = {}) {
  const w = openWriter(dbPath);
  let handleId = w.prepare("SELECT ROWID AS id FROM handle WHERE id = ?").get(OWNER)?.id;
  if (!handleId) handleId = Number(w.prepare("INSERT INTO handle (id, service) VALUES (?, 'iMessage')").run(OWNER).lastInsertRowid);
  const guid = `iMessage;-;${OWNER}`;
  let chatId = w.prepare("SELECT ROWID AS id FROM chat WHERE guid = ?").get(guid)?.id;
  if (!chatId) {
    chatId = Number(w.prepare("INSERT INTO chat (guid, chat_identifier, display_name, service_name, style) VALUES (?,?,'','iMessage',45)").run(guid, OWNER).lastInsertRowid);
    w.prepare("INSERT INTO chat_handle_join VALUES (?,?)").run(chatId, handleId);
  }
  insertMessage(w, { chatId, handleId, text, fromMe });
  w.close();
}
const ownerPrompts = (sends) => sends().filter((s) => s.target === OWNER).map((s) => s.text);

// ---------------------------------------------------------------- unit-level

test("policy helpers: controls, opt-out keywords, templates, quiet hours", () => {
  assert.deepEqual(parseControl("y a7k2"), { kind: "approve", code: "A7K2" });
  assert.deepEqual(parseControl("Yes"), { kind: "approve", code: null });
  assert.deepEqual(parseControl("N #B3CD."), { kind: "reject", code: "B3CD" });
  assert.deepEqual(parseControl("PAUSE BOT"), { kind: "pause" });
  assert.deepEqual(parseControl("resume bot!"), { kind: "resume" });
  assert.equal(parseControl("yes please call me"), null);
  assert.equal(parseControl("🤖 Approval needed · #A7K2"), null);

  assert.equal(parseOptKeyword(" STOP "), "out");
  assert.equal(parseOptKeyword("Unsubscribe."), "out");
  assert.equal(parseOptKeyword("start"), "in");
  assert.equal(parseOptKeyword("please stop by later"), null);

  const mike = { name: "Mike Ross", first_name: "Mike", last_name: "Ross", organization: "Fleet Services", handles: [] };
  assert.equal(renderTemplate("Hi {{first_name}} at {{ company }}, re {{deal}}", { deal: "Silverado" }, mike), "Hi Mike at Fleet Services, re Silverado");
  assert.throws(() => renderTemplate("Hi {{first_name}}", undefined, null), /No value for \{\{first_name\}\}/);

  const q = parseQuietHours("21:00-08:00");
  assert.deepEqual(q, { start: 1260, end: 480 });
  const cfg = { quietHours: q, timezone: "UTC" };
  assert.equal(nextAllowedTime(Date.parse("2026-12-22T12:00:00Z"), cfg), Date.parse("2026-12-22T12:00:00Z"));
  assert.equal(nextAllowedTime(Date.parse("2026-12-22T22:30:00Z"), cfg), Date.parse("2026-12-23T08:00:00Z"));
  assert.equal(nextAllowedTime(Date.parse("2026-12-23T03:15:00Z"), cfg), Date.parse("2026-12-23T08:00:00Z"));
  assert.equal(parseQuietHours("off"), null);
});

// ---------------------------------------------------------------- reading features

test("contacts, reactions, edits, unsends, threads, read receipts", async () => {
  const { env, dbPath } = setup();
  const w = openWriter(dbPath);
  const original = insertMessage(w, { chatId: 1, handleId: 1, text: "Can you send the window sticker?", guid: "G-ORIG", ms: hoursAgo(2) });
  insertMessage(w, { chatId: 1, handleId: 0, fromMe: 1, text: "Sending now", ms: hoursAgo(1.9), threadGuid: "G-ORIG", readMs: hoursAgo(1.8) });
  insertMessage(w, { chatId: 1, handleId: 1, assoc: 2000, assocGuid: "p:0/G-ORIG", ms: hoursAgo(1.7) }); // Mike loves it
  insertMessage(w, { chatId: 1, handleId: 0, fromMe: 1, assoc: 2001, assocGuid: "p:0/G-ORIG", ms: hoursAgo(1.6) }); // I like it
  insertMessage(w, { chatId: 1, handleId: 0, fromMe: 1, assoc: 3001, assocGuid: "p:0/G-ORIG", ms: hoursAgo(1.5) }); // …then remove the like
  insertMessage(w, { chatId: 1, handleId: 1, text: "Typo fixed", editedMs: hoursAgo(1.2), ms: hoursAgo(1.3) });
  insertMessage(w, { chatId: 1, handleId: 1, text: "oops", retractedMs: hoursAgo(1.0), ms: hoursAgo(1.1) });
  w.close();

  const c = await connect(env);
  const { data: thread } = await call(c, "read_messages", { chat_id: "iMessage;-;+13125550142", limit: 10 });
  const byText = (t) => thread.find((m) => m.text === t);

  const orig = byText("Can you send the window sticker?");
  assert.equal(orig.contact_name, "Mike Ross");
  assert.deepEqual(orig.reactions, [{ type: "love", from: "+13125550142" }]);
  const reply = byText("Sending now");
  assert.equal(reply.reply_to_id, original);
  assert.ok(reply.read_at);
  assert.equal(byText("Typo fixed").edited, true);
  const unsent = thread.find((m) => m.unsent);
  assert.equal(unsent.text, null);
  assert.ok(!thread.some((m) => m.text === "oops"));

  const { data: chats } = await call(c, "list_chats");
  const group = chats.find((x) => x.is_group);
  assert.equal(group.title, "Fleet team");
  assert.deepEqual(group.participant_names, ["Mike Ross", "Sam"]);
  assert.equal(chats.find((x) => x.chat_id === "SMS;-;+17085550199").title, "+17085550199"); // not in Contacts

  const { data: found } = await call(c, "search_contacts", { query: "fleet" });
  assert.equal(found[0].name, "Mike Ross");
  assert.deepEqual(found[0].handles, ["+13125550142"]);
  assert.equal((await call(c, "search_contacts", { query: "5550123" })).data[0].first_name, "Dana");
});

test("full-text search covers encoded bodies and new messages", async () => {
  const { env, dbPath } = setup();
  const c = await connect(env);
  await until(async () => (await call(c, "get_connector_status")).data.search_index.ready, 8000, "index ready");

  const { data: hits } = await call(c, "search_messages", { query: "silver quote" }); // prefix + AND
  assert.equal(hits.length, 1);
  assert.match(hits[0].text, /Silverado EV quote/);

  const w = openWriter(dbPath);
  insertMessage(w, { chatId: 2, handleId: 2, service: "SMS", text: "Is the Escalade IQ still on the lot?" });
  w.close();
  await until(async () => (await call(c, "search_messages", { query: "escalade" })).data.length === 1, 8000, "new message indexed");
});

// ---------------------------------------------------------------- sending features

test("async sends, scheduling, templates, output schema", async () => {
  const { env, sends } = setup();
  const c = await connect(env);
  await c.listTools(); // the client only checks results against output schemas it has listed
  assert.equal((await call(c, "get_connector_status")).data.paused, false);

  const started = Date.now();
  const queued = await call(c, "send_message", { to: "773-555-0123", text: "Hi {{first_name}}, your {{model}} is ready", variables: { model: "Yukon" }, wait: false });
  assert.ok(Date.now() - started < 1500, "wait:false should return immediately");
  assert.equal(queued.data.status, "queued");
  assert.equal(queued.data.text, "Hi Dana, your Yukon is ready");
  assert.equal(queued.res.structuredContent.request_id, queued.data.request_id);

  const done = await until(async () => {
    const s = (await call(c, "get_send_status", { request_id: queued.data.request_id })).data;
    return s.status === "delivered" && s;
  }, 8000, "async delivery");
  assert.equal(done.messages[0].text, "Hi Dana, your Yukon is ready");

  const when = new Date(Date.now() + 2500).toISOString();
  const scheduled = await call(c, "send_message", { to: "+13125550142", text: "Reminder: 10am", send_at: when });
  assert.equal(scheduled.data.status, "scheduled");
  assert.equal(sends().filter((s) => s.text === "Reminder: 10am").length, 0);
  await until(async () => (await call(c, "get_send_status", { request_id: scheduled.data.request_id })).data.status === "delivered", 10_000, "scheduled send");

  const cancelMe = await call(c, "send_message", { to: "+13125550142", text: "never", send_at: new Date(Date.now() + 60_000).toISOString() });
  assert.equal((await call(c, "cancel_send", { request_id: cancelMe.data.request_id })).data.status, "cancelled");

  assert.match((await call(c, "send_message", { to: "+13125550142", text: "x", send_at: new Date(Date.now() + 8 * 86_400_000).toISOString() })).error, /7 days/);
  assert.match((await call(c, "send_message", { to: "+17085550199", text: "Hi {{first_name}}" })).error, /No value for \{\{first_name\}\}/);

  const { data: outbox } = await call(c, "list_outbox", { status: ["delivered"] });
  assert.equal(outbox.length, 2);
});

test("pacing spaces out new recipients; quiet hours hold them", async () => {
  const { env, sends } = setup({ IMESSAGE_NEW_RECIPIENT_INTERVAL_SEC: "2" });
  const c = await connect(env);
  const a = await call(c, "send_message", { to: "+16305551111", text: "first", wait: false });
  const b = await call(c, "send_message", { to: "+16305552222", text: "second", wait: false });
  await until(async () => (await call(c, "get_send_status", { request_id: b.data.request_id })).data.status === "delivered", 10_000, "paced send");
  const sa = (await call(c, "get_send_status", { request_id: a.data.request_id })).data;
  const sb = (await call(c, "get_send_status", { request_id: b.data.request_id })).data;
  const gap = Date.parse(sb.messages[0].sent_at) - Date.parse(sa.messages[0].sent_at);
  assert.ok(gap >= 1300, `new-recipient sends only ${gap}ms apart`);
  assert.deepEqual(sends().map((s) => s.text), ["first", "second"]);

  // Quiet hours covering "now" in UTC: first-time texts wait, known contacts don't.
  const now = new Date();
  const hh = (d) => `${String(d.getUTCHours()).padStart(2, "0")}:${String(d.getUTCMinutes()).padStart(2, "0")}`;
  const quiet = `${hh(new Date(now - 3_600_000))}-${hh(new Date(+now + 3_600_000))}`;
  const { env: env2 } = setup({ IMESSAGE_QUIET_HOURS: quiet, IMESSAGE_TIMEZONE: "UTC" });
  const q = await connect(env2);
  const held = await call(q, "send_message", { to: "+16305553333", text: "too late at night" });
  assert.equal(held.data.status, "scheduled");
  assert.ok(Date.parse(held.data.send_after) > Date.now() + 30 * 60_000);
  const known = await call(q, "send_message", { to: "+13125550142", text: "known contact" });
  assert.equal(known.data.status, "delivered");
});

// ---------------------------------------------------------------- approvals

test("approve and reject by text, with codes", async () => {
  const { env, dbPath, sends } = setup({ IMESSAGE_OWNER_HANDLE: OWNER });
  const c = await connect(env);

  const held = await call(c, "send_message", { to: "+16305554444", text: "Hi! It's Sam from the dealership." });
  assert.equal(held.data.status, "awaiting_approval");
  assert.deepEqual(held.data.approval_reasons, ["new contact"]);
  const code = held.data.approval_code;
  await until(() => ownerPrompts(sends).some((t) => t.includes(`#${code}`)), 5000, "approval prompt");
  const prompt = ownerPrompts(sends).find((t) => t.includes(`#${code}`));
  assert.match(prompt, /To: \+16305554444 · new contact/);
  assert.match(prompt, /Reply Y \w{4} to send/);
  assert.equal(sends().filter((s) => s.target === "+16305554444").length, 0);

  // The bot can't approve itself by texting the owner.
  assert.match((await call(c, "send_message", { to: OWNER, text: `Y ${code}` })).error, /control command/);

  ownerSays(dbPath, `y ${code.toLowerCase()}`);
  await until(async () => (await call(c, "get_send_status", { request_id: held.data.request_id })).data.status === "delivered", 10_000, "approved send");
  await until(() => ownerPrompts(sends).some((t) => t.startsWith(`✅ Approved #${code}`)), 5000, "confirmation");

  // Known contacts go straight out; group chats need approval by default.
  assert.equal((await call(c, "send_message", { to: "+13125550142", text: "known" })).data.status, "delivered");
  const group = await call(c, "send_message", { chat_id: "iMessage;+;chat987654321", text: "team update" });
  assert.equal(group.data.status, "awaiting_approval");
  assert.deepEqual(group.data.approval_reasons, ["group chat"]);

  // Two waiting + a bare "Y" → the owner is asked which one.
  const second = await call(c, "send_message", { to: "+16305555555", text: "another new one" });
  ownerSays(dbPath, "Y");
  await until(() => ownerPrompts(sends).some((t) => t.startsWith("2 sends are waiting")), 5000, "disambiguation");

  // Replies typed on the iPhone show up as from-me on the Mac; those count too.
  ownerSays(dbPath, `N ${second.data.approval_code}`, { fromMe: 1 });
  await until(async () => (await call(c, "get_send_status", { request_id: second.data.request_id })).data.status === "rejected", 5000, "rejection");
  assert.equal(sends().filter((s) => s.target === "+16305555555").length, 0);

  const { data: log } = await call(c, "get_audit_log", { request_id: second.data.request_id });
  assert.deepEqual(log.map((e) => e.event), ["send.rejected", "send.requested"]);
});

test("approvals expire; approval needs an owner", async () => {
  const { env } = setup({ IMESSAGE_OWNER_HANDLE: OWNER, IMESSAGE_APPROVAL_TIMEOUT_HOURS: "0.0003" });
  const c = await connect(env);
  const held = await call(c, "send_message", { to: "+16305556666", text: "hi" });
  await until(async () => (await call(c, "get_send_status", { request_id: held.data.request_id })).data.status === "expired", 6000, "expiry");

  const { env: noOwner } = setup({ IMESSAGE_REQUIRE_APPROVAL: "all" });
  const c2 = await connect(noOwner);
  assert.match((await call(c2, "send_message", { to: "+13125550142", text: "hi" })).error, /IMESSAGE_OWNER_HANDLE isn't set/);
});

test("kill switch: PAUSE BOT holds everything until RESUME BOT", async () => {
  const { env, dbPath, sends } = setup({ IMESSAGE_OWNER_HANDLE: OWNER });
  const c = await connect(env);
  ownerSays(dbPath, "PAUSE BOT");
  await until(async () => (await call(c, "get_connector_status")).data.paused, 5000, "pause");

  const q = await call(c, "send_message", { to: "+13125550142", text: "held while paused", wait: false });
  await new Promise((r) => setTimeout(r, 1500));
  assert.equal((await call(c, "get_send_status", { request_id: q.data.request_id })).data.status, "queued");
  assert.equal(sends().filter((s) => s.text === "held while paused").length, 0);

  ownerSays(dbPath, "resume bot");
  await until(async () => (await call(c, "get_send_status", { request_id: q.data.request_id })).data.status === "delivered", 8000, "resume");
  assert.ok(ownerPrompts(sends).some((t) => t.startsWith("⏸️ Bot paused")));
  assert.ok(ownerPrompts(sends).some((t) => t.startsWith("▶️ Bot resumed")));
});

// ---------------------------------------------------------------- opt-outs

test("STOP opts people out, START opts them back in", async () => {
  const { env, dbPath, sends } = setup({ IMESSAGE_OPT_OUT_REPLY: "You're unsubscribed. Reply START to resume." });
  const c = await connect(env);
  const later = await call(c, "send_message", { to: "+17085550199", text: "follow-up", send_at: new Date(Date.now() + 60_000).toISOString() });

  const w = openWriter(dbPath);
  insertMessage(w, { chatId: 2, handleId: 2, service: "SMS", text: "STOP" });
  w.close();
  await until(async () => /opted out/.test((await call(c, "send_message", { to: "708-555-0199", text: "hi" })).error ?? ""), 5000, "opt-out");
  assert.equal((await call(c, "get_send_status", { request_id: later.data.request_id })).data.status, "cancelled");
  await until(() => sends().some((s) => s.target === "+17085550199" && s.text.startsWith("You're unsubscribed")), 5000, "confirmation");

  const w2 = openWriter(dbPath);
  insertMessage(w2, { chatId: 2, handleId: 2, service: "SMS", text: "start" });
  w2.close();
  await until(async () => (await call(c, "send_message", { to: "708-555-0199", text: "welcome back" })).data?.status === "delivered", 5000, "opt-in");

  // The agent can opt someone out; only the person (or the admin API) can undo it.
  assert.equal((await call(c, "opt_out", { handle: "(312) 555-0142", reason: "wrong number" })).data.opted_out, true);
  assert.match((await call(c, "send_message", { to: "+13125550142", text: "x" })).error, /opted out/);
  const events = (await call(c, "get_audit_log", { limit: 20 })).data.map((e) => e.event);
  for (const e of ["opt_out", "opt_out.confirmed", "opt_in"]) assert.ok(events.includes(e), `audit has ${e}`);
});

// ---------------------------------------------------------------- media

test("voice notes are transcribed through a Whisper-compatible API and cached", async () => {
  let calls = 0;
  let sawFile = false;
  const whisper = createServer((req, res) => {
    calls++;
    let body = "";
    req.on("data", (d) => (body += d)).on("end", () => {
      sawFile = body.includes('name="file"') && body.includes('name="model"') && req.headers.authorization === "Bearer sk-test";
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ text: "Running ten minutes late, sorry!" }));
    });
  });
  await new Promise((r) => whisper.listen(0, "127.0.0.1", r));
  cleanup.push(() => new Promise((r) => whisper.close(r)));

  const { env, dir, dbPath } = setup({
    IMESSAGE_TRANSCRIBE_URL: `http://127.0.0.1:${whisper.address().port}/v1/audio/transcriptions`,
    IMESSAGE_TRANSCRIBE_API_KEY: "sk-test",
  });
  const audio = join(dir, "Audio Message.m4a");
  writeFileSync(audio, Buffer.from("fake m4a audio"));
  const w = openWriter(dbPath);
  insertMessage(w, { chatId: 1, handleId: 1, text: "\uFFFC", files: [{ path: audio, mime: "audio/x-m4a", name: "Audio Message.m4a", size: 14 }] });
  w.close();

  const c = await connect(env);
  const { data: thread } = await call(c, "read_messages", { handle: "+13125550142" });
  const attId = thread.at(-1).attachments[0].id;
  const first = await call(c, "transcribe_attachment", { id: attId });
  assert.deepEqual(first.data, { id: attId, text: "Running ten minutes late, sorry!", cached: false });
  assert.ok(sawFile, "sent multipart file + model with the API key");
  assert.equal((await call(c, "transcribe_attachment", { id: attId })).data.cached, true);
  assert.equal(calls, 1);

  const photoId = thread.find((m) => m.attachments.some((a) => a.mime_type === "image/png")).attachments[0].id;
  assert.match((await call(c, "transcribe_attachment", { id: photoId })).error, /isn't audio/);
});

// ---------------------------------------------------------------- HTTP admin + multi-process

test("admin API approves with its own token; send events stream live", async () => {
  const { env } = setup({ IMESSAGE_OWNER_HANDLE: OWNER });
  const port = 19000 + Math.floor(Math.random() * 900);
  const proc = spawn(process.execPath, [entry, "--http"], {
    env: { ...process.env, ...env, IMESSAGE_HTTP_PORT: String(port), IMESSAGE_HTTP_TOKEN: "agent-token", IMESSAGE_ADMIN_TOKEN: "admin-token" },
    stdio: ["ignore", "ignore", "pipe"],
  });
  cleanup.push(() => proc.kill());
  await new Promise((ok) => proc.stderr.on("data", (d) => String(d).includes("listening") && ok()));
  const base = `http://127.0.0.1:${port}`;
  const agent = { Authorization: "Bearer agent-token" };
  const admin = { Authorization: "Bearer admin-token" };

  const stream = await fetch(`${base}/events?events=send.updated`, { headers: agent });
  const reader = stream.body.getReader();

  // Submit through MCP over HTTP
  const { StreamableHTTPClientTransport } = await import("@modelcontextprotocol/sdk/client/streamableHttp.js");
  const client = new Client({ name: "t", version: "0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: agent } }));
  const held = await call(client, "send_message", { to: "+16305557777", text: "via admin" });
  assert.equal(held.data.status, "awaiting_approval");

  assert.equal((await fetch(`${base}/admin/outbox`, { headers: agent })).status, 401); // agent token can't approve
  const pending = await (await fetch(`${base}/admin/outbox?status=awaiting_approval`, { headers: admin })).json();
  assert.equal(pending[0].request_id, held.data.request_id);
  const approved = await (await fetch(`${base}/admin/outbox/${held.data.request_id}/approve`, { method: "POST", headers: admin })).json();
  assert.equal(approved.status, "queued");

  let buffer = "";
  const deadline = Date.now() + 8000;
  while (!buffer.includes('"status":"delivered"') && Date.now() < deadline) buffer += new TextDecoder().decode((await reader.read()).value);
  await reader.cancel();
  assert.match(buffer, /event: send.updated\ndata: .*"status":"awaiting_approval"/);
  assert.match(buffer, /"status":"delivered"/);

  assert.deepEqual(await (await fetch(`${base}/admin/pause`, { method: "POST", headers: admin })).json(), { paused: true });
  const audit = await (await fetch(`${base}/admin/audit`, { headers: admin })).json();
  assert.equal(audit[0].event, "bot.paused");
  await client.close();

  const same = spawn(process.execPath, [entry, "--http"], { env: { ...process.env, ...env, IMESSAGE_HTTP_TOKEN: "x", IMESSAGE_ADMIN_TOKEN: "x", IMESSAGE_HTTP_PORT: String(port + 1) } });
  assert.equal(await new Promise((ok) => same.on("exit", ok)), 1);
});

test("two connector processes on the same data never double-send", async () => {
  const { env, sends } = setup();
  const a = await connect(env);
  const b = await connect(env); // e.g. stdio for one agent + HTTP for another
  const ids = [];
  for (let i = 0; i < 4; i++) ids.push((await call(i % 2 ? a : b, "send_message", { to: "+13125550142", text: `msg ${i}`, wait: false })).data.request_id);
  await until(async () => {
    const all = await Promise.all(ids.map(async (id) => (await call(a, "get_send_status", { request_id: id })).data.status));
    return all.every((s) => s === "delivered");
  }, 15_000, "all delivered");
  const texts = sends().map((s) => s.text).sort();
  assert.deepEqual(texts, ["msg 0", "msg 1", "msg 2", "msg 3"]);
});
