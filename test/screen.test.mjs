import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const entry = new URL("../dist/index.js", import.meta.url).pathname;
const helper = new URL("./fake-screen.mjs", import.meta.url).pathname;
chmodSync(helper, 0o755);

test("screen control uses its own token and can see, click, and type", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mac-screen-"));
  const port = 20000 + Math.floor(Math.random() * 900);
  const proc = spawn(process.execPath, [entry, "--http"], {
    env: {
      ...process.env,
      IMESSAGE_HTTP_TOKEN: "messages-token",
      IMESSAGE_ADMIN_TOKEN: "admin-token",
      MAC_SCREEN_TOKEN: "screen-token",
      MAC_SCREEN_HELPER: helper,
      IMESSAGE_HTTP_PORT: String(port),
      IMESSAGE_STATE_DIR: dir,
      IMESSAGE_DB_PATH: join(dir, "missing.db"),
    },
    stdio: ["ignore", "ignore", "pipe"],
  });
  try {
    await new Promise((ok, bad) => {
      proc.stderr.on("data", (chunk) => String(chunk).includes("listening") && ok());
      proc.on("exit", (code) => bad(new Error(`connector exited ${code}`)));
    });
    const base = `http://127.0.0.1:${port}`;
    assert.equal((await fetch(`${base}/screen/mcp`, { method: "POST", headers: { Authorization: "Bearer messages-token" }, body: "{}" })).status, 401);
    assert.equal((await fetch(`${base}/mcp`, { method: "POST", headers: { Authorization: "Bearer screen-token" }, body: "{}" })).status, 401);

    const client = new Client({ name: "screen-test", version: "0" });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/screen/mcp`), {
      requestInit: { headers: { Authorization: "Bearer screen-token" } },
    }));
    const tools = (await client.listTools()).tools.map((tool) => tool.name).sort();
    assert.deepEqual(tools, ["click", "move", "press_key", "screen_status", "screenshot", "scroll", "type_text"]);

    const status = await client.callTool({ name: "screen_status", arguments: {} });
    assert.match(status.content[0].text, /1280/);

    const shot = await client.callTool({ name: "screenshot", arguments: {} });
    assert.equal(shot.content[1].type, "image");
    assert.equal(shot.content[1].mimeType, "image/jpeg");

    const clicked = await client.callTool({ name: "click", arguments: { x: 40, y: 80 } });
    assert.match(clicked.content[0].text, /"command": "click"/);
    const typed = await client.callTool({ name: "type_text", arguments: { text: "hello" } });
    assert.match(typed.content[0].text, /"command": "type"/);
    await client.close();
  } finally {
    proc.kill();
  }
});

test("screen control stays off without MAC_SCREEN_TOKEN", async () => {
  const port = 21000 + Math.floor(Math.random() * 900);
  const proc = spawn(process.execPath, [entry, "--http"], {
    env: { ...process.env, IMESSAGE_HTTP_TOKEN: "messages-token", IMESSAGE_HTTP_PORT: String(port), MAC_SCREEN_TOKEN: "" },
    stdio: ["ignore", "ignore", "pipe"],
  });
  try {
    await new Promise((ok) => proc.stderr.on("data", (chunk) => String(chunk).includes("listening") && ok()));
    const res = await fetch(`http://127.0.0.1:${port}/screen/mcp`, {
      method: "POST",
      headers: { Authorization: "Bearer messages-token" },
      body: "{}",
    });
    assert.equal(res.status, 404);
  } finally {
    proc.kill();
  }
});
