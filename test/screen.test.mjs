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

async function start(env) {
  const port = 20000 + Math.floor(Math.random() * 1500);
  const proc = spawn(process.execPath, [entry, "--http"], {
    env: { ...process.env, IMESSAGE_HTTP_TOKEN: "messages-token", IMESSAGE_HTTP_PORT: String(port), ...env },
    stdio: ["ignore", "ignore", "pipe"],
  });
  await new Promise((ok, bad) => {
    proc.stderr.on("data", (chunk) => String(chunk).includes("listening") && ok());
    proc.on("exit", (code) => bad(new Error(`connector exited ${code}`)));
  });
  return { proc, base: `http://127.0.0.1:${port}` };
}

test("one connector exposes Messages tools and screen tools", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mac-screen-"));
  const { proc, base } = await start({
    MAC_SCREEN_CONTROL: "1",
    MAC_SCREEN_HELPER: helper,
    IMESSAGE_STATE_DIR: dir,
    IMESSAGE_DB_PATH: join(dir, "missing.db"),
  });
  try {
    const client = new Client({ name: "screen-test", version: "0" });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
      requestInit: { headers: { Authorization: "Bearer messages-token" } },
    }));
    const tools = (await client.listTools()).tools.map((tool) => tool.name);
    for (const name of ["list_chats", "send_message", "screenshot", "click", "type_text", "press_key"]) {
      assert.ok(tools.includes(name), name);
    }

    const status = await client.callTool({ name: "screen_status", arguments: {} });
    assert.match(status.content[0].text, /1280/);
    const shot = await client.callTool({ name: "screenshot", arguments: {} });
    assert.equal(shot.content[1].type, "image");
    const clicked = await client.callTool({ name: "click", arguments: { x: 40, y: 80 } });
    assert.match(clicked.content[0].text, /"command": "click"/);
    await client.close();
  } finally {
    proc.kill();
  }
});

test("screen tools stay off until screen control is enabled", async () => {
  const { proc, base } = await start({ MAC_SCREEN_CONTROL: "", MAC_SCREEN_TOKEN: "" });
  try {
    const client = new Client({ name: "screen-test", version: "0" });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
      requestInit: { headers: { Authorization: "Bearer messages-token" } },
    }));
    const tools = (await client.listTools()).tools.map((tool) => tool.name);
    assert.ok(tools.includes("list_chats"));
    assert.ok(!tools.includes("screenshot"));
    await client.close();
  } finally {
    proc.kill();
  }
});
