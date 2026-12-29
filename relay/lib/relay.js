import { createHash, timingSafeEqual } from "node:crypto";

const PROTOCOLS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];
const AGENTS_API = "https://api.cursor.com/v1/agents";
/** A wake that was requested this recently is still booting, so asking again would only spend another agent turn. */
const WAKE_COOLDOWN_MS = 10 * 60_000;

const WAKE_PROMPT =
  "Automatic wake from the Mac relay: Grok Bot needs this Mac. Wait until http://127.0.0.1:8787/health answers " +
  '{"ok":true}. If it still does not after 5 minutes, run `launchctl kickstart -k gui/$(id -u)/com.imessage-connector` ' +
  "and check once more. Then reply with one short line saying whether the connector is up, and end your turn. Do nothing else.";

const RELAY_TOOLS = [
  {
    name: "mac_status",
    title: "Mac status",
    description:
      "Whether the Mac behind these tools is awake, starting or off. Works while the Mac is off. " +
      "After wake_mac, call this about once a minute until state is awake.",
    inputSchema: { type: "object", properties: {} },
    annotations: { readOnlyHint: true },
  },
  {
    name: "wake_mac",
    title: "Wake the Mac",
    description:
      "Power on the Mac behind these tools. Works while the Mac is off. Returns right away; starting takes about 6 minutes, " +
      "so poll mac_status and then retry the original tool. Uses one paid agent turn, so call it only when a task needs the Mac.",
    inputSchema: { type: "object", properties: {} },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
  },
];

const json = (body, status = 200, headers = {}) => Response.json(body, { status, headers });
const rpcResult = (id, result) => json({ jsonrpc: "2.0", id, result });
const rpcError = (id, code, message, status = 200) => json({ jsonrpc: "2.0", id: id ?? null, error: { code, message } }, status);
const toolResult = (id, data) => rpcResult(id, { content: [{ type: "text", text: JSON.stringify(data, null, 2) }], structuredContent: data });
const toolError = (id, message) => rpcResult(id, { content: [{ type: "text", text: message }], isError: true });

export function readConfig(env) {
  const config = {
    macUrl: (env.MAC_URL ?? "").replace(/\/+$/, "").replace(/\/mcp$/, ""),
    tokenHash: (env.RELAY_TOKEN_SHA256 ?? "").toLowerCase(),
    apiKey: env.GROK_BUILD_API_KEY || null,
    agentId: env.GROK_BUILD_AGENT_ID || null,
  };
  if (!/^https?:\/\//.test(config.macUrl)) throw new Error("Set MAC_URL to the Mac's public address, such as https://my-mac.example.ts.net.");
  if (!/^[0-9a-f]{64}$/.test(config.tokenHash)) throw new Error("Set RELAY_TOKEN_SHA256 to the SHA-256 of IMESSAGE_HTTP_TOKEN, in hex.");
  return config;
}

/**
 * An MCP endpoint that stays up while the Mac is off. It forwards to the Mac when the Mac is awake,
 * and otherwise still lists the tools and can power the Mac on.
 */
export function createRelay({ config, macTools, fetch = globalThis.fetch, now = Date.now }) {
  const authorized = (req) => {
    const token = /^Bearer (.+)$/i.exec(req.headers.get("authorization") ?? "")?.[1];
    if (!token) return false;
    return timingSafeEqual(createHash("sha256").update(token).digest(), Buffer.from(config.tokenHash, "hex"));
  };

  /** Any answer from the connector counts, even one that says the Messages database is unreadable: screen tools still work then. */
  async function health() {
    try {
      const res = await fetch(`${config.macUrl}/health`, { signal: AbortSignal.timeout(8_000), cache: "no-store" });
      const body = await res.json();
      return typeof body?.ok === "boolean" ? body : null;
    } catch {
      return null;
    }
  }

  const forward = (req, raw) =>
    fetch(`${config.macUrl}/mcp`, {
      method: "POST",
      headers: {
        authorization: req.headers.get("authorization"),
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        ...(req.headers.get("mcp-protocol-version") ? { "mcp-protocol-version": req.headers.get("mcp-protocol-version") } : {}),
      },
      body: raw,
    });

  async function agentApi(path = "", init = {}) {
    if (!config.apiKey || !config.agentId) {
      throw new Error("The relay can't wake the Mac yet: GROK_BUILD_API_KEY or GROK_BUILD_AGENT_ID is not set on it.");
    }
    const res = await fetch(`${AGENTS_API}/${config.agentId}${path}`, {
      ...init,
      headers: { authorization: `Bearer ${config.apiKey}`, "content-type": "application/json" },
      signal: AbortSignal.timeout(20_000),
    });
    const body = await res.json().catch(() => ({}));
    if (res.ok) return body;
    const err = new Error(
      res.status === 401 || res.status === 403
        ? "The wake request was refused: the relay's GROK_BUILD_API_KEY is invalid, expired or lacks permission to run agents."
        : res.status === 404
          ? "The wake request failed: this API key can't see the cloud agent in GROK_BUILD_AGENT_ID."
          : `The wake request failed (${res.status}): ${body?.error?.message ?? "no details"}`,
    );
    err.code = body?.error?.code;
    throw err;
  }

  /** The Mac runs while its cloud agent has a turn, and for a while after. */
  async function starting() {
    const agent = await agentApi();
    if (agent.status === "ARCHIVED") throw new Error("The cloud agent that owns this Mac is archived, so it can't be woken. Unarchive it first.");
    if (agent.status === "ACTIVE") return true;
    if (!agent.latestRunId) return false;
    const run = await agentApi(`/runs/${agent.latestRunId}`);
    return now() - Date.parse(run.createdAt) < WAKE_COOLDOWN_MS;
  }

  const awake = (h) => ({ state: "awake", messages_readable: h.database_readable === true });
  const booting = { state: "starting", next: "Call mac_status in about a minute. Starting takes about 6 minutes." };

  async function macStatus() {
    const h = await health();
    if (h) return awake(h);
    return (await starting()) ? booting : { state: "off", next: "Call wake_mac to power it on." };
  }

  async function wakeMac() {
    const h = await health();
    if (h) return awake(h);
    if (await starting()) return booting;
    try {
      await agentApi("/runs", { method: "POST", body: JSON.stringify({ prompt: { text: WAKE_PROMPT } }) });
    } catch (err) {
      if (err.code !== "agent_busy") throw err;
    }
    return booting;
  }

  /** The Mac's live list reflects its settings (read-only, screen control). The bundled one covers the time it is off. */
  async function listTools(req, raw) {
    if (!(await health())) return macTools;
    try {
      const res = await forward(req, raw);
      const text = await res.text();
      const data = res.headers.get("content-type")?.includes("text/event-stream")
        ? text.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5)).join("")
        : text;
      return JSON.parse(data).result?.tools ?? macTools;
    } catch {
      return macTools;
    }
  }

  return async function handle(req) {
    if (req.method !== "POST") return new Response(null, { status: 405, headers: { allow: "POST" } });
    if (!authorized(req)) return json({ error: "unauthorized" }, 401);
    const raw = await req.text();
    let msg;
    try {
      msg = JSON.parse(raw);
    } catch {
      return rpcError(null, -32700, "Parse error", 400);
    }
    if (!msg || typeof msg !== "object" || Array.isArray(msg) || typeof msg.method !== "string") {
      return rpcError(null, -32600, "Send one JSON-RPC request per call.", 400);
    }
    const { id, method, params } = msg;
    if (id === undefined) return new Response(null, { status: 202 });

    if (method === "initialize") {
      const asked = params?.protocolVersion;
      return rpcResult(id, {
        protocolVersion: PROTOCOLS.includes(asked) ? asked : PROTOCOLS[0],
        capabilities: { tools: {} },
        serverInfo: { name: "imessage-connector-relay", version: "1.0.0" },
        instructions: "These tools run on a Mac that can be powered off. If a tool says the Mac is off, call wake_mac, poll mac_status until it is awake, then retry.",
      });
    }
    if (method === "ping") return rpcResult(id, {});
    if (method === "tools/list") return rpcResult(id, { tools: [...RELAY_TOOLS, ...(await listTools(req, raw))] });
    if (method !== "tools/call") return rpcError(id, -32601, `Method not found: ${method}`);

    const own = { mac_status: macStatus, wake_mac: wakeMac }[params?.name];
    if (own) {
      try {
        return toolResult(id, await own());
      } catch (err) {
        return toolError(id, err.message);
      }
    }

    // Checked first so "the Mac is off" always means the call never reached it, and a text can be retried safely.
    if (!(await health())) {
      return toolError(id, "The Mac is off or still starting, so this did not run. Call wake_mac, poll mac_status until state is awake, then retry.");
    }
    try {
      const res = await forward(req, raw);
      return new Response(res.body, {
        status: res.status,
        headers: { "content-type": res.headers.get("content-type") ?? "application/json", "cache-control": "no-store" },
      });
    } catch {
      return toolError(id, "The connection to the Mac dropped during this call, so it may have run. Check list_outbox or take a screenshot before retrying.");
    }
  };
}
