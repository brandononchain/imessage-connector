#!/usr/bin/env node
import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createReadStream } from "node:fs";
import { timingSafeEqual } from "node:crypto";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { mimeFor } from "./attachments.js";
import { normalizeHandle } from "./handles.js";
import { icloudStatus, repairICloud, saveICloudPassword, startICloudWatch } from "./icloud.js";
import { loadConfig } from "./config.js";
import { createRuntime, type BusEvent, type Runtime } from "./runtime.js";
import { createServer, VERSION } from "./server.js";
import type { SendStatus } from "./state.js";

if (process.argv.includes("--version")) {
  console.log(VERSION);
  process.exit(0);
}

const icloudCommand = process.argv[2];
if (icloudCommand === "icloud-save" || icloudCommand === "icloud-status" || icloudCommand === "icloud-repair") {
  const config = loadConfig();
  try {
    const result =
      icloudCommand === "icloud-save"
        ? await saveICloudPassword()
        : icloudCommand === "icloud-repair"
          ? await repairICloud(config, { force: true })
          : await icloudStatus(config);
    console.log(JSON.stringify(result, null, 2));
  } catch (err) {
    console.error((err as Error).message);
    process.exit(1);
  }
  process.exit(0);
}

async function readBody(req: IncomingMessage, limit = 150 * 1024 * 1024): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  // Generous default: send_message can carry base64 attachments.
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new Error("Request too large");
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function bearer(req: IncomingMessage, token: string): boolean {
  const given = Buffer.from(req.headers.authorization ?? "");
  const wanted = Buffer.from(`Bearer ${token}`);
  return given.length === wanted.length && timingSafeEqual(given, wanted);
}

const sendJson = (res: ServerResponse, status: number, data: unknown) =>
  res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(data));

/** MCP over Streamable HTTP (stateless: one MCP server per request, sharing one runtime). */
async function handleMcp(rt: Runtime, req: IncomingMessage, res: ServerResponse) {
  if (req.method !== "POST") return res.writeHead(405, { allow: "POST" }).end();
  try {
    const raw = await readBody(req);
    const body = raw ? JSON.parse(raw) : undefined;
    const server = createServer(rt);
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on("close", () => {
      void transport.close();
      void server.close();
    });
    await server.connect(transport);
    await transport.handleRequest(req, res, body);
  } catch (err) {
    if (!res.headersSent) sendJson(res, 400, { error: (err as Error).message });
  }
}

const DEFAULT_EVENTS = ["message.received", "send.updated", "opt_out", "opt_in", "bot.paused", "bot.resumed"];

/**
 * Server-Sent Events stream. New texts arrive as `event: message` with the message id as the
 * SSE id, so reconnects resume from Last-Event-ID (or ?since=<id>) without gaps. Queue changes,
 * opt-outs and pause/resume arrive as their own event types.
 */
function handleEvents(rt: Runtime, req: IncomingMessage, res: ServerResponse, url: URL) {
  const types = new Set(url.searchParams.get("events")?.split(",").map((s) => s.trim()).filter(Boolean) ?? DEFAULT_EVENTS);
  if (url.searchParams.get("include_from_me") === "1") types.add("message.sent");
  const resume = Number(req.headers["last-event-id"] ?? url.searchParams.get("since") ?? 0);

  res.writeHead(200, {
    "content-type": "text/event-stream",
    "cache-control": "no-cache",
    connection: "keep-alive",
    "x-accel-buffering": "no",
  });
  res.write("retry: 3000\n\n");

  let lastMessage = resume;
  const push = (e: BusEvent) => {
    if (!types.has(e.type)) return;
    if (e.type === "message.received" || e.type === "message.sent") {
      if (e.message.id <= lastMessage) return;
      lastMessage = e.message.id;
      res.write(`id: ${e.message.id}\nevent: message\ndata: ${JSON.stringify(e.message)}\n\n`);
    } else {
      const data = e.type === "send.updated" ? e.send : e;
      res.write(`event: ${e.type}\ndata: ${JSON.stringify(data)}\n\n`);
    }
  };

  rt.bus.on("event", push);
  if (resume > 0) {
    try {
      for (const m of rt.db().messagesAfter(resume, 1000)) push({ type: m.is_from_me ? "message.sent" : "message.received", message: m });
    } catch (err) {
      res.write(`event: error\ndata: ${JSON.stringify({ error: (err as Error).message })}\n\n`);
    }
  }
  const heartbeat = setInterval(() => res.write(": ping\n\n"), 25_000);
  req.on("close", () => {
    clearInterval(heartbeat);
    rt.bus.off("event", push);
  });
}

/** Raw download for attachments too big to return through MCP. */
function handleAttachment(rt: Runtime, res: ServerResponse, id: number) {
  const att = Number.isInteger(id) ? rt.db().getAttachment(id) : null;
  if (!att) return sendJson(res, 404, { error: "no such attachment" });
  if (!att.path || !att.downloaded) return sendJson(res, 409, { error: "not downloaded to this Mac yet" });
  const name = att.name ?? "attachment";
  res.writeHead(200, {
    "content-type": att.mime_type ?? mimeFor(name),
    "content-disposition": `attachment; filename*=UTF-8''${encodeURIComponent(name)}`,
  });
  createReadStream(att.path).pipe(res);
}

/**
 * Admin API for a dashboard or your own scripts: approve, reject, pause, audit. It uses its own
 * token (IMESSAGE_ADMIN_TOKEN), so an agent holding the MCP token can never approve its own sends.
 */
async function handleAdmin(rt: Runtime, req: IncomingMessage, res: ServerResponse, url: URL) {
  const path = url.pathname.replace(/^\/admin/, "");
  const method = req.method ?? "GET";
  const by = "admin api";

  if (method === "GET" && path === "/outbox") {
    const status = url.searchParams.get("status")?.split(",").filter(Boolean) as SendStatus[] | undefined;
    return sendJson(res, 200, rt.outbox.list(status ?? null, Number(url.searchParams.get("limit") ?? 100)));
  }
  const action = path.match(/^\/outbox\/([\w-]+)\/(approve|reject|cancel)$/);
  if (method === "POST" && action) {
    const [, id, verb] = action;
    const item = verb === "approve" ? rt.outbox.approve(id, by) : verb === "reject" ? rt.outbox.reject(id, by) : rt.outbox.cancel(id, by);
    return sendJson(res, 200, rt.outbox.view(item));
  }
  if (method === "POST" && (path === "/pause" || path === "/resume")) {
    const paused = path === "/pause";
    rt.state.set("paused", paused ? 1 : 0);
    rt.state.audit(paused ? "bot.paused" : "bot.resumed", { detail: { by } });
    rt.bus.emit("event", { type: paused ? "bot.paused" : "bot.resumed" } satisfies BusEvent);
    return sendJson(res, 200, { paused });
  }
  if (method === "GET" && path === "/audit") {
    return sendJson(res, 200, rt.state.auditLog({ limit: Number(url.searchParams.get("limit") ?? 100) }));
  }
  if (method === "GET" && path === "/opt-outs") return sendJson(res, 200, rt.state.listOptOuts());
  const optOut = path.match(/^\/opt-outs\/(.+)$/);
  if (method === "DELETE" && optOut) {
    const handle = normalizeHandle(decodeURIComponent(optOut[1]));
    const removed = rt.state.removeOptOut(handle);
    if (removed) rt.state.audit("opt_in", { handle, detail: { by } });
    return sendJson(res, removed ? 200 : 404, { handle, removed });
  }
  sendJson(res, 404, { error: "not found" });
}

function startHttp(rt: Runtime): void {
  const { host, port, token, adminToken } = rt.config.http;
  if (!token) {
    console.error("Set IMESSAGE_HTTP_TOKEN before using --http. Anyone who can reach the port could read your texts.");
    process.exit(1);
  }
  if (adminToken && adminToken === token) {
    console.error("IMESSAGE_ADMIN_TOKEN must differ from IMESSAGE_HTTP_TOKEN, or an agent could approve its own sends.");
    process.exit(1);
  }
  createHttpServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    if (url.pathname === "/health") {
      // Unauthenticated on purpose (for uptime checks), so it reveals nothing but readiness.
      let databaseReadable = true;
      try {
        rt.db().latestMessageId();
      } catch {
        databaseReadable = false;
      }
      return sendJson(res, databaseReadable ? 200 : 503, { ok: databaseReadable, database_readable: databaseReadable });
    }
    if (url.pathname.startsWith("/admin")) {
      if (!adminToken) return sendJson(res, 404, { error: "admin API is off (set IMESSAGE_ADMIN_TOKEN)" });
      if (!bearer(req, adminToken)) return sendJson(res, 401, { error: "unauthorized" });
      return void handleAdmin(rt, req, res, url).catch((err) => sendJson(res, 400, { error: (err as Error).message }));
    }
    if (!bearer(req, token)) return sendJson(res, 401, { error: "unauthorized" });
    try {
      if (url.pathname === "/mcp" || url.pathname === "/screen/mcp") return void handleMcp(rt, req, res);
      if (url.pathname === "/events" && req.method === "GET") return handleEvents(rt, req, res, url);
      const att = url.pathname.match(/^\/attachments\/(\d+)$/);
      if (att && req.method === "GET") return handleAttachment(rt, res, Number(att[1]));
      sendJson(res, 404, { error: "not found" });
    } catch (err) {
      if (!res.headersSent) sendJson(res, 500, { error: (err as Error).message });
    }
  }).listen(port, host, () => {
    console.error(`imessage-connector ${VERSION} listening on http://${host}:${port} (/mcp, /events, /attachments/:id${adminToken ? ", /admin" : ""})`);
  });
  startICloudWatch(rt.config);
}

const rt = createRuntime();
if (process.argv.includes("--http")) startHttp(rt);
else await createServer(rt).connect(new StdioServerTransport());
