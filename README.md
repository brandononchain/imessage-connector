<div align="center">

# 💬 imessage-connector

**Give your AI agent a phone number.**

An MCP server that lets any agent read and send **iMessage and SMS** from your own number,<br>
with approvals by text, a kill switch, opt-outs, attachments and instant alerts.

[![CI](https://github.com/brandononchain/imessage-connector/actions/workflows/ci.yml/badge.svg)](https://github.com/brandononchain/imessage-connector/actions/workflows/ci.yml)
[![MCP](https://img.shields.io/badge/MCP-server-000000)](https://modelcontextprotocol.io)
[![macOS](https://img.shields.io/badge/macOS-13%2B-000000?logo=apple&logoColor=white)](#requirements)
[![Node](https://img.shields.io/badge/node-%E2%89%A522.13-339933?logo=node.js&logoColor=white)](https://nodejs.org)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)
[![npm](https://img.shields.io/npm/v/imessage-connector)](https://www.npmjs.com/package/imessage-connector)

[Quick start](#-quick-start) · [Tools](#-tools) · [Approvals](#-approvals-and-safety) · [Instant alerts](#-instant-alerts) · [Skills](#-skills) · [Run it 24/7](#%EF%B8%8F-run-it-247) · [Roadmap](#-roadmap)

</div>

<p align="center">
  <img src="docs/images/approval-demo.gif" alt="Approval by text: the agent drafts a message to a new contact, you reply Y A7K2, and only then is the text delivered" width="800">
</p>

---

## ✨ Why

iPhones have no API for Messages. The only clean way in is a Mac signed in to the same Apple ID. This connector runs on that Mac and turns Messages.app into a well-behaved MCP server that any agent can use, including Grok Bot, Claude, Cursor and your own harness.

- 📤 **Text anyone.** New numbers included, with automatic fallback to SMS when a number isn't on iMessage.
- ✋ **You stay in charge.** First-time and group texts can wait for you to reply `Y` to an approval text. Text `PAUSE BOT` to stop everything instantly.
- 🛡️ **Protects your number.** Opt-outs (STOP/START) are handled automatically, first-time texts are spaced out and held during quiet hours, and new recipients are capped per day.
- ✅ **Know it landed.** Delivery status, read receipts, and a full audit log of every send and approval.
- ⚡ **Fast.** Sends can return instantly and report back later, full-text search covers your whole history, and new texts reach your agent within about a second.
- 📎 **Rich messages.** Attachments both ways, voice notes transcribed, tapbacks, edits, unsends, threaded replies and Contacts names.
- 🧠 **Ships with skills.** Inbox triage, follow-ups and compliant outreach playbooks, as files and as MCP prompts.
- 🔒 **Local.** Your Messages history is opened read-only and never leaves the Mac except through the tools you call.

## 🧭 How it works

```mermaid
flowchart LR
    A["🤖 Your agent<br/>Grok Bot · Claude · Cursor"] -- "MCP over HTTPS<br/>Bearer token" --> B
    subgraph Mac["🖥️ Mac signed in to your Apple ID"]
        B["imessage-connector"] -- "read-only" --> C[("chat.db")]
        B -- "queue · opt-outs<br/>audit · search" --> S[("state.db")]
        B -- "AppleScript" --> D["Messages.app"]
        D --> C
    end
    D -- "iMessage" --> E["☁️ Apple"]
    D -- "SMS / MMS relay" --> F["📱 Your iPhone"]
    B -- "webhook · SSE" --> A
    B -. "approval texts" .-> O["👤 You"]
    O -. "Y A7K2 · PAUSE BOT" .-> B
```

- **Reading** queries `~/Library/Messages/chat.db` read-only. It decodes the format newer macOS uses for message bodies, and adapts to whichever columns your macOS version has.
- **Sending** goes through a queue in the connector's own `~/.imessage-connector/state.db`. The queue applies approvals, opt-outs, pacing, quiet hours and schedules, then drives Messages.app with AppleScript. Message text is passed as arguments, never pasted into the script.
- **Alerts** come from a file watcher on the Messages database, with a 1-second poll as a safety net.

## 🚀 Quick start

### Requirements

- A Mac on macOS 13 or later, signed in to Messages with your Apple ID. A cloud macOS VM works too; a few hosts can't activate iMessage, so test it first.
- Node.js 22.13 or later (`brew install node`).
- For SMS: an iPhone on the same Apple ID, with **Settings › Apps › Messages › Text Message Forwarding** turned on for the Mac.

> 📸 **New to this?** Follow the [step-by-step setup guide](docs/SETUP.md), with a screenshot for each step.

### Install

No git or GitHub sign-in needed:

```bash
curl -L https://github.com/brandononchain/imessage-connector/archive/refs/heads/main.tar.gz | tar xz
cd imessage-connector-main
./scripts/install-macos.sh
```

The installer:
- builds the project
- creates `~/.imessage-connector/env` with a random access token
- registers an always-on LaunchAgent that starts at login and restarts if it crashes

### One-time permissions

macOS requires a person to grant these on screen:

1. **Full Disk Access** for the `node` binary the installer prints: **System Settings › Privacy & Security › Full Disk Access › +**. This also lets the connector read Contacts names. Then restart the service:
   ```bash
   launchctl kickstart -k gui/$(id -u)/com.imessage-connector
   ```
2. **Automation:** click **OK** on the "node wants to control Messages" prompt the first time it sends.

Check it:

```bash
curl -s http://127.0.0.1:8787/health
# {"ok":true,"database_readable":true}
```

### Turn on approvals (recommended)

Add your own phone number or Apple ID email to `~/.imessage-connector/env`, then re-run the installer:

```bash
IMESSAGE_OWNER_HANDLE=+13125550100
```

From then on, texts to new contacts and group chats wait for your OK. [How approvals work ↓](#-approvals-and-safety)

## 🔌 Connect your agent

The token is the `IMESSAGE_HTTP_TOKEN` line in `~/.imessage-connector/env`.

<details open>
<summary><b>Grok Bot</b></summary>

**Connect apps › Add a custom connector**

| Field | Value |
| --- | --- |
| Name | `iMessage` |
| Type | Remote HTTPS |
| Server URL | `https://<your-mac>.<tailnet>.ts.net/mcp` |
| Run on | Grok Bot's computer |
| HTTP header | `Authorization` = `Bearer <token>` |

The same connector can also see and operate the Mac screen. Set `MAC_SCREEN_CONTROL=1` in `~/.imessage-connector/env`, re-run the installer, and grant Screen Recording and Accessibility to the `node` binary. The connector then also offers `screenshot`, `screen_status`, `move`, `click`, `scroll`, `type_text`, and `press_key`.

</details>

<details>
<summary><b>Claude Code</b></summary>

```bash
claude mcp add --transport http imessage https://<your-mac>.<tailnet>.ts.net/mcp \
  --header "Authorization: Bearer <token>"
```

</details>

<details>
<summary><b>Cursor and other <code>mcp.json</code> clients</b></summary>

```json
{
  "mcpServers": {
    "imessage": {
      "url": "https://<your-mac>.<tailnet>.ts.net/mcp",
      "headers": { "Authorization": "Bearer <token>" }
    }
  }
}
```

</details>

<details>
<summary><b>Same Mac (stdio, no network)</b></summary>

```json
{
  "mcpServers": {
    "imessage": {
      "command": "npx",
      "args": ["-y", "imessage-connector"],
      "env": { "IMESSAGE_OWNER_HANDLE": "+13125550100" }
    }
  }
}
```

`npx -y imessage-connector` runs the package published on npm. The terminal or app that launches it needs Full Disk Access.

</details>

## 🧰 Tools

**Messaging**

| Tool | What it does |
| --- | --- |
| `send_message` | Text a phone or email (new or existing), or a group by `chat_id`. Text, attachments, templates, scheduling. Returns a status and `request_id`. |
| `wait_for_messages` | Blocks until a new text arrives, then returns it immediately. Filter by chat or person. |
| `read_messages` | One conversation with attachments, tapbacks, edits, unsends, threaded replies, delivery status and read receipts |
| `list_chats` | Recent conversations with participants, Contacts names and the last message |
| `search_messages` | Full-text search across your whole history |
| `get_message` / `get_latest_message_id` | One message by id; a bookmark for `since_id` |

**Media and people**

| Tool | What it does |
| --- | --- |
| `get_attachment` | A received file. Photos come back viewable (HEIC converted to JPEG), so the model can read them. |
| `transcribe_attachment` | Voice note to text, via any Whisper-compatible API. Cached. |
| `search_contacts` | Find people in the Mac's Contacts by name, company, phone or email |

**Queue, safety and audit**

| Tool | What it does |
| --- | --- |
| `get_send_status` / `list_outbox` | Where sends are: awaiting approval, scheduled, queued, delivered, failed… |
| `cancel_send` | Cancel a send that hasn't gone out |
| `opt_out` | Stop all future texts to someone. Only they can undo it. |
| `get_audit_log` | Every request, approval, delivery, opt-out and pause |
| `get_connector_status` | Paused or running, approval rules, queue counts, daily cap, quiet hours, search index |
| `icloud_status` | Whether Messages and iCloud are signed in, and whether the Apple Account password is saved. Never returns the password. |
| `icloud_relogin` | Enters the saved Apple Account password if iCloud logged out. Stops if Apple asks for a verification code. |

`IMESSAGE_READ_ONLY=1` removes every tool that can send.

On a virtual Mac, Apple can require the Apple Account password again after the Mac starts on a new host. Save that password in the login keychain, on the Mac itself:

```bash
node dist/index.js icloud-save
```

Do not paste the password into chat or into `~/.imessage-connector/env`. After it is saved, set `IMESSAGE_ICLOUD_WATCH=1` and re-run the installer. The connector then re-enters the password if Messages or iCloud logs out. If Apple asks for a verification code, approve it on a trusted device. `icloud_status` and `icloud_relogin` never return the password.

### Sending

```jsonc
// send_message
{
  "to": "(312) 555-0142",                    // or "chat_id": "iMessage;+;chat123…" for groups
  "text": "Hi {{first_name}}, your {{model}} is ready 🚗",
  "variables": { "model": "Silverado EV" },   // {{first_name}}, {{name}}, {{company}} come from Contacts
  "attachments": [
    { "url": "https://example.com/quote.pdf" },
    { "path": "/Users/me/Desktop/lot.jpg" },
    { "data_base64": "iVBORw0…", "filename": "photo.png" }
  ],
  "service": "auto",                          // auto | iMessage | SMS
  "send_at": "2026-12-23T10:00:00-06:00",     // optional, up to 7 days ahead
  "wait": false                               // return right away; check get_send_status later
}
```

```jsonc
// result
{
  "request_id": "6f1c…",
  "status": "delivered",          // or awaiting_approval, scheduled, queued, sent, pending, failed…
  "to": "+13125550142",
  "recipient_name": "Mike Ross",
  "new_recipient": false,
  "service": "SMS",
  "fell_back_to_sms": true,
  "messages": [ /* the sent rows, with ids */ ]
}
```

- **`service: "auto"`:** known contacts get whatever you last used with them. New numbers try iMessage first and resend as SMS if Messages reports the number isn't on iMessage.
- **`wait`:** by default, a send waits up to about 25 seconds for Messages to confirm. With `wait: false` it returns instantly and the outcome arrives through `get_send_status`, the event stream or the webhook.

## ✋ Approvals and safety

Opt-outs, pacing, quiet hours, the daily cap and the audit log are always on. Approvals and the kill switch turn on when you set `IMESSAGE_OWNER_HANDLE`.

### Approve by text

When a send needs approval, the connector texts you:

> 🤖 Approval needed · #A7K2
> To: Mike Ross (+13125550142) · new contact
> “Hi Mike, it's Sam from the dealership…”
> Reply Y A7K2 to send or N A7K2 to cancel.

Reply `Y A7K2` or `N A7K2`. If only one send is waiting, a plain `Y` or `N` works. Nothing goes out until you answer, and unanswered requests expire after 24 hours.

| Setting | Default | |
| --- | --- | --- |
| `IMESSAGE_OWNER_HANDLE` | — | Your phone or email. Turns approvals on. |
| `IMESSAGE_REQUIRE_APPROVAL` | `new_recipients,groups` | Any of `new_recipients`, `groups`, `attachments`, `all`, or `none` |
| `IMESSAGE_APPROVAL_TIMEOUT_HOURS` | `24` | Unanswered requests expire |

An agent can't approve its own sends:
- **Texting you a "Y":** the connector refuses to send approval or control commands to the owner.
- **The admin API:** it uses its own token (`IMESSAGE_ADMIN_TOKEN`), which must differ from the agent's.

### Kill switch

Text **`PAUSE BOT`** from your phone and nothing more is sent: queued, scheduled and approved sends all wait. Text **`RESUME BOT`** to continue, or **`BOT STATUS`** for counts.

### Opt-outs

When anyone replies **STOP**, **UNSUBSCRIBE**, **CANCEL**, **END** or **QUIT**:
- **Recorded:** the connector saves the opt-out and cancels anything queued for that person.
- **Refused from then on:** every future send to them is rejected.
- **Undo:** only the person can reverse it, by texting **START**, or you can through the admin API.
- **Optional reply:** set `IMESSAGE_OPT_OUT_REPLY` to send one confirmation text.

Agents can opt people out too (`opt_out`), for example after "not interested" or "wrong number".

### Pacing, quiet hours and caps

These apply to first-time recipients only. Texts to people you've talked with go out right away.

| Setting | Default | |
| --- | --- | --- |
| `IMESSAGE_NEW_RECIPIENT_INTERVAL_SEC` | `30` | Average gap between first-time texts (±30% jitter) |
| `IMESSAGE_QUIET_HOURS` | `21:00-08:00` | First-time texts wait until the window ends. `off` to disable. |
| `IMESSAGE_TIMEZONE` | system | Time zone for quiet hours, e.g. `America/Chicago` |
| `IMESSAGE_MAX_NEW_RECIPIENTS_PER_DAY` | `100` | Rolling 24h cap, counting queued sends. `0` = no cap. |
| `IMESSAGE_ALLOWED_RECIPIENTS` | *anyone* | Optional allowlist |

### Audit log

Every request, approval, rejection, expiry, delivery, failure, opt-out, opt-in and pause is recorded with a timestamp. Read it with `get_audit_log`, or `GET /admin/audit`.

## ⚡ Instant alerts

Pick whichever fits your agent. All three work at once.

**1 · Live event stream (SSE).** Best when your agent can't accept inbound connections.

```bash
curl -N -H "Authorization: Bearer $TOKEN" https://<your-mac>/events
# id: 48213
# event: message
# data: {"id":48213,"from":"+13125550142","contact_name":"Mike Ross","text":"Running 10 min late", …}
#
# event: send.updated
# data: {"request_id":"6f1c…","status":"delivered", …}
```

- **Event types:** `message`, `send.updated`, `opt_out`, `opt_in`, `bot.paused` and `bot.resumed`.
- **Choose events:** pick with `?events=message.received,send.updated`, and add `?include_from_me=1` for your own sends.
- **Reconnects:** send `Last-Event-ID` and replay any messages missed.

**2 · Signed webhook.** Set `IMESSAGE_WEBHOOK_URL` and `IMESSAGE_WEBHOOK_SECRET`. The connector POSTs the same events as `{"type": "message.received", ...}`, retrying up to 3 times:

```js
// verify in your receiver
const expected = "sha256=" + crypto.createHmac("sha256", SECRET).update(rawBody).digest("hex");
if (req.headers["x-imessage-signature"] !== expected) return res.status(401).end();
```

**3 · `wait_for_messages`.** Lets the agent block until the next text arrives, with no extra setup.

## 🧠 Skills

The [`skills/`](skills) folder has ready-made playbooks. Each one is a `SKILL.md` you can add to Claude or any agent that supports skills, and each is also served as an MCP prompt, so many clients show them as slash commands.

| Skill | MCP prompt | What it does |
| --- | --- | --- |
| [Inbox triage](skills/imessage-inbox-triage/SKILL.md) | `inbox_triage` | Sorts recent texts into needs-a-reply, FYI and ignore, then drafts replies for your approval |
| [Follow-ups](skills/imessage-follow-ups/SKILL.md) | `follow_ups` | Finds who hasn't replied, skips closed threads, drafts specific nudges and schedules them |
| [Outreach](skills/imessage-outreach/SKILL.md) | `outreach` | Consent, personalization, STOP language, pacing and reply handling for first-time texting |

## 🎙️ Voice notes

Set any OpenAI-compatible speech-to-text endpoint (OpenAI, Groq, a local whisper.cpp server…):

```bash
IMESSAGE_TRANSCRIBE_URL=https://api.openai.com/v1/audio/transcriptions
IMESSAGE_TRANSCRIBE_API_KEY=sk-…
IMESSAGE_TRANSCRIBE_MODEL=whisper-1   # default
```

iPhone voice notes (`.caf`) are converted with macOS's built-in `afconvert` before upload. Transcripts are cached, so asking twice is free.

## ☁️ Run it 24/7

The service already starts at login and restarts if it crashes. To keep it reachable around the clock:

1. **Keep the Mac awake** and enable **automatic login** (System Settings › Users & Groups):
   ```bash
   sudo pmset -a sleep 0 disksleep 0
   ```
2. **Give it a public HTTPS address** with [Tailscale Funnel](https://tailscale.com/kb/1223/funnel). No port forwarding or certificates needed:
   ```bash
   brew install --cask tailscale     # open the app once and sign in
   tailscale funnel --bg 8787        # → https://<your-mac>.<tailnet>.ts.net
   ```
   If your agent is on your tailnet, plain Tailscale works without Funnel. Cloudflare Tunnel and ngrok also work.
3. Use a Mac that stays on: a Mac mini at home, a hosted Mac (MacStadium, AWS EC2 Mac), or a persistent cloud macOS VM.

### Wake a Mac that powers off

A Grok Build cloud agent's Mac is shut down between turns, and nothing running on it can turn it back on. The relay in [`relay/`](relay) is a small Vercel function that stays up. Your agent connects to the relay instead of the Mac, with the same token. It forwards every tool call, and adds two tools that work while the Mac is off:

| Tool | What it does |
| --- | --- |
| `mac_status` | `awake`, `starting` or `off` |
| `wake_mac` | Sends the cloud agent a follow-up through the [Cloud Agents API](https://docs.grok.com/build/agents-window/cloud-agent/api/endpoints), which powers its Mac on. Starting takes about 6 minutes, and each wake uses one paid agent turn. |

To set it up, create a Vercel project with `relay` as its root directory and these environment variables, then use `https://<project>.vercel.app/mcp` as the connector URL:

| Variable | Value |
| --- | --- |
| `MAC_URL` | The Mac's public address, such as `https://<your-mac>.<tailnet>.ts.net` |
| `RELAY_TOKEN_SHA256` | SHA-256 of `IMESSAGE_HTTP_TOKEN` in hex: `printf %s "<token>" \| shasum -a 256`. Vercel never stores the token itself. |
| `GROK_BUILD_AGENT_ID` | The `bc-…` id in the cloud agent's URL |
| `GROK_BUILD_API_KEY` | A personal Grok Build key from [grok.com/dashboard/api-keys](https://grok.com/dashboard/api-keys) with the **Run agents** permission. A Grok API (`api.grok.com`) key does not work. Save it as a sensitive variable. |

The relay serves `/mcp` only. `/events`, `/attachments` and `/admin` stay on the Mac's own address. Vercel limits a request to 4.5 MB, so send bigger files by `url`.

Logs are in `~/.imessage-connector/connector.log`. To update, re-download the code and re-run the installer; your settings, queue, opt-outs and audit log in `~/.imessage-connector/` are kept.

## ⚙️ Configuration

Edit `~/.imessage-connector/env`, then re-run `./scripts/install-macos.sh`. Approval, pacing and transcription settings are listed in their sections above.

| Variable | Default | Purpose |
| --- | --- | --- |
| `IMESSAGE_HTTP_TOKEN` | *generated* | Bearer token for `/mcp`, `/events` and `/attachments` |
| `IMESSAGE_ADMIN_TOKEN` | off | Separate token that turns on `/admin` (approve, pause, audit, opt-outs) |
| `IMESSAGE_HTTP_HOST` / `IMESSAGE_HTTP_PORT` | `0.0.0.0` / `8787` | Bind address |
| `IMESSAGE_READ_ONLY` | `0` | `1` removes every tool that can send |
| `IMESSAGE_WEBHOOK_URL` / `IMESSAGE_WEBHOOK_SECRET` | — | Push events to your agent |
| `IMESSAGE_WEBHOOK_INCLUDE_FROM_ME` | `0` | Also push your own sends |
| `IMESSAGE_OPT_OUT_REPLY` | — | One confirmation text when someone opts out |
| `IMESSAGE_DELIVERY_TIMEOUT_MS` | `15000` | How long a waiting send waits for confirmation |
| `IMESSAGE_MIN_SEND_INTERVAL_MS` | `1000` | Minimum gap between any two sends |
| `IMESSAGE_MAX_ATTACHMENT_BYTES` | 100 MB | Per-file send limit |
| `IMESSAGE_MAX_INLINE_BYTES` | 8 MB | Bigger received files use `GET /attachments/:id` |
| `IMESSAGE_STATE_DIR` | `~/.imessage-connector` | Queue, opt-outs, audit log, search index |

### HTTP endpoints

| Route | Auth | Purpose |
| --- | --- | --- |
| `POST /mcp` | Bearer | MCP over Streamable HTTP |
| `GET /events` | Bearer | Live stream of messages, send updates, opt-outs, pause/resume (SSE) |
| `GET /attachments/:id` | Bearer | Download a received file |
| `GET /admin/outbox?status=…` | Admin | List sends |
| `POST /admin/outbox/:id/approve`, `/reject`, `/cancel` | Admin | Act on a send |
| `POST /admin/pause`, `/admin/resume` | Admin | Kill switch |
| `GET /admin/audit`, `GET /admin/opt-outs`, `DELETE /admin/opt-outs/:handle` | Admin | Audit log and opt-outs |
| `GET /health` | none | `{"ok":true,"database_readable":true}` |

## 🔒 Security

This connector can read every text you've ever received and send texts as you. Treat it that way.

- **Tokens are the locks.** Keep them out of screenshots and repos. To rotate, delete `~/.imessage-connector/env` and re-run the installer.
- **Use HTTPS on the public internet.** Tailscale Funnel or a tunnel handles TLS. The server itself speaks plain HTTP and refuses to start in HTTP mode without a token.
- **Least privilege.** Turn on approvals, and use `IMESSAGE_ALLOWED_RECIPIENTS` or `IMESSAGE_READ_ONLY` for agents that don't need full access.
- **Separate admin access.** The admin token must differ from the agent token.
- **Your history is opened read-only.** The connector writes only to its own `state.db`.

Found a vulnerability? Please open a private security advisory on GitHub rather than a public issue.

## 🤝 Responsible use

You're sending from your personal Apple ID. Apple suspends iMessage on accounts that cold-text in bulk and get reported as junk. If you text people for business, follow the rules where you are: in the US that includes consent, honoring STOP requests, and quiet hours under the TCPA. The defaults help, but they don't make spam OK. Don't use this for spam.

## ⚠️ Limitations

- Needs a Mac; Messages has no API on iOS.
- SMS depends on your iPhone being powered on and online.
- Can't send tapbacks, edits or unsends, and can't mark messages as read. AppleScript doesn't expose them. Reading them works.
- Quiet hours use one time zone (yours), not each recipient's.
- Carriers compress MMS photos to roughly 1 MB.
- 10-digit numbers are assumed to be US (+1).

## 🧪 Development

```bash
npm ci
npm test                     # end-to-end tests, runs on any OS
npm run relay:tools          # updates the relay's tool list after a tool changes
npm run check:applescript    # compiles the AppleScript with osacompile (macOS)
npm run dev                  # tsc --watch
```

The tests build a synthetic `chat.db` and Contacts database with the real macOS schemas, and swap in a fake Messages.app. They cover sending, SMS fallback, approvals by text, the kill switch, opt-outs, pacing, quiet hours, scheduling, attachments, transcription, live alerts, the admin API and the double-send guard, all without a Mac or an Apple ID.

[CI](.github/workflows/ci.yml) runs the suite on Linux and macOS with Node 22 and 24, and compiles the AppleScript on macOS. Pushing a `v*` tag [publishes to npm](.github/workflows/release.yml).

```
src/
├── index.ts          stdio + HTTP server: /mcp, /events, /attachments, /admin
├── server.ts         MCP tools and prompts
├── screen-server.ts  screen, click, and type tools on the same connector
├── runtime.ts        wires everything together; event bus
├── db.ts             read-only chat.db queries
├── outbox.ts         send queue: approvals, pacing, schedules, delivery, SMS fallback
├── control.ts        approve-by-text, kill switch, STOP/START
├── policy.ts         quiet hours, templates, command parsing
├── state.ts          the connector's own state.db
├── search.ts         full-text index
├── contacts.ts       Contacts names
├── transcribe.ts     voice notes
├── send.ts           AppleScript bridge to Messages.app
├── attachments.ts    staging outgoing files, reading received ones
├── watcher.ts        instant new-message detection
├── webhook.ts        signed webhook delivery
└── attributedBody.ts decoder for macOS's encoded message bodies
```

Contributions are welcome. Open an issue to discuss bigger changes, and keep `npm test` green. See the [changelog](CHANGELOG.md).

## 🗺️ Roadmap

These are the next openings. Each one is meant to be picked up on its own.

1. **More skills.** Add playbooks beside the three that ship today, such as appointment reminders and delivery follow-ups, as a skill file and an MCP prompt.
2. **Recipient time zones.** Quiet hours currently use one time zone. Hold a first-time text until morning where that person is.
3. **One-line install.** A Homebrew formula or install script that checks Node, Full Disk Access, and Messages sign-in before starting the service.
4. **Richer group sends.** Show who is in a group before an approval goes out, and keep the approval text short when the group is large.

## 📄 License

[MIT](LICENSE) © Brandon Crenshaw

<div align="center">
<sub>Not affiliated with or endorsed by Apple. iMessage is a trademark of Apple Inc.</sub>
</div>
