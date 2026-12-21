import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { loadAttachment } from "./attachments.js";
import type { Message } from "./db.js";
import { normalizeHandle } from "./handles.js";
import { deliver } from "./outbox.js";
import type { Runtime } from "./runtime.js";

type Content =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string }
  | { type: "resource"; resource: { uri: string; mimeType: string; blob: string } };

const json = (data: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }] });
const fail = (message: string) => ({ content: [{ type: "text" as const, text: message }], isError: true });

function guard<A>(fn: (args: A) => unknown | Promise<unknown>) {
  return async (args: A) => {
    try {
      return json(await fn(args));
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

export function createServer(rt: Runtime): McpServer {
  const { config } = rt;
  const server = new McpServer({ name: "imessage-connector", version: "0.2.0" });

  server.registerTool(
    "list_chats",
    {
      title: "List chats",
      description:
        "Recent iMessage and SMS conversations, newest first, with participants and the last message. " +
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
        "Messages in one conversation, oldest first, including attachment info. Identify it by chat_id, " +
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
      description: "Find messages containing some text, across all conversations, newest first.",
      inputSchema: { query: z.string().min(1), limit: z.number().int().min(1).max(100).default(20) },
      annotations: { readOnlyHint: true },
    },
    guard(({ query, limit }: { query: string; limit: number }) => rt.db().searchMessages(query, limit)),
  );

  server.registerTool(
    "get_message",
    {
      title: "Get message",
      description: "One message by id, with its current delivery status if you sent it.",
      inputSchema: { id: z.number().int() },
      annotations: { readOnlyHint: true },
    },
    guard(({ id }: { id: number }) => rt.db().getMessage(id) ?? Promise.reject(new Error(`No message ${id}.`))),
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
        "Omit since_id to wait for the next message from now. Use the highest returned id as the next since_id.",
      inputSchema: {
        since_id: z.number().int().optional(),
        timeout_seconds: z.number().int().min(1).max(120).default(30),
        chat_id: z.string().optional().describe("Only this conversation"),
        handle: z.string().optional().describe("Only messages from this person"),
        include_from_me: z.boolean().default(false),
      },
      annotations: { readOnlyHint: true },
    },
    guard(
      async (a: { since_id?: number; timeout_seconds: number; chat_id?: string; handle?: string; include_from_me: boolean }) => {
        const since = a.since_id ?? rt.db().latestMessageId();
        const who = a.handle ? normalizeHandle(a.handle) : null;
        const filter = (m: Message) =>
          (a.include_from_me || !m.is_from_me) &&
          (!a.chat_id || m.chat_id === a.chat_id) &&
          (!who || (!!m.handle && normalizeHandle(m.handle) === who));
        const messages = await rt.watcher.waitFor(since, a.timeout_seconds * 1000, filter);
        return { messages, next_since_id: messages.length ? Math.max(...messages.map((m) => m.id)) : since };
      },
    ),
  );

  server.registerTool(
    "get_attachment",
    {
      title: "Get attachment",
      description:
        "Fetch a file from a message by attachment id. Images come back viewable (iPhone HEIC photos " +
        "are converted to JPEG); other files come back as a downloadable resource.",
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
          return json({
            ...meta,
            note: `Too large to return inline. Download it from GET /attachments/${id} on the connector's HTTP server.`,
          });
        }
        const content: Content[] = [{ type: "text", text: JSON.stringify(meta) }];
        content.push(
          file.mimeType.startsWith("image/") && !/heic|heif/.test(file.mimeType)
            ? { type: "image", data: file.data.toString("base64"), mimeType: file.mimeType }
            : {
                type: "resource",
                resource: { uri: `imessage://attachment/${id}`, mimeType: file.mimeType, blob: file.data.toString("base64") },
              },
        );
        return { content };
      } catch (err) {
        return fail((err as Error).message);
      }
    },
  );

  if (!config.readOnly) {
    server.registerTool(
      "send_message",
      {
        title: "Send message",
        description:
          "Text anyone from your Apple ID, including numbers you've never messaged. Use `to` (phone or " +
          "email) for 1:1, or `chat_id` for an existing chat (required for groups). Attach files by Mac " +
          "path, URL, or base64. service=auto tries iMessage and resends as SMS if the number isn't on " +
          "iMessage. Waits for Messages to confirm and returns status: delivered, sent, pending or failed.",
        inputSchema: {
          text: z.string().max(10_000).optional(),
          to: z.string().optional(),
          chat_id: z.string().optional(),
          service: z.enum(["auto", "iMessage", "SMS"]).default("auto"),
          attachments: z.array(attachmentInput).max(10).optional(),
        },
        annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
      },
      guard((a: Parameters<typeof deliver>[2]) => deliver(rt.db(), config, a)),
    );
  }

  return server;
}
