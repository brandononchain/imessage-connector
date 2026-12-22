import { EventEmitter } from "node:events";
import type { Config } from "./config.js";
import type { Message, MessagesDB } from "./db.js";
import { normalizeHandle } from "./handles.js";
import type { Outbox } from "./outbox.js";
import { parseControl, parseOptKeyword, type Control as Command } from "./policy.js";
import { runSend } from "./send.js";
import type { OutboxItem, StateStore } from "./state.js";

const quote = (s: string, max = 280) => (s.length > max ? `${s.slice(0, max - 1)}…` : s);

/**
 * Human-in-the-loop over iMessage: approval prompts and replies, the PAUSE BOT kill switch, and
 * STOP/START opt-outs. Commands are accepted only from the owner's 1:1 conversation.
 */
export class Control extends EventEmitter {
  private recent = new Map<string, number>();

  constructor(
    private getDb: () => MessagesDB,
    private state: StateStore,
    private config: Config,
    private outbox: Outbox,
  ) {
    super();
    outbox.onNeedsApproval = (item) => this.requestApproval(item);
  }

  /** Feed every new message here (from the watcher). */
  async handle(m: Message): Promise<void> {
    const handle = m.handle ? normalizeHandle(m.handle) : null;
    if (!handle) return;
    const owner = this.config.ownerHandle;
    const direct = !m.chat_id || m.chat_id.includes(";-;");

    if (owner && handle === owner && direct) {
      const cmd = parseControl(m.text);
      // Your replies typed on the iPhone can show up on the Mac as "from me"; accept both, once.
      if (cmd && !this.isDuplicate(m.text!)) await this.run(cmd);
      return;
    }
    if (!m.is_from_me && handle !== owner) await this.optKeyword(handle, m);
  }

  private isDuplicate(text: string): boolean {
    const key = text.trim().toLowerCase();
    const now = Date.now();
    for (const [k, t] of this.recent) if (now - t > 15_000) this.recent.delete(k);
    if (this.recent.has(key)) return true;
    this.recent.set(key, now);
    return false;
  }

  async requestApproval(item: OutboxItem): Promise<void> {
    const r = item.request;
    const who = r.to ? (r.recipient_name ? `${r.recipient_name} (${r.to})` : r.to) : `group chat ${r.chat_id}`;
    const lines = [
      `🤖 Approval needed · #${item.approval_code}`,
      `To: ${who} · ${item.approval_reasons.join(", ")}`,
    ];
    if (r.text) lines.push(`“${quote(r.text)}”`);
    if (r.files.length) lines.push(`📎 ${r.files.length} attachment${r.files.length > 1 ? "s" : ""}`);
    if (item.send_after) lines.push(`⏰ Goes out ${new Date(item.send_after).toLocaleString("en-US", { timeZone: this.config.timezone, dateStyle: "medium", timeStyle: "short" })}`);
    lines.push(`Reply Y ${item.approval_code} to send or N ${item.approval_code} to cancel.`);
    await this.outbox.notifyOwner(lines.join("\n"));
  }

  private async run(cmd: Command): Promise<void> {
    const reply = (t: string) => this.outbox.notifyOwner(t);
    const pending = this.state.listSends(["awaiting_approval"], 100);

    if (cmd.kind === "pause") {
      this.state.set("paused", 1);
      this.state.audit("bot.paused", { detail: { by: "owner" } });
      this.emit("event", { type: "bot.paused" });
      return reply("⏸️ Bot paused. Nothing will be sent until you text RESUME BOT.");
    }
    if (cmd.kind === "resume") {
      this.state.set("paused", 0);
      this.state.audit("bot.resumed", { detail: { by: "owner" } });
      this.emit("event", { type: "bot.resumed" });
      const queued = this.state.listSends(["queued", "scheduled"], 10_000).length;
      return reply(`▶️ Bot resumed.${queued ? ` ${queued} queued send${queued > 1 ? "s" : ""} will go out.` : ""}`);
    }
    if (cmd.kind === "status") {
      const queued = this.state.listSends(["queued", "scheduled"], 10_000).length;
      return reply(`📊 ${this.state.paused ? "Paused" : "Running"} · ${pending.length} awaiting approval · ${queued} queued`);
    }

    // approve / reject
    let target: OutboxItem | null = null;
    if (cmd.code) {
      target = this.state.findByCode(cmd.code);
      if (!target) return reply(`Nothing is waiting with code #${cmd.code}.`);
    } else if (pending.length === 1) {
      target = pending[0];
    } else if (!pending.length) {
      return reply("Nothing is waiting for approval.");
    } else {
      const list = pending
        .slice(0, 5)
        .map((p) => `#${p.approval_code} → ${p.request.recipient_name ?? p.request.to ?? "group"}`)
        .join("\n");
      return reply(`${pending.length} sends are waiting. Reply with a code, e.g. Y ${pending[0].approval_code}:\n${list}`);
    }

    const who = target.request.recipient_name ?? target.request.to ?? "the group";
    if (cmd.kind === "approve") {
      this.outbox.approve(target.id, "owner (text)");
      return reply(`✅ Approved #${target.approval_code}. Sending to ${who}${this.state.paused ? " when you resume the bot" : ""}.`);
    }
    this.outbox.reject(target.id, "owner (text)");
    return reply(`🚫 Cancelled #${target.approval_code}. Nothing was sent to ${who}.`);
  }

  private async optKeyword(handle: string, m: Message): Promise<void> {
    const kind = parseOptKeyword(m.text);
    if (kind === "out") {
      if (!this.state.addOptOut(handle, "keyword", m.text)) return;
      const cancelled = this.outbox.cancelFor(handle, "Recipient opted out.");
      this.state.audit("opt_out", { handle, detail: { keyword: m.text, message_id: m.id, cancelled_sends: cancelled } });
      this.emit("event", { type: "opt_out", handle, message_id: m.id });
      if (this.config.optOutReply) {
        try {
          await runSend({ to: handle, service: m.service === "SMS" ? "SMS" : "iMessage", text: this.config.optOutReply, files: [] });
          this.state.audit("opt_out.confirmed", { handle });
        } catch (err) {
          this.state.audit("opt_out.confirm_failed", { handle, detail: { error: (err as Error).message } });
        }
      }
    } else if (kind === "in") {
      if (!this.state.removeOptOut(handle)) return;
      this.state.audit("opt_in", { handle, detail: { keyword: m.text, message_id: m.id } });
      this.emit("event", { type: "opt_in", handle, message_id: m.id });
    }
  }
}
