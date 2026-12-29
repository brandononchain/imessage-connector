import { after, test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createRelay, readConfig } from "../relay/lib/relay.js";
import { connectorTools } from "../scripts/relay-tools.mjs";

const macTools = JSON.parse(readFileSync(new URL("../relay/tools.json", import.meta.url), "utf8"));
const NOW = Date.parse("2026-01-01T12:00:00Z");
const config = readConfig({
  MAC_URL: "https://mac.test/mcp",
  RELAY_TOKEN_SHA256: createHash("sha256").update("mac-token").digest("hex"),
  GROK_BUILD_API_KEY: "api-key",
  GROK_BUILD_AGENT_ID: "bc-1",
});

const cleanup = [];
after(async () => {
  for (const fn of cleanup.reverse()) await fn();
});

/** A relay on localhost in front of a fake Mac and a fake agents API. */
async function setup(state) {
  const calls = { mac: [], wakes: 0 };
  const sse = (id, result) =>
    new Response(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id, result })}\n\n`, { headers: { "content-type": "text/event-stream" } });
  const fetch = async (url, init = {}) => {
    if (url === "https://mac.test/health") {
      if (!state.up) throw new Error("connect failed");
      return Response.json({ ok: true, database_readable: true });
    }
    if (url === "https://mac.test/mcp") {
      if (state.drop) throw new Error("socket closed");
      const body = JSON.parse(init.body);
      calls.mac.push({ body, auth: init.headers.authorization });
      if (body.method === "tools/list") return sse(body.id, { tools: [{ name: "list_chats", inputSchema: { type: "object" } }] });
      return sse(body.id, { content: [{ type: "text", text: "from the mac" }] });
    }
    assert.equal(init.headers.authorization, "Bearer api-key");
    if (state.apiStatus) return Response.json({ error: { code: "nope", message: "nope" } }, { status: state.apiStatus });
    if (url.endsWith("/agents/bc-1")) return Response.json({ status: state.agent ?? "IDLE", latestRunId: "run-1" });
    if (url.endsWith("/runs/run-1")) return Response.json({ createdAt: new Date(NOW - (state.lastRunAgoMs ?? 3_600_000)).toISOString() });
    if (url.endsWith("/runs") && init.method === "POST") {
      calls.wakes++;
      if (state.busy) return Response.json({ error: { code: "agent_busy", message: "busy" } }, { status: 409 });
      return Response.json({ run: { id: "run-2" } });
    }
    throw new Error(`unexpected ${url}`);
  };
  const relay = createRelay({ config, macTools, fetch, now: () => NOW });
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const out = await relay(
      new Request(`http://relay${req.url}`, { method: req.method, headers: req.headers, ...(req.method === "POST" ? { body: Buffer.concat(chunks) } : {}) }),
    );
    res.writeHead(out.status, Object.fromEntries(out.headers));
    res.end(Buffer.from(await out.arrayBuffer()));
  });
  await new Promise((ok) => server.listen(0, "127.0.0.1", ok));
  const url = `http://127.0.0.1:${server.address().port}/mcp`;
  const client = new Client({ name: "relay-test", version: "0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers: { Authorization: "Bearer mac-token" } } }));
  cleanup.push(async () => {
    await client.close();
    server.close();
  });
  const call = async (name) => {
    const res = await client.callTool({ name, arguments: {} });
    return res.isError ? { error: res.content[0].text } : (res.structuredContent ?? res.content[0].text);
  };
  return { client, call, calls, url };
}

test("relay: bundled tool list matches the connector (run npm run relay:tools)", async () => {
  assert.deepEqual(macTools, await connectorTools());
});

test("relay: rejects a wrong token", async () => {
  const { url, calls } = await setup({ up: true });
  for (const headers of [{}, { authorization: "Bearer wrong" }]) {
    const res = await fetch(url, { method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "wake_mac" } }) });
    assert.equal(res.status, 401);
  }
  assert.equal(calls.mac.length, 0);
});

test("relay: forwards to an awake Mac with the caller's token", async () => {
  const { client, call, calls } = await setup({ up: true });
  assert.deepEqual((await client.listTools()).tools.map((t) => t.name), ["mac_status", "wake_mac", "list_chats"]);
  assert.equal(await call("list_chats"), "from the mac");
  assert.equal(calls.mac.at(-1).auth, "Bearer mac-token");
  assert.equal((await call("wake_mac")).state, "awake");
  assert.equal(calls.wakes, 0);
});

test("relay: lists tools and wakes the Mac while it is off", async () => {
  const state = { up: false };
  const { client, call, calls } = await setup(state);
  const names = (await client.listTools()).tools.map((t) => t.name);
  for (const n of ["wake_mac", "send_message", "screenshot"]) assert.ok(names.includes(n), n);
  assert.match((await call("send_message")).error, /did not run.*wake_mac/);
  assert.equal((await call("mac_status")).state, "off");
  assert.equal((await call("wake_mac")).state, "starting");
  assert.equal(calls.wakes, 1);
  state.lastRunAgoMs = 60_000;
  assert.equal((await call("wake_mac")).state, "starting");
  assert.equal((await call("mac_status")).state, "starting");
  assert.equal(calls.wakes, 1, "a second wake while booting must not spend another turn");
});

test("relay: a running or busy agent counts as starting", async () => {
  const active = await setup({ up: false, agent: "ACTIVE" });
  assert.equal((await active.call("wake_mac")).state, "starting");
  assert.equal(active.calls.wakes, 0);
  const busy = await setup({ up: false, busy: true });
  assert.equal((await busy.call("wake_mac")).state, "starting");
});

test("relay: failures say what to fix", async () => {
  assert.match((await (await setup({ up: false, apiStatus: 401 })).call("wake_mac")).error, /GROK_BUILD_API_KEY/);
  assert.match((await (await setup({ up: false, apiStatus: 404 })).call("wake_mac")).error, /GROK_BUILD_AGENT_ID/);
  assert.match((await (await setup({ up: false, agent: "ARCHIVED" })).call("wake_mac")).error, /archived/);
  assert.match((await (await setup({ up: true, drop: true })).call("send_message")).error, /may have run/);
  assert.throws(() => readConfig({ MAC_URL: "https://mac.test" }), /RELAY_TOKEN_SHA256/);
});
