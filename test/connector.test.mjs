import { test, after } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { createHmac } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { attributedBody, buildFixture, insertMessage, LONG_TEXT, openWriter, PNG, TIMES } from "./fixture.mjs";
import { decodeAttributedBody } from "../dist/attributedBody.js";
import { normalizeHandle } from "../dist/handles.js";
import { buildOsascriptArgs } from "../dist/send.js";

const entry = new URL("../dist/index.js", import.meta.url).pathname;
const fakeOsascript = new URL("./fake-osascript.mjs", import.meta.url).pathname;
chmodSync(fakeOsascript, 0o755);

const cleanup = [];
after(async () => {
  for (const fn of cleanup.reverse()) await fn();
});

/** Fresh Messages database + outbox for each test. */
function setup() {
  const dir = mkdtempSync(join(tmpdir(), "imsg-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const dbPath = buildFixture(dir);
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
  };
  const sends = () =>
    existsSync(env.IMESSAGE_FAKE_LOG) ? readFileSync(env.IMESSAGE_FAKE_LOG, "utf8").trim().split("\n").map(JSON.parse) : [];
  return { dir, dbPath, env, sends };
}

async function connect(env) {
  const client = new Client({ name: "test", version: "0" });
  await client.connect(
    new StdioClientTransport({ command: process.execPath, args: [entry], env: { ...process.env, ...env }, stderr: "ignore" }),
  );
  cleanup.push(() => client.close().catch(() => {}));
  return client;
}
async function call(client, name, args = {}) {
  const res = await client.callTool({ name, arguments: args }, undefined, { timeout: 60_000 });
  if (res.isError) return { error: res.content[0].text, res };
  return { data: JSON.parse(res.content[0].text), res };
}

test("helpers: handles, attributedBody, AppleScript args", () => {
  assert.equal(normalizeHandle("(312) 555-0142"), "+13125550142");
  assert.equal(normalizeHandle("Sam@Example.com"), "sam@example.com");
  assert.equal(decodeAttributedBody(attributedBody(LONG_TEXT)), LONG_TEXT);
  assert.equal(decodeAttributedBody(null), null);
  const evil = '"; do shell script "rm -rf ~';
  const args = buildOsascriptArgs({ to: "+1312", service: "SMS", text: evil, files: ["/a.jpg"] });
  assert.deepEqual(args.slice(2), ["person", "SMS", "+1312", evil, "/a.jpg"]); // argv, never spliced into the script
  assert.ok(!args[1].includes("rm -rf"));
});

test("tool list; read-only hides send_message", async () => {
  const { env } = setup();
  const c = await connect(env);
  const names = (await c.listTools()).tools.map((t) => t.name).sort();
  assert.deepEqual(names, [
    "cancel_send", "get_attachment", "get_audit_log", "get_connector_status", "get_latest_message_id",
    "get_message", "get_send_status", "icloud_relogin", "icloud_status", "list_chats", "list_outbox", "opt_out", "read_messages",
    "search_contacts", "search_messages", "send_message", "transcribe_attachment", "wait_for_messages",
  ]);
  const prompts = (await c.listPrompts()).prompts.map((p) => p.name).sort();
  assert.deepEqual(prompts, ["follow_ups", "inbox_triage", "outreach"]);
  const ro = await connect({ ...env, IMESSAGE_READ_ONLY: "1" });
  const roTools = (await ro.listTools()).tools.map((t) => t.name);
  for (const t of ["send_message", "cancel_send", "opt_out"]) assert.ok(!roTools.includes(t));
});

test("reading: chats, threads, search, attachments", async () => {
  const { env } = setup();
  const c = await connect(env);

  const { data: chats } = await call(c, "list_chats");
  assert.equal(chats[0].chat_id, "iMessage;-;+13125550142"); // the photo is newest
  assert.equal(chats.find((x) => x.is_group).name, "Fleet team");
  assert.equal(chats.find((x) => x.service === "SMS").last_message, LONG_TEXT);

  const { data: thread } = await call(c, "read_messages", { handle: "312-555-0142" });
  assert.deepEqual(thread.map((m) => m.text), ["Are we still on for Tuesday?", "Yes, 10am at the dealership", null]);
  assert.equal(thread[1].from, "me");
  assert.ok(Math.abs(Date.parse(thread[0].sent_at) - TIMES.first) < 1000);
  const photoMsg = thread[2];
  assert.equal(photoMsg.attachments.length, 2);
  assert.equal(photoMsg.attachments[0].downloaded, true);
  assert.equal(photoMsg.attachments[1].downloaded, false);

  const { data: hits } = await call(c, "search_messages", { query: "silverado" });
  assert.equal(hits.length, 1);

  const { res } = await call(c, "get_attachment", { id: photoMsg.attachments[0].id });
  assert.equal(res.content[1].type, "image");
  assert.equal(res.content[1].mimeType, "image/png");
  assert.deepEqual(Buffer.from(res.content[1].data, "base64"), PNG);

  const missing = await call(c, "get_attachment", { id: photoMsg.attachments[1].id });
  assert.match(missing.error, /still be downloading/);
});

test("send to a brand-new iMessage number", async () => {
  const { env, sends } = setup();
  const c = await connect(env);
  const { data, error } = await call(c, "send_message", { to: "(773) 555-0123", text: "Hi, it's Brandon from Rizza" });
  assert.equal(error, undefined);
  assert.equal(data.status, "delivered");
  assert.equal(data.service, "iMessage");
  assert.equal(data.new_recipient, true);
  assert.equal(data.fell_back_to_sms, false);
  assert.equal(data.messages[0].text, "Hi, it's Brandon from Rizza");
  assert.deepEqual(sends().map((s) => [s.mode, s.service, s.target]), [["person", "iMessage", "+17735550123"]]);

  // Now it has history: the next send reuses iMessage.
  const again = await call(c, "send_message", { to: "+17735550123", text: "Following up" });
  assert.equal(again.data.new_recipient, false);
});

test("new number not on iMessage falls back to SMS", async () => {
  const { env, sends } = setup();
  const c = await connect(env);
  const { data } = await call(c, "send_message", { to: "+16305550000", text: "Your quote is ready" });
  assert.equal(data.status, "delivered");
  assert.equal(data.service, "SMS");
  assert.equal(data.fell_back_to_sms, true);
  assert.deepEqual(sends().map((s) => s.service), ["iMessage", "SMS"]);

  // Forcing iMessage reports the failure instead of falling back.
  const forced = await call(c, "send_message", { to: "+16305550000", text: "x", service: "iMessage" });
  assert.equal(forced.data.status, "failed");
  assert.match(forced.data.note, /isn't on iMessage/);

  // Known SMS contact goes straight to SMS.
  const known = await call(c, "send_message", { to: "708-555-0199", text: "Hi" });
  assert.equal(known.data.service, "SMS");
  assert.equal(known.data.fell_back_to_sms, false);

  const broken = await call(c, "send_message", { to: "+15550009999", text: "x" });
  assert.equal(broken.data.status, "failed");
  assert.match(broken.data.error, /Can't get participant/);
});

test("send attachments by base64 and URL, to a group chat", async () => {
  const { env, sends } = setup();
  const files = createServer((req, res) => res.writeHead(200, { "content-type": "application/pdf" }).end("%PDF-1.4 fake"));
  await new Promise((r) => files.listen(0, "127.0.0.1", r));
  cleanup.push(() => new Promise((r) => files.close(r)));
  const url = `http://127.0.0.1:${files.address().port}/docs/window-sticker`;

  const c = await connect(env);
  const { data, error } = await call(c, "send_message", {
    chat_id: "iMessage;+;chat987654321",
    text: "Here's the sticker and a photo",
    attachments: [{ url }, { data_base64: PNG.toString("base64"), filename: "lot.png" }],
  });
  assert.equal(error, undefined);
  assert.equal(data.status, "delivered");
  assert.equal(data.messages.length, 3);
  const [sent] = sends();
  assert.equal(sent.mode, "chat");
  assert.deepEqual(sent.files.map((f) => f.split("/").pop()), ["window-sticker.pdf", "lot.png"]);
  assert.ok(sent.files.every((f) => f.startsWith(env.IMESSAGE_OUTBOX_DIR)));
  assert.equal(readFileSync(sent.files[0], "utf8"), "%PDF-1.4 fake");

  const bad = await call(c, "send_message", { to: "+13125550142", attachments: [{ data_base64: "AAAA" }] });
  assert.match(bad.error, /filename is required/);
});

test("guards: allowlist and new-recipient cap", async () => {
  const { env } = setup();
  const c = await connect({ ...env, IMESSAGE_ALLOWED_RECIPIENTS: "+13125550142" });
  assert.match((await call(c, "send_message", { to: "+17085550199", text: "hi" })).error, /isn't in IMESSAGE_ALLOWED/);
  assert.match((await call(c, "send_message", { chat_id: "iMessage;+;chat987654321", text: "hi" })).error, /sam@example.com/);

  // Fixture already has one first-time recipient in the last 24h (+17085550199).
  const capped = await connect({ ...env, IMESSAGE_MAX_NEW_RECIPIENTS_PER_DAY: "1" });
  assert.match((await call(capped, "send_message", { to: "+17735550123", text: "hi" })).error, /new people in the last 24 hours/);
  assert.equal((await call(capped, "send_message", { to: "+13125550142", text: "hi" })).data.status, "delivered");
});

test("wait_for_messages returns the moment a text arrives", async () => {
  const { env, dbPath } = setup();
  const c = await connect(env);
  const started = Date.now();
  const waiting = call(c, "wait_for_messages", { timeout_seconds: 20 });
  setTimeout(() => {
    const w = openWriter(dbPath);
    insertMessage(w, { chatId: 1, handleId: 1, text: "Running 10 min late" });
    w.close();
  }, 500);
  const { data } = await waiting;
  assert.equal(data.messages.length, 1);
  assert.equal(data.messages[0].text, "Running 10 min late");
  assert.equal(data.next_since_id, data.messages[0].id);
  assert.ok(Date.now() - started < 3000, `took ${Date.now() - started}ms`);

  const empty = await call(c, "wait_for_messages", { since_id: data.next_since_id, timeout_seconds: 1 });
  assert.deepEqual(empty.data.messages, []);
});

test("HTTP mode: auth, live event stream, webhook, attachment download", async () => {
  const { env, dbPath } = setup();
  const hooks = [];
  const receiver = createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d)).on("end", () => {
      hooks.push({ body, sig: req.headers["x-imessage-signature"] });
      res.end("ok");
    });
  });
  await new Promise((r) => receiver.listen(0, "127.0.0.1", r));
  cleanup.push(() => new Promise((r) => receiver.close(r)));

  const port = 18000 + Math.floor(Math.random() * 1000);
  const proc = spawn(process.execPath, [entry, "--http"], {
    env: {
      ...process.env, ...env, IMESSAGE_HTTP_PORT: String(port), IMESSAGE_HTTP_TOKEN: "s3cret",
      IMESSAGE_WEBHOOK_URL: `http://127.0.0.1:${receiver.address().port}/hook`, IMESSAGE_WEBHOOK_SECRET: "hooksecret",
    },
    stdio: ["ignore", "ignore", "pipe"],
  });
  cleanup.push(() => proc.kill());
  await new Promise((ok) => proc.stderr.on("data", (d) => String(d).includes("listening") && ok()));

  const base = `http://127.0.0.1:${port}`;
  const auth = { Authorization: "Bearer s3cret" };
  assert.equal((await fetch(`${base}/health`)).status, 200);
  assert.equal((await fetch(`${base}/mcp`, { method: "POST", body: "{}" })).status, 401);
  assert.equal((await fetch(`${base}/events`)).status, 401);

  // Open the live stream, then a text arrives.
  const stream = await fetch(`${base}/events`, { headers: auth });
  const reader = stream.body.getReader();
  const w = openWriter(dbPath);
  const newId = insertMessage(w, { chatId: 2, handleId: 2, service: "SMS", text: "Is the Escalade still available?" });
  w.close();

  let buffer = "";
  const deadline = Date.now() + 5000;
  while (!buffer.includes("event: message") && Date.now() < deadline) buffer += new TextDecoder().decode((await reader.read()).value);
  await reader.cancel();
  assert.match(buffer, new RegExp(`id: ${newId}\\nevent: message\\ndata: .*Escalade`));

  // Reconnecting with Last-Event-ID replays what was missed.
  const replay = await fetch(`${base}/events`, { headers: { ...auth, "Last-Event-ID": String(newId - 1) } });
  const r2 = replay.body.getReader();
  let b2 = "";
  while (!b2.includes("Escalade")) b2 += new TextDecoder().decode((await r2.read()).value);
  await r2.cancel();

  // Webhook got it too, signed.
  while (!hooks.length && Date.now() < deadline + 2000) await new Promise((r) => setTimeout(r, 100));
  const hook = hooks[0];
  assert.equal(JSON.parse(hook.body).message.text, "Is the Escalade still available?");
  assert.equal(hook.sig, `sha256=${createHmac("sha256", "hooksecret").update(hook.body).digest("hex")}`);

  // MCP over HTTP, then raw attachment download.
  const client = new Client({ name: "test", version: "0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: auth } }));
  const { data: thread } = await call(client, "read_messages", { chat_id: "iMessage;-;+13125550142" });
  await client.close();
  const attId = thread.at(-1).attachments[0].id;
  const file = await fetch(`${base}/attachments/${attId}`, { headers: auth });
  assert.equal(file.headers.get("content-type"), "image/png");
  assert.deepEqual(Buffer.from(await file.arrayBuffer()), PNG);
  assert.equal((await fetch(`${base}/attachments/${attId + 1}`, { headers: auth })).status, 409);
});

test("HTTP mode refuses to start without a token", async () => {
  const proc = spawn(process.execPath, [entry, "--http"], { env: { ...process.env, IMESSAGE_HTTP_TOKEN: "", IMESSAGE_DB_PATH: "/nonexistent" } });
  assert.equal(await new Promise((ok) => proc.on("exit", ok)), 1);
});
