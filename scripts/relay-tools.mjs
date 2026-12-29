// Writes relay/tools.json, the tool list the relay serves while the Mac is off.
// Run `npm run relay:tools` after changing any tool.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const path = (relative) => fileURLToPath(new URL(relative, import.meta.url));

export async function connectorTools() {
  const dir = mkdtempSync(join(tmpdir(), "relay-tools-"));
  const client = new Client({ name: "relay-tools", version: "0" });
  try {
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [path("../dist/index.js")],
        env: { PATH: process.env.PATH, HOME: dir, IMESSAGE_STATE_DIR: dir, IMESSAGE_DB_PATH: join(dir, "none.db"), MAC_SCREEN_CONTROL: "1" },
        stderr: "ignore",
      }),
    );
    return (await client.listTools()).tools;
  } finally {
    await client.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  writeFileSync(path("../relay/tools.json"), JSON.stringify(await connectorTools(), null, 2) + "\n");
}
