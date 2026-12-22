<div align="center">

# 💬 imessage-connector

**Give your AI agent a phone number.**

An MCP server that lets any agent read and send **iMessage and SMS** from your own number:<br>
text new numbers, send and receive photos and files, and get new texts the moment they land.

[![MCP](https://img.shields.io/badge/MCP-server-000000)](https://modelcontextprotocol.io)
[![macOS](https://img.shields.io/badge/macOS-13%2B-000000?logo=apple&logoColor=white)](#requirements)
[![Node](https://img.shields.io/badge/node-%E2%89%A522.13-339933?logo=node.js&logoColor=white)](https://nodejs.org)
[![TypeScript](https://img.shields.io/badge/TypeScript-strict-3178C6?logo=typescript&logoColor=white)](src)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)

[Quick start](#-quick-start) · [Tools](#-tools) · [Instant alerts](#-instant-alerts) · [Run it 24/7](#%EF%B8%8F-run-it-247) · [Security](#-security)

</div>

---

## ✨ Why

iPhones have no API for Messages. The only clean way in is a Mac signed in to the same Apple ID. This connector runs on that Mac and turns Messages.app into a small, well-behaved MCP server that any agent can use, including Grok Bot, Claude, Cursor and your own harness.

- 📤 **Text anyone.** New numbers included. If a number isn't on iMessage, it falls back to SMS automatically.
- ✅ **Know it landed.** Every send waits for Messages to confirm and reports `delivered`, `sent`, `pending` or `failed`.
- 📎 **Attachments both ways.** Send files from a path, a URL or base64. Read received photos, with iPhone HEIC converted to JPEG so models can see them.
- ⚡ **Instant alerts.** New texts arrive within about a second via a live event stream, a signed webhook, or a tool that blocks until the next message.
- 🔒 **Local and read-only.** Your history never leaves the Mac except through the tools you call, and the Messages database is never written to.
- 🪶 **Small.** About 1,300 lines of TypeScript, two runtime dependencies, no native modules.

## 🧭 How it works

```mermaid
flowchart LR
    A["🤖 Your agent<br/>Grok Bot · Claude · Cursor"] -- "MCP over HTTPS<br/>Bearer token" --> B
    subgraph Mac["🖥️ Mac signed in to your Apple ID"]
        B["imessage-connector"] -- "read-only SQL" --> C[("chat.db")]
        B -- "AppleScript" --> D["Messages.app"]
        D --> C
    end
    D -- "iMessage" --> E["☁️ Apple"]
    D -- "SMS / MMS relay" --> F["📱 Your iPhone"]
    B -- "webhook · SSE" --> A
```

- **Reading** queries `~/Library/Messages/chat.db` directly, read-only. It decodes the `attributedBody` format newer macOS uses and hides tapbacks and system rows.
- **Sending** drives Messages.app with AppleScript. Message text is passed as arguments, never pasted into the script, so it can't run code.
- **SMS** goes out through your iPhone using Apple's Text Message Forwarding.
- **Alerts** come from a file watcher on the database and its write-ahead log, with a 1-second poll as a safety net.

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

1. **Full Disk Access** for the `node` binary the installer prints: **System Settings › Privacy & Security › Full Disk Access › +**. Then restart the service:
   ```bash
   launchctl kickstart -k gui/$(id -u)/com.imessage-connector
   ```
2. **Automation:** click **OK** on the "node wants to control Messages" prompt the first time it sends.

Check it:

```bash
curl -s http://127.0.0.1:8787/health
# {"ok":true,"database_readable":true}
```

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
      "command": "node",
      "args": ["/path/to/imessage-connector/dist/index.js"]
    }
  }
}
```

</details>

## 🧰 Tools

| Tool | What it does |
| --- | --- |
| `send_message` | Text a phone or email (new or existing), or a group by `chat_id`. Text, attachments, or both. Returns delivery status. |
| `wait_for_messages` | Blocks until a new text arrives, then returns it immediately. Filter by chat or person. |
| `read_messages` | One conversation, oldest first, with attachment info. `since_id` returns only newer messages. |
| `get_attachment` | A received file. Images come back viewable; other files come back as a resource. |
| `list_chats` | Recent conversations with participants and the last message |
| `search_messages` | Text search across all conversations |
| `get_message` | One message by id, with its latest delivery status |
| `get_latest_message_id` | Bookmark for `since_id` |

Set `IMESSAGE_READ_ONLY=1` to remove `send_message` entirely.

### Sending

```jsonc
// send_message
{
  "to": "(312) 555-0142",          // or "chat_id": "iMessage;+;chat123…" for groups
  "text": "Your quote is ready 🚗",
  "service": "auto",                // auto | iMessage | SMS
  "attachments": [
    { "url": "https://example.com/quote.pdf" },
    { "path": "/Users/me/Desktop/lot.jpg" },
    { "data_base64": "iVBORw0…", "filename": "photo.png" }
  ]
}
```

```jsonc
// result
{
  "status": "delivered",
  "service": "SMS",
  "to": "+13125550142",
  "new_recipient": true,
  "fell_back_to_sms": true,
  "messages": [ /* the sent rows, with ids */ ]
}
```

With `service: "auto"`:
- **Known contacts** get whatever you last used with them.
- **New numbers** try iMessage first and resend as SMS if Messages reports the number isn't on iMessage.

## ⚡ Instant alerts

Pick whichever fits your agent. All three work at once.

**1 · Live event stream (SSE).** Best when your agent can't accept inbound connections.

```bash
curl -N -H "Authorization: Bearer $TOKEN" https://<your-mac>/events
# id: 48213
# event: message
# data: {"id":48213,"from":"+13125550142","text":"Running 10 min late", …}
```

Reconnects send `Last-Event-ID` and replay anything missed. Add `?include_from_me=1` to include your own sends.

**2 · Signed webhook.** Set `IMESSAGE_WEBHOOK_URL` and `IMESSAGE_WEBHOOK_SECRET`. The connector POSTs each new text, retrying up to 3 times:

```js
// verify in your receiver
const expected = "sha256=" + crypto.createHmac("sha256", SECRET).update(rawBody).digest("hex");
if (req.headers["x-imessage-signature"] !== expected) return res.status(401).end();
```

**3 · `wait_for_messages`.** Lets the agent block until the next text arrives, with no extra setup.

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

Logs are in `~/.imessage-connector/connector.log`. To update, re-download the code and re-run the installer; your settings in `~/.imessage-connector/env` are kept.

## ⚙️ Configuration

Edit `~/.imessage-connector/env`, then re-run `./scripts/install-macos.sh`.

| Variable | Default | Purpose |
| --- | --- | --- |
| `IMESSAGE_HTTP_TOKEN` | *generated* | Bearer token for every route except `/health` |
| `IMESSAGE_HTTP_HOST` / `IMESSAGE_HTTP_PORT` | `0.0.0.0` / `8787` | Bind address |
| `IMESSAGE_ALLOWED_RECIPIENTS` | *anyone* | Comma-separated allowlist of phones and emails |
| `IMESSAGE_MAX_NEW_RECIPIENTS_PER_DAY` | `100` | First-time recipients per rolling 24h (`0` = no cap) |
| `IMESSAGE_READ_ONLY` | `0` | `1` removes `send_message` |
| `IMESSAGE_WEBHOOK_URL` / `IMESSAGE_WEBHOOK_SECRET` | — | Push new texts to your agent |
| `IMESSAGE_WEBHOOK_INCLUDE_FROM_ME` | `0` | Also push your own sends |
| `IMESSAGE_DELIVERY_TIMEOUT_MS` | `15000` | How long a send waits for confirmation |
| `IMESSAGE_MAX_ATTACHMENT_BYTES` | 100 MB | Per-file send limit |
| `IMESSAGE_MAX_INLINE_BYTES` | 8 MB | Bigger received files use `GET /attachments/:id` |

### HTTP endpoints

| Route | Auth | Purpose |
| --- | --- | --- |
| `POST /mcp` | Bearer | MCP over Streamable HTTP |
| `GET /events` | Bearer | Live stream of new messages (SSE) |
| `GET /attachments/:id` | Bearer | Download a received file |
| `GET /health` | none | `{"ok":true,"database_readable":true}` |

## 🔒 Security

This connector can read every text you've ever received and send texts as you. Treat it that way.

- **The token is the only lock.** Keep it out of screenshots and repos. To rotate it, delete `~/.imessage-connector/env` and re-run the installer.
- **Use HTTPS on the public internet.** Tailscale Funnel or a tunnel handles TLS. The server itself speaks plain HTTP and refuses to start in HTTP mode without a token.
- **Least privilege.** Use `IMESSAGE_ALLOWED_RECIPIENTS` or `IMESSAGE_READ_ONLY` for agents that don't need full access.
- **Your history is opened read-only,** and sending only ever goes through Messages.app.

Found a vulnerability? Please open a private security advisory on GitHub rather than a public issue.

## 🤝 Responsible use

You're sending from your personal Apple ID. Apple suspends iMessage on accounts that cold-text in bulk and get reported as junk, which is why new recipients are capped at 100 per day by default. If you text people for business, follow the rules where you are: in the US that includes consent, honoring STOP requests, and quiet hours under the TCPA. Don't use this for spam.

## ⚠️ Limitations

- Needs a real Mac; Messages has no API on iOS.
- SMS depends on your iPhone being powered on and online.
- Can't send tapbacks, edits or unsends, and can't mark messages as read. AppleScript doesn't expose them.
- Carriers compress MMS photos to roughly 1 MB.
- 10-digit numbers are assumed to be US (+1).

## 🧪 Development

```bash
npm ci
npm test      # 10 end-to-end tests, runs on any OS
npm run dev   # tsc --watch
```

The tests build a synthetic `chat.db` with the real macOS schema and swap in a fake Messages.app. That covers new-number sends, SMS fallback, attachments, live alerts, webhooks and auth without a Mac or an Apple ID.

```
src/
├── index.ts          stdio + HTTP server, /events, /attachments
├── server.ts         MCP tool definitions
├── db.ts             read-only chat.db queries
├── outbox.ts         sending, delivery tracking, SMS fallback
├── send.ts           AppleScript bridge to Messages.app
├── attachments.ts    staging outgoing files, reading received ones
├── watcher.ts        instant new-message detection
├── webhook.ts        signed webhook delivery
└── attributedBody.ts decoder for macOS's encoded message bodies
```

Contributions are welcome. Open an issue to discuss bigger changes, and keep `npm test` green.

## 📄 License

[MIT](LICENSE) © Brandon Crenshaw

<div align="center">
<sub>Not affiliated with or endorsed by Apple. iMessage is a trademark of Apple Inc.</sub>
</div>
