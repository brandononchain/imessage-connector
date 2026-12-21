import type { Config } from "./config.js";
import type { Message, MessagesDB } from "./db.js";
import { isAllowed, normalizeHandle } from "./handles.js";
import { cleanOutbox, stageAttachments, type AttachmentInput } from "./attachments.js";
import { runSend, type Service } from "./send.js";

export interface SendRequest {
  text?: string;
  to?: string;
  chat_id?: string;
  service: "auto" | Service;
  attachments?: AttachmentInput[];
}

export interface SendResult {
  status: "delivered" | "sent" | "pending" | "failed";
  service: Service | "chat";
  to: string;
  new_recipient: boolean;
  fell_back_to_sms: boolean;
  messages: Message[];
  note?: string;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Send, then watch the Messages database until each new outgoing row is sent, delivered or failed.
 * With service=auto, an iMessage that fails (the number isn't on iMessage) is resent as SMS.
 */
export async function deliver(db: MessagesDB, config: Config, req: SendRequest): Promise<SendResult> {
  const text = req.text?.trim() ?? "";
  const files = req.attachments ?? [];
  if (!text && !files.length) throw new Error("Give text, attachments, or both.");
  if (!req.to === !req.chat_id) throw new Error("Give exactly one of `to` or `chat_id`.");

  const to = req.to ? normalizeHandle(req.to) : undefined;
  let newRecipient = false;

  if (to) {
    if (!isAllowed(to, config.allowedRecipients)) throw new Error(`${req.to} isn't in IMESSAGE_ALLOWED_RECIPIENTS.`);
    newRecipient = !db.hasHistoryWith(to);
    if (newRecipient && config.maxNewRecipientsPerDay > 0 && db.newRecipientsLast24h() >= config.maxNewRecipientsPerDay) {
      throw new Error(
        `Already texted ${config.maxNewRecipientsPerDay} new people in the last 24 hours ` +
          `(IMESSAGE_MAX_NEW_RECIPIENTS_PER_DAY). Apple flags Apple IDs that cold-text in bulk.`,
      );
    }
  } else {
    const people = db.chatParticipants(req.chat_id!);
    if (!people) throw new Error(`No chat with id ${req.chat_id}. Get ids from list_chats.`);
    const blocked = people.filter((p) => !isAllowed(p, config.allowedRecipients));
    if (blocked.length) throw new Error(`That chat includes people outside IMESSAGE_ALLOWED_RECIPIENTS: ${blocked.join(", ")}.`);
  }

  const staged = await stageAttachments(files, config.outboxDir, config.maxAttachmentBytes);
  void cleanOutbox(config.outboxDir);

  const attempt = async (service: Service) => {
    const before = db.latestMessageId();
    await runSend({ to, chatId: req.chat_id, service, text, files: staged });
    return awaitOutcome(db, before, { to, chatId: req.chat_id }, config.deliveryTimeoutMs);
  };

  if (req.chat_id) {
    const rows = await attempt("iMessage");
    return summarize(rows, "chat", req.chat_id, false, false);
  }

  const known = db.lastServiceFor(to!);
  const first: Service = req.service !== "auto" ? req.service : known === "SMS" ? "SMS" : "iMessage";
  let rows = await attempt(first);

  if (req.service === "auto" && first === "iMessage" && overall(rows) === "failed") {
    rows = await attempt("SMS");
    return summarize(rows, "SMS", to!, newRecipient, true);
  }
  return summarize(rows, first, to!, newRecipient, false);
}

/** Poll for outgoing rows created by our send and wait for them to settle. */
async function awaitOutcome(
  db: MessagesDB,
  beforeId: number,
  target: { to?: string; chatId?: string },
  timeoutMs: number,
): Promise<Message[]> {
  const deadline = Date.now() + timeoutMs;
  const mine = (m: Message) =>
    m.is_from_me && (target.chatId ? m.chat_id === target.chatId : !!m.handle && normalizeHandle(m.handle) === target.to);

  let rows: Message[] = [];
  while (Date.now() < deadline) {
    rows = db.messagesAfter(beforeId).filter(mine);
    // Done once every row has settled; iMessage reaches "sent" in about a second.
    if (rows.length && rows.every((m) => m.status !== "pending")) break;
    await sleep(400);
  }
  return rows;
}

function overall(rows: Message[]): SendResult["status"] {
  if (!rows.length) return "pending";
  if (rows.some((m) => m.status === "failed")) return "failed";
  if (rows.some((m) => m.status === "pending")) return "pending";
  if (rows.every((m) => m.status === "delivered")) return "delivered";
  return "sent";
}

function summarize(rows: Message[], service: SendResult["service"], to: string, isNew: boolean, fellBack: boolean): SendResult {
  const status = overall(rows);
  const result: SendResult = { status, service, to, new_recipient: isNew, fell_back_to_sms: fellBack, messages: rows };
  if (status === "pending") {
    result.note = "Messages accepted it but hasn't confirmed yet. Check later with get_message (by id) or read_messages.";
  } else if (status === "failed") {
    result.note =
      service === "SMS"
        ? "SMS failed. Check that the iPhone is online and Text Message Forwarding is on for this Mac."
        : "Send failed. If this number isn't on iMessage, retry with service=SMS or auto.";
  }
  return result;
}
