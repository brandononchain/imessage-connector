#!/usr/bin/env node
import { createServer as createHttpServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createReadStream } from "node:fs";
import { timingSafeEqual } from "node:crypto";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { mimeFor } from "./attachments.js";
import type { Message } from "./db.js";
import { createRuntime, type Runtime } from "./runtime.js";
import { createServer } from "./server.js";

async function readJson(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  // Generous limit: send_message can carry base64 attachments.
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 150 * 1024 * 1024) throw new Error("Request too large");
    chunks.push(chunk as Buffer);
  }
  return chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : undefined;
}

function authorized(req: IncomingMessage, token: string): boolean {
  const header = req.headers.authorization ?? "";
  const given = Buffer.from(header);
  const wanted = Buffer.from(`Bearer ${token}`);
  return given.length === wanted.length && timingSafeEqual(given, wanted);
}

const sendJson = (res: ServerResponse, status: number, data: unknown) =>
  res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(data));

/** MCP over Streamable HTTP (stateless: one MCP server per request, sharing one runtime). */
async function handleMcp(rt: Runtime, req: IncomingMessage, res: ServerResponse) {
  if (req.method !== "POST") return res.writeHead(405, { allow: "POST" }).end();
  try {
    const body = await readJson(req);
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

/**
 * Server-Sent Events stream of new messages: the harness keeps this open and gets each text the
 * instant it lands. Reconnects resume from Last-Event-ID (or ?since=<id>) without gaps.
 */
function handleEvents(rt: Runtime, req: IncomingMessage, res: ServerResponse, url: URL) {
  const includeFromMe = url.searchParams.get("include_from_me") === "1";
  const resume = Number(req.headers["last-event-id"] ?? url.searchParams.get("since") ?? 0);
  const wanted = (m: Message) => includeFromMe || !m.is_from_me;

  res.writeHead(200, {
    "content-type": "text/event-stream",
    "cache-control": "no-cache",
    connection: "keep-alive",
    "x-accel-buffering": "no",
  });
  res.write("retry: 3000\n\n");

  let lastSent = resume;
  const push = (m: Message) => {
    if (m.id <= lastSent || !wanted(m)) return;
    lastSent = m.id;
    res.write(`id: ${m.id}\nevent: message\ndata: ${JSON.stringify(m)}\n\n`);
  };

  rt.watcher.on("message", push);
  if (resume > 0) {
    try {
      rt.db().messagesAfter(resume, 1000).forEach(push);
    } catch (err) {
      res.write(`event: error\ndata: ${JSON.stringify({ error: (err as Error).message })}\n\n`);
    }
  }
  const heartbeat = setInterval(() => res.write(": ping\n\n"), 25_000);
  req.on("close", () => {
    clearInterval(heartbeat);
    rt.watcher.off("message", push);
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

function startHttp(rt: Runtime): void {
  const { host, port, token } = rt.config.http;
  if (!token) {
    console.error("Set IMESSAGE_HTTP_TOKEN before using --http. Anyone who can reach the port could read your texts.");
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
    if (!authorized(req, token)) return sendJson(res, 401, { error: "unauthorized" });
    try {
      if (url.pathname === "/mcp") return void handleMcp(rt, req, res);
      if (url.pathname === "/events" && req.method === "GET") return handleEvents(rt, req, res, url);
      const att = url.pathname.match(/^\/attachments\/(\d+)$/);
      if (att && req.method === "GET") return handleAttachment(rt, res, Number(att[1]));
      sendJson(res, 404, { error: "not found" });
    } catch (err) {
      if (!res.headersSent) sendJson(res, 500, { error: (err as Error).message });
    }
  }).listen(port, host, () => {
    console.error(`imessage-connector listening on http://${host}:${port} (/mcp, /events, /attachments/:id)`);
  });
}

const rt = createRuntime();
if (process.argv.includes("--http")) startHttp(rt);
else await createServer(rt).connect(new StdioServerTransport());
