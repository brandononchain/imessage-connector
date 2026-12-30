import { readFileSync } from "node:fs";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { loadAttachment } from "./attachments.js";
import type { Message } from "./db.js";
import { normalizeHandle } from "./handles.js";
import type { SendRequest } from "./outbox.js";
import type { Runtime } from "./runtime.js";
import type { SendStatus } from "./state.js";
import { icloudStatus, repairICloud } from "./icloud.js";
import { registerScreenTools } from "./screen-server.js";
import { isAudio, transcribe } from "./transcribe.js";

export const VERSION = "0.4.0";

type Content =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string }
  | { type: "resource"; resource: { uri: string; mimeType: string; blob: string } };

const isPlainObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

/** JSON text for every client, plus structured content for clients that read output schemas. */
const ok = (data: unknown) => ({
  content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }],
  ...(isPlainObject(data) ? { structuredContent: data } : {}),
});
const fail = (message: string) => ({ content: [{ type: "text" as const, text: message }], isError: true });

function guard<A>(fn: (args: A) => unknown | Promise<unknown>) {
  return async (args: A) => {
    try {
      return ok(await fn(args));
    } catch (err) {
      return fail((err as Error).message);
    }
  };
}

const attachmentInput = z.object({
  path: z.string().optional().describe("File path on the Mac"),
  url: z.string().optional().describe("http(s) URL to download and send"),
  data_base64: z.string().optional().describe("File contents, base64"),
  filename: z.string().optional().describe("Name to send as; required with data_base64 (e.g. quote.pdf)"),
});

const STATUSES = ["awaiting_approval", "scheduled", "queued", "sending", "delivered", "sent", "pending", "failed", "rejected", "expired", "cancelled"] as const;

// Output schemas are loose (extra fields allowed) so the connector can add fields without breaking clients.
const sendOutput = z.looseObject({
  request_id: z.string(),
  status: z.enum(STATUSES),
  to: z.string().nullable(),
  chat_id: z.string().nullable(),
  new_recipient: z.boolean(),
  approval_code: z.string().optional(),
  note: z.string().optional(),
  error: z.string().optional(),
});
const waitOutput = z.looseObject({ messages: z.array(z.looseObject({ id: z.number() })), next_since_id: z.number() });
const statusOutput = z.looseObject({
  version: z.string(),
  paused: z.boolean(),
  database_readable: z.boolean(),
  owner_configured: z.boolean(),
  awaiting_approval: z.number(),
  queued: z.number(),
});

const skill = (name: string) => {
  const raw = readFileSync(new URL(`../skills/${name}/SKILL.md`, import.meta.url), "utf8");
  return raw.replace(/^---[\s\S]*?---\s*/, "");
};

const fmt = (m: number) => `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;

export function createServer(rt: Runtime): McpServer {
  const { config } = rt;
  const server = new McpServer({ name: "imessage-connector", version: VERSION });

  // ---------- Reading ----------

  server.registerTool(
    "list_chats",
    {
      title: "List chats",
      description:
        "Recent iMessage and SMS conversations, newest first, with participants (and their Contacts names) and the last message. " +
        "Use the returned chat_id with read_messages or send_message.",
      inputSchema: { limit: z.number().int().min(1).max(100).default(20) },
      annotations: { readOnlyHint: true },
    },
    guard(({ limit }: { limit: number }) => rt.db().listChats(limit)),
  );

  server.registerTool(
    "read_messages",
    {
      title: "Read messages",
      description:
        "Messages in one conversation, oldest first, with attachments, reactions (tapbacks), edits, unsends, threaded " +
        "replies (reply_to_id) and, for your own messages, delivery status and read_at. Identify the conversation by chat_id, " +
        "or by a person's phone number or email. Pass since_id to get only messages newer than that id.",
      inputSchema: {
        chat_id: z.string().optional().describe("chat_id from list_chats"),
        handle: z.string().optional().describe("Phone number or email of the other person"),
        limit: z.number().int().min(1).max(200).default(30),
        since_id: z.number().int().optional(),
      },
      annotations: { readOnlyHint: true },
    },
    guard((a: { chat_id?: string; handle?: string; limit: number; since_id?: number }) => {
      if (!a.chat_id && !a.handle) throw new Error("Give chat_id or handle.");
      return rt.db().readMessages({ chatId: a.chat_id, handle: a.handle, limit: a.limit, sinceId: a.since_id });
    }),
  );

  server.registerTool(
    "search_messages",
    {
      title: "Search messages",
      description: "Full-text search across all conversations, newest first. Every word must appear.",
      inputSchema: { query: z.string().min(1), limit: z.number().int().min(1).max(100).default(20) },
      annotations: { readOnlyHint: true },
    },
    guard(({ query, limit }: { query: string; limit: number }) => rt.search.search(query, limit)),
  );

  server.registerTool(
    "get_message",
    {
      title: "Get message",
      description: "One message by id, with its current delivery status and read receipt if you sent it.",
      inputSchema: { id: z.number().int() },
      annotations: { readOnlyHint: true },
    },
    guard(({ id }: { id: number }) => {
      const m = rt.db().getMessage(id);
      if (!m) throw new Error(`No message ${id}.`);
      return m;
    }),
  );

  server.registerTool(
    "get_latest_message_id",
    {
      title: "Latest message id",
      description: "The newest message id. Pass it as since_id to wait_for_messages or read_messages.",
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    guard(() => ({ latest_message_id: rt.db().latestMessageId() })),
  );

  server.registerTool(
    "wait_for_messages",
    {
      title: "Wait for new messages",
      description:
        "Blocks until a new text arrives, then returns it right away (or [] after timeout_seconds). " +
        "Omit since_id to wait for the next message from now. Use next_since_id for the following call.",
      inputSchema: {
        since_id: z.number().int().optional(),
        timeout_seconds: z.number().int().min(1).max(120).default(30),
        chat_id: z.string().optional().describe("Only this conversation"),
        handle: z.string().optional().describe("Only messages from this person"),
        include_from_me: z.boolean().default(false),
      },
      outputSchema: waitOutput,
      annotations: { readOnlyHint: true },
    },
    guard(async (a: { since_id?: number; timeout_seconds: number; chat_id?: string; handle?: string; include_from_me: boolean }) => {
      const since = a.since_id ?? rt.db().latestMessageId();
      const who = a.handle ? normalizeHandle(a.handle) : null;
      const filter = (m: Message) =>
        (a.include_from_me || !m.is_from_me) &&
        (!a.chat_id || m.chat_id === a.chat_id) &&
        (!who || (!!m.handle && normalizeHandle(m.handle) === who));
      const messages = await rt.watcher.waitFor(since, a.timeout_seconds * 1000, filter);
      return { messages, next_since_id: messages.length ? Math.max(...messages.map((m) => m.id)) : since };
    }),
  );

  server.registerTool(
    "get_attachment",
    {
      title: "Get attachment",
      description:
        "Fetch a file from a message by attachment id. Images come back viewable (iPhone HEIC photos are converted to JPEG), " +
        "so you can read text in them directly; other files come back as a resource. For voice notes, use transcribe_attachment.",
      inputSchema: { id: z.number().int() },
      annotations: { readOnlyHint: true },
    },
    async ({ id }: { id: number }) => {
      try {
        const att = rt.db().getAttachment(id);
        if (!att) return fail(`No attachment ${id}.`);
        const file = await loadAttachment(att);
        const meta = { id, name: file.name, mime_type: file.mimeType, size: file.data.length };
        if (file.data.length > config.maxInlineBytes) {
          return ok({ ...meta, note: `Too large to return inline. Download it from GET /attachments/${id} on the connector's HTTP server.` });
        }
        const content: Content[] = [{ type: "text", text: JSON.stringify(meta) }];
        content.push(
          file.mimeType.startsWith("image/") && !/heic|heif/.test(file.mimeType)
            ? { type: "image", data: file.data.toString("base64"), mimeType: file.mimeType }
            : { type: "resource", resource: { uri: `imessage://attachment/${id}`, mimeType: file.mimeType, blob: file.data.toString("base64") } },
        );
        return { content };
      } catch (err) {
        return fail((err as Error).message);
      }
    },
  );

  server.registerTool(
    "transcribe_attachment",
    {
      title: "Transcribe voice message",
      description: "Turn a voice message (audio attachment) into text. Results are cached, so asking twice is free.",
      inputSchema: { id: z.number().int().describe("Attachment id from read_messages") },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    guard(async ({ id }: { id: number }) => {
      const cached = rt.state.transcript(id);
      if (cached !== null) return { id, text: cached, cached: true };
      const att = rt.db().getAttachment(id);
      if (!att) throw new Error(`No attachment ${id}.`);
      if (!isAudio(att)) throw new Error(`Attachment ${id} isn't audio. For images, use get_attachment.`);
      const text = await transcribe(att, config.transcribe);
      rt.state.saveTranscript(id, text);
      return { id, text, cached: false };
    }),
  );

  server.registerTool(
    "search_contacts",
    {
      title: "Search contacts",
      description: "Look people up in the Mac's Contacts by name, company, phone or email, so you can text \"Mike from Fleet Services\".",
      inputSchema: { query: z.string().min(1), limit: z.number().int().min(1).max(50).default(10) },
      annotations: { readOnlyHint: true },
    },
    guard(({ query, limit }: { query: string; limit: number }) => rt.contacts.search(query, limit)),
  );

  // ---------- Status, queue and audit ----------

  server.registerTool(
    "get_connector_status",
    {
      title: "Connector status",
      description: "Whether sending is paused, how approvals are set up, queue counts, and search-index progress.",
      inputSchema: {},
      outputSchema: statusOutput,
      annotations: { readOnlyHint: true },
    },
    guard(() => {
      let readable = true;
      try {
        rt.db().latestMessageId();
      } catch {
        readable = false;
      }
      return {
        version: VERSION,
        paused: rt.state.paused,
        database_readable: readable,
        read_only: config.readOnly,
        owner_configured: !!config.ownerHandle,
        approval_rules: config.requireApproval,
        awaiting_approval: rt.state.listSends(["awaiting_approval"], 10_000).length,
        queued: rt.state.listSends(["queued", "scheduled"], 10_000).length,
        new_recipients_last_24h: readable ? rt.db().newRecipientsLast24h() : null,
        max_new_recipients_per_day: config.maxNewRecipientsPerDay,
        quiet_hours: config.quietHours ? `${fmt(config.quietHours.start)}-${fmt(config.quietHours.end)} ${config.timezone}` : "off",
        contacts: rt.contacts.size,
        search_index: rt.search.progress,
        transcription: !!config.transcribe.url,
      };
    }),
  );

  server.registerTool(
    "list_outbox",
    {
      title: "List outbox",
      description: "Sends in the queue and their outcomes, newest first: awaiting approval, scheduled, queued, delivered, failed, and so on.",
      inputSchema: {
        status: z.array(z.enum(STATUSES)).optional().describe("Only these statuses"),
        limit: z.number().int().min(1).max(200).default(50),
      },
      annotations: { readOnlyHint: true },
    },
    guard(({ status, limit }: { status?: SendStatus[]; limit: number }) => rt.outbox.list(status ?? null, limit)),
  );

  server.registerTool(
    "get_send_status",
    {
      title: "Send status",
      description: "Where a send is: awaiting approval, scheduled, queued, delivered, failed… Use the request_id from send_message.",
      inputSchema: { request_id: z.string() },
      outputSchema: sendOutput,
      annotations: { readOnlyHint: true },
    },
    guard(({ request_id }: { request_id: string }) => {
      const v = rt.outbox.get(request_id);
      if (!v) throw new Error(`No send with request_id ${request_id}.`);
      return v;
    }),
  );

  server.registerTool(
    "get_audit_log",
    {
      title: "Audit log",
      description: "Every send request, approval, rejection, delivery, opt-out and pause, newest first.",
      inputSchema: {
        limit: z.number().int().min(1).max(500).default(50),
        handle: z.string().optional(),
        request_id: z.string().optional(),
      },
      annotations: { readOnlyHint: true },
    },
    guard((a: { limit: number; handle?: string; request_id?: string }) =>
      rt.state.auditLog({ limit: a.limit, handle: a.handle ? normalizeHandle(a.handle) : undefined, requestId: a.request_id }),
    ),
  );

  // ---------- Sending ----------

  if (!config.readOnly) {
    server.registerTool(
      "send_message",
      {
        title: "Send message",
        description:
          "Text anyone from your Apple ID, including numbers you've never messaged. Use `to` (phone or email) for 1:1, or " +
          "`chat_id` for an existing chat (required for groups). Attach files by Mac path, URL or base64. service=auto tries " +
          "iMessage and resends as SMS if the number isn't on iMessage. Text can use {{first_name}}, {{name}}, {{company}} from " +
          "Contacts plus your own `variables`. send_at schedules it (up to 7 days). wait=false returns immediately with a " +
          "request_id. Sends may be held for the owner's approval, spaced out, or held during quiet hours: check the returned status.",
        inputSchema: {
          text: z.string().max(10_000).optional(),
          to: z.string().optional(),
          chat_id: z.string().optional(),
          service: z.enum(["auto", "iMessage", "SMS"]).default("auto"),
          attachments: z.array(attachmentInput).max(10).optional(),
          wait: z.boolean().default(true).describe("Wait for Messages to confirm (up to ~25s). false = return right away."),
          send_at: z.string().optional().describe("ISO time to send, e.g. 2026-12-23T10:00:00-06:00"),
          variables: z.record(z.string(), z.string()).optional().describe("Values for {{placeholders}} in text"),
        },
        outputSchema: sendOutput,
        annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
      },
      guard((a: SendRequest) => rt.outbox.submit(a)),
    );

    server.registerTool(
      "cancel_send",
      {
        title: "Cancel send",
        description: "Cancel a send that hasn't gone out yet (awaiting approval, scheduled or queued).",
        inputSchema: { request_id: z.string() },
        outputSchema: sendOutput,
        annotations: { readOnlyHint: false, destructiveHint: false },
      },
      guard(({ request_id }: { request_id: string }) => rt.outbox.view(rt.outbox.cancel(request_id, "agent"))),
    );

    server.registerTool(
      "opt_out",
      {
        title: "Opt someone out",
        description:
          "Stop all future texts to a person, e.g. when they say they're not interested or it's a wrong number. " +
          "Only they can reverse it, by texting START.",
        inputSchema: { handle: z.string(), reason: z.string().optional() },
        annotations: { readOnlyHint: false, destructiveHint: false },
      },
      guard(({ handle, reason }: { handle: string; reason?: string }) => {
        const h = normalizeHandle(handle);
        const added = rt.state.addOptOut(h, "agent", reason ?? null);
        const cancelled = added ? rt.outbox.cancelFor(h, "Opted out by agent.") : 0;
        if (added) rt.state.audit("opt_out", { handle: h, detail: { by: "agent", reason, cancelled_sends: cancelled } });
        return { handle: h, opted_out: true, already: !added, cancelled_sends: cancelled };
      }),
    );
  }

  server.registerTool(
    "icloud_status",
    {
      title: "iCloud sign-in status",
      description:
        "Whether Messages and iCloud are signed in on this Mac, and whether the Apple Account password is saved in the keychain. Never returns the password.",
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    guard(() => icloudStatus(config)),
  );

  server.registerTool(
    "icloud_relogin",
    {
      title: "Sign iCloud back in",
      description:
        "If Messages or iCloud logged out, enter the Apple Account password saved in the Mac keychain. " +
        "Stops if Apple asks for a verification code. Save the password first on the Mac with icloud-save. Never returns the password.",
      inputSchema: {},
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    },
    guard(() => repairICloud(config, { force: true })),
  );

  if (config.screen.enabled) registerScreenTools(server, config);

  // ---------- Prompts (the bundled skills) ----------

  const prompts: Array<[string, string, string, string]> = [
    ["inbox_triage", "imessage-inbox-triage", "Triage my texts", "Sort recent conversations into needs-a-reply, FYI and ignore, and draft replies."],
    ["follow_ups", "imessage-follow-ups", "Follow up with people", "Find conversations waiting on a reply and draft follow-ups."],
    ["outreach", "imessage-outreach", "Text outreach", "Compliant, personal texting to new contacts with opt-outs and pacing."],
  ];
  for (const [name, dir, title, description] of prompts) {
    server.registerPrompt(name, { title, description }, () => ({
      messages: [{ role: "user", content: { type: "text", text: skill(dir) } }],
    }));
  }

  return server;
}
