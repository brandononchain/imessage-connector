import { EventEmitter } from "node:events";
import { randomUUID } from "node:crypto";
import type { Config } from "./config.js";
import type { ContactBook } from "./contacts.js";
import type { Message, MessagesDB } from "./db.js";
import { isAllowed, normalizeHandle } from "./handles.js";
import { cleanOutbox, stageAttachments, type AttachmentInput } from "./attachments.js";
import { approvalCode, jittered, nextAllowedTime, parseControl, renderTemplate } from "./policy.js";
import { runSend, type Service } from "./send.js";
import { isTerminal, OPEN_STATUSES, type OutboxItem, type QueuedRequest, type SendStatus, type StateStore } from "./state.js";

export interface SendRequest {
  text?: string;
  to?: string;
  chat_id?: string;
  service?: "auto" | Service;
  attachments?: AttachmentInput[];
  /** Block until Messages confirms (default) or return right away with a request_id. */
  wait?: boolean;
  /** ISO time to send at, up to 7 days ahead. */
  send_at?: string;
  /** Values for {{placeholders}} in text. {{name}}, {{first_name}} etc. come from Contacts. */
  variables?: Record<string, string>;
}

export interface DeliveryResult {
  status: "delivered" | "sent" | "pending" | "failed";
  service: Service | "chat";
  fell_back_to_sms: boolean;
  messages: Message[];
  note?: string;
}

/** What callers see for a send: the request, where it is in the queue, and its outcome. */
export interface SendView {
  request_id: string;
  status: SendStatus;
  to: string | null;
  chat_id: string | null;
  recipient_name: string | null;
  new_recipient: boolean;
  text: string;
  attachments: number;
  send_after: string | null;
  created_at: string;
  approval_code?: string;
  approval_reasons?: string[];
  service?: Service | "chat";
  fell_back_to_sms?: boolean;
  messages?: Message[];
  error?: string;
  note?: string;
}

const MAX_SCHEDULE_MS = 7 * 86_400_000;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Every send goes through this queue. It checks opt-outs, the allowlist and the daily cap, holds
 * sends that need your approval, spaces out first-time texts, respects quiet hours and
 * schedules, then delivers with iMessage→SMS fallback and records each outcome.
 */
export class Outbox extends EventEmitter {
  private timer: NodeJS.Timeout | null = null;
  private busy = false;
  private lastSendAt = 0;
  /** Set by the approvals layer: called when a send needs the owner's OK. */
  onNeedsApproval: ((item: OutboxItem) => Promise<void> | void) | null = null;

  constructor(
    private getDb: () => MessagesDB,
    private state: StateStore,
    private config: Config,
    private contacts: ContactBook,
  ) {
    super();
    this.setMaxListeners(0);
  }

  start(): void {
    if (this.timer) return;
    // A crash mid-send leaves rows in "sending"; Messages may or may not have sent them, so
    // mark them pending rather than risk a duplicate.
    for (const s of this.state.listSends(["sending"], 1000)) {
      this.state.updateSend(s.id, { status: "pending", error: "Connector restarted while sending; check read_messages to confirm." });
    }
    this.timer = setInterval(() => void this.tick(), 400);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  async submit(req: SendRequest): Promise<SendView> {
    const db = this.getDb();
    const owner = this.config.ownerHandle;
    const files = req.attachments ?? [];
    if (!req.to === !req.chat_id) throw new Error("Give exactly one of `to` or `chat_id`.");
    if (!req.text?.trim() && !files.length) throw new Error("Give text, attachments, or both.");

    const to = req.to ? normalizeHandle(req.to) : undefined;
    const contact = to ? this.contacts.lookup(to) : null;
    const text = req.text ? renderTemplate(req.text, req.variables, contact).trim() : "";

    // Control commands to the owner conversation would let a bot approve its own sends.
    if (owner && to === owner && parseControl(text)) {
      throw new Error("That text looks like an approval or control command, so the connector won't send it to the owner.");
    }

    let newRecipient = false;
    let isGroup = false;
    if (to) {
      if (this.state.isOptedOut(to)) throw new Error(`${req.to} opted out (texted STOP). They have to text START to opt back in.`);
      if (!isAllowed(to, this.config.allowedRecipients)) throw new Error(`${req.to} isn't in IMESSAGE_ALLOWED_RECIPIENTS.`);
      newRecipient = to !== owner && !db.hasHistoryWith(to);
      const cap = this.config.maxNewRecipientsPerDay;
      if (newRecipient && cap > 0 && db.newRecipientsLast24h() + this.state.openNewRecipientSends() >= cap) {
        throw new Error(
          `Already texting ${cap} new people in the last 24 hours (IMESSAGE_MAX_NEW_RECIPIENTS_PER_DAY). ` +
            `Apple flags Apple IDs that cold-text in bulk.`,
        );
      }
    } else {
      const people = db.chatParticipants(req.chat_id!);
      if (!people) throw new Error(`No chat with id ${req.chat_id}. Get ids from list_chats.`);
      const blocked = people.filter((p) => !isAllowed(p, this.config.allowedRecipients));
      if (blocked.length) throw new Error(`That chat includes people outside IMESSAGE_ALLOWED_RECIPIENTS: ${blocked.join(", ")}.`);
      const optedOut = people.filter((p) => this.state.isOptedOut(normalizeHandle(p)));
      if (optedOut.length) throw new Error(`That chat includes people who opted out: ${optedOut.join(", ")}.`);
      isGroup = db.isGroupChat(req.chat_id!);
    }

    let sendAfter: number | null = null;
    if (req.send_at) {
      const at = Date.parse(req.send_at);
      if (Number.isNaN(at)) throw new Error("send_at must be an ISO time, e.g. 2026-12-23T15:00:00-06:00.");
      if (at - Date.now() > MAX_SCHEDULE_MS) throw new Error("send_at can be at most 7 days ahead.");
      if (at > Date.now()) sendAfter = at;
    }
    if (newRecipient) {
      const allowed = nextAllowedTime(sendAfter ?? Date.now(), this.config);
      if (allowed > (sendAfter ?? Date.now()) + 1000) sendAfter = allowed;
    }

    const reasons = this.approvalReasons({ to, newRecipient, isGroup, hasFiles: files.length > 0 });
    if (reasons.length && !owner) {
      throw new Error(`This send needs approval (${reasons.join(", ")}) but IMESSAGE_OWNER_HANDLE isn't set, so there's no one to ask.`);
    }

    const staged = await stageAttachments(files, this.config.outboxDir, this.config.maxAttachmentBytes);
    void cleanOutbox(this.config.outboxDir, MAX_SCHEDULE_MS + 86_400_000);

    const request: QueuedRequest = {
      to,
      chat_id: req.chat_id,
      text,
      service: req.service ?? "auto",
      files: staged,
      new_recipient: newRecipient,
      recipient_name: contact?.name ?? null,
    };
    const id = randomUUID();
    const status: SendStatus = reasons.length ? "awaiting_approval" : sendAfter && sendAfter > Date.now() + 1000 ? "scheduled" : "queued";
    const code = reasons.length ? this.uniqueCode() : null;
    this.state.insertSend({ id, status, sendAfter, request, reasons, approvalCode: code });
    this.state.audit("send.requested", { handle: to ?? req.chat_id, requestId: id, detail: { status, reasons, text, attachments: staged.length } });

    let item = this.state.getSend(id)!;
    this.emit("send", item);
    if (status === "awaiting_approval") await this.onNeedsApproval?.(item);

    if (status === "queued" && req.wait !== false) {
      item = await this.waitFor(id, this.config.deliveryTimeoutMs + 10_000);
    }
    return this.view(item);
  }

  get(id: string): SendView | null {
    const item = this.state.getSend(id);
    return item ? this.view(item) : null;
  }

  list(statuses: SendStatus[] | null, limit = 50): SendView[] {
    return this.state.listSends(statuses, limit).map((i) => this.view(i));
  }

  approve(id: string, by: string): OutboxItem {
    const item = this.open(id, ["awaiting_approval"]);
    const due = item.send_after ? Date.parse(item.send_after) : 0;
    const status: SendStatus = due > Date.now() + 1000 ? "scheduled" : "queued";
    this.state.updateSend(id, { status });
    this.state.audit("send.approved", { handle: item.request.to ?? item.request.chat_id, requestId: id, detail: { by } });
    return this.changed(id);
  }

  reject(id: string, by: string): OutboxItem {
    const item = this.open(id, ["awaiting_approval"]);
    this.state.updateSend(id, { status: "rejected" });
    this.state.audit("send.rejected", { handle: item.request.to ?? item.request.chat_id, requestId: id, detail: { by } });
    return this.changed(id);
  }

  cancel(id: string, by: string): OutboxItem {
    const item = this.open(id, ["awaiting_approval", "scheduled", "queued"]);
    this.state.updateSend(id, { status: "cancelled" });
    this.state.audit("send.cancelled", { handle: item.request.to ?? item.request.chat_id, requestId: id, detail: { by } });
    return this.changed(id);
  }

  /** Cancel everything still waiting for someone who just opted out. */
  cancelFor(handle: string, reason: string): number {
    let n = 0;
    for (const s of this.state.listSends(["awaiting_approval", "scheduled", "queued"], 10_000)) {
      if (s.request.to === handle) {
        this.state.updateSend(s.id, { status: "cancelled", error: reason });
        this.changed(s.id);
        n++;
      }
    }
    return n;
  }

  /** Text the owner directly (approval prompts, confirmations). Skips the queue and its rules. */
  async notifyOwner(text: string): Promise<void> {
    const owner = this.config.ownerHandle;
    if (!owner) return;
    const service: Service = this.getDb().lastServiceFor(owner) === "SMS" ? "SMS" : "iMessage";
    try {
      await runSend({ to: owner, service, text, files: [] });
      this.state.audit("owner.notified", { handle: owner, detail: { text } });
    } catch (err) {
      this.state.audit("owner.notify_failed", { handle: owner, detail: { error: (err as Error).message } });
    }
  }

  /** Resolve when the send finishes or the timeout passes. Also polls, in case another process sends it. */
  waitFor(id: string, timeoutMs: number): Promise<OutboxItem> {
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        clearInterval(poll);
        this.off("send", onSend);
        resolve(this.state.getSend(id)!);
      };
      const check = () => {
        if (isTerminal(this.state.getSend(id)!.status)) done();
      };
      const onSend = (s: OutboxItem) => {
        if (s.id === id && isTerminal(s.status)) done();
      };
      const timer = setTimeout(done, timeoutMs);
      const poll = setInterval(check, 500);
      this.on("send", onSend);
      check();
    });
  }

  view(item: OutboxItem): SendView {
    const r = item.request;
    const result = item.result as DeliveryResult | null;
    const v: SendView = {
      request_id: item.id,
      status: item.status,
      to: r.to ?? null,
      chat_id: r.chat_id ?? null,
      recipient_name: r.recipient_name ?? null,
      new_recipient: r.new_recipient,
      text: r.text,
      attachments: r.files.length,
      send_after: item.send_after,
      created_at: item.created_at,
    };
    if (item.approval_code && item.status === "awaiting_approval") {
      v.approval_code = item.approval_code;
      v.approval_reasons = item.approval_reasons;
      v.note = `Waiting for the owner to reply Y ${item.approval_code}. Check back with get_send_status.`;
    }
    if (item.status === "scheduled") v.note = `Scheduled for ${item.send_after}.`;
    if (item.status === "queued" && this.state.paused) v.note = "Sending is paused by the owner; it will go out when they resume.";
    if (result) {
      v.service = result.service;
      v.fell_back_to_sms = result.fell_back_to_sms;
      v.messages = result.messages;
      if (result.note) v.note = result.note;
    }
    if (item.error) v.error = item.error;
    return v;
  }

  private approvalReasons(s: { to?: string; newRecipient: boolean; isGroup: boolean; hasFiles: boolean }): string[] {
    const rules = this.config.requireApproval;
    if (!rules.length || (s.to && s.to === this.config.ownerHandle)) return [];
    const reasons: string[] = [];
    if (rules.includes("all")) reasons.push("all sends need approval");
    if (rules.includes("new_recipients") && s.newRecipient) reasons.push("new contact");
    if (rules.includes("groups") && s.isGroup) reasons.push("group chat");
    if (rules.includes("attachments") && s.hasFiles) reasons.push("has attachments");
    return reasons;
  }

  private uniqueCode(): string {
    for (;;) {
      const c = approvalCode();
      if (!this.state.findByCode(c)) return c;
    }
  }

  private open(id: string, allowed: SendStatus[]): OutboxItem {
    const item = this.state.getSend(id);
    if (!item) throw new Error(`No send with request_id ${id}.`);
    if (!allowed.includes(item.status)) throw new Error(`That send is already ${item.status}.`);
    return item;
  }

  private changed(id: string): OutboxItem {
    const item = this.state.getSend(id)!;
    this.emit("send", item);
    return item;
  }

  /** One step of the queue: expire stale approvals, then send the next due message if allowed. */
  async tick(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    try {
      const expiry = Date.now() - this.config.approvalTimeoutHours * 3_600_000;
      for (const s of this.state.listSends(["awaiting_approval"], 1000)) {
        if (Date.parse(s.created_at) < expiry) {
          this.state.updateSend(s.id, { status: "expired", error: "No approval in time." });
          this.state.audit("send.expired", { handle: s.request.to ?? s.request.chat_id, requestId: s.id });
          this.changed(s.id);
        }
      }

      if (this.state.paused) return;
      const now = Date.now();
      if (now - this.lastSendAt < this.config.minSendIntervalMs) return;
      const item = this.state.nextDue(now);
      if (!item) return;
      const r = item.request;

      if (r.new_recipient) {
        // Space out first-time texts and keep them out of quiet hours.
        const paced = Math.max(Number(this.state.get("next_new_send_at") ?? 0), nextAllowedTime(now, this.config));
        if (paced > now) {
          this.state.updateSend(item.id, { status: "scheduled", sendAfter: paced });
          this.changed(item.id);
          return;
        }
      }
      if (r.to && this.state.isOptedOut(r.to)) {
        this.state.updateSend(item.id, { status: "cancelled", error: "Recipient opted out before it was sent." });
        this.changed(item.id);
        return;
      }

      if (!this.state.claim(item.id)) return;
      this.changed(item.id);
      try {
        const result = await this.deliver(r);
        this.state.updateSend(item.id, { status: result.status, result });
        this.state.audit("send.completed", {
          handle: r.to ?? r.chat_id,
          requestId: item.id,
          detail: { status: result.status, service: result.service, fell_back_to_sms: result.fell_back_to_sms, message_ids: result.messages.map((m) => m.id) },
        });
      } catch (err) {
        this.state.updateSend(item.id, { status: "failed", error: (err as Error).message });
        this.state.audit("send.failed", { handle: r.to ?? r.chat_id, requestId: item.id, detail: { error: (err as Error).message } });
      }
      this.lastSendAt = Date.now();
      if (r.new_recipient) this.state.set("next_new_send_at", Date.now() + jittered(this.config.newRecipientIntervalSec));
      this.changed(item.id);
    } finally {
      this.busy = false;
    }
  }

  /** Send through Messages, then watch chat.db until each new row is sent, delivered or failed. */
  private async deliver(r: QueuedRequest): Promise<DeliveryResult> {
    const db = this.getDb();
    const attempt = async (service: Service) => {
      const before = db.latestMessageId();
      await runSend({ to: r.to, chatId: r.chat_id, service, text: r.text, files: r.files });
      return awaitOutcome(db, before, { to: r.to, chatId: r.chat_id }, this.config.deliveryTimeoutMs);
    };

    if (r.chat_id) return summarize(await attempt("iMessage"), "chat", false);

    const known = db.lastServiceFor(r.to!);
    const first: Service = r.service !== "auto" ? r.service : known === "SMS" ? "SMS" : "iMessage";
    const rows = await attempt(first);
    if (r.service === "auto" && first === "iMessage" && overall(rows) === "failed") {
      return summarize(await attempt("SMS"), "SMS", true);
    }
    return summarize(rows, first, false);
  }
}

async function awaitOutcome(db: MessagesDB, beforeId: number, target: { to?: string; chatId?: string }, timeoutMs: number): Promise<Message[]> {
  const deadline = Date.now() + timeoutMs;
  const mine = (m: Message) =>
    m.is_from_me && (target.chatId ? m.chat_id === target.chatId : !!m.handle && normalizeHandle(m.handle) === target.to);
  let rows: Message[] = [];
  while (Date.now() < deadline) {
    rows = db.messagesAfter(beforeId).filter(mine);
    if (rows.length && rows.every((m) => m.status !== "pending")) break;
    await sleep(400);
  }
  return rows;
}

function overall(rows: Message[]): DeliveryResult["status"] {
  if (!rows.length) return "pending";
  if (rows.some((m) => m.status === "failed")) return "failed";
  if (rows.some((m) => m.status === "pending")) return "pending";
  if (rows.every((m) => m.status === "delivered")) return "delivered";
  return "sent";
}

function summarize(rows: Message[], service: DeliveryResult["service"], fellBack: boolean): DeliveryResult {
  const status = overall(rows);
  const result: DeliveryResult = { status, service, fell_back_to_sms: fellBack, messages: rows };
  if (status === "pending") {
    result.note = "Messages accepted it but hasn't confirmed yet. Check later with get_message or read_messages.";
  } else if (status === "failed") {
    result.note =
      service === "SMS"
        ? "SMS failed. Check that the iPhone is online and Text Message Forwarding is on for this Mac."
        : "Send failed. If this number isn't on iMessage, retry with service=SMS or auto.";
  }
  return result;
}

export { OPEN_STATUSES };
