# imessage-connector

An MCP connector that gives Grok Bot / Lob Bot your iPhone's messaging: **iMessage and SMS to any number (including ones you've never texted), attachments both ways, and instant alerts for new texts.**

iPhones have no API for Messages, so this runs on a **Mac signed in to the same Apple ID**. A cloud Mac works. iMessage goes out from the Mac. SMS relays through your iPhone (Text Message Forwarding), so the iPhone needs to stay powered and online.

## Tools

| Tool | What it does |
| --- | --- |
| `send_message` | Text a phone/email (new or existing) or a chat (groups). Text, attachments, or both. Waits for Messages to confirm and returns `delivered`, `sent`, `pending` or `failed`. |
| `wait_for_messages` | Blocks until a new text arrives and returns it immediately. Filter by chat or person. |
| `read_messages` | A conversation by `chat_id` or phone/email, oldest first, with attachment info. `since_id` returns only newer messages. |
| `get_attachment` | A received file. Images come back viewable (iPhone HEIC photos are converted to JPEG); other files come back as a resource. |
| `list_chats` | Recent conversations with participants and the last message |
| `search_messages` | Text search across all conversations |
| `get_message` | One message by id, with its latest delivery status |
| `get_latest_message_id` | Bookmark for `since_id` |

### Sending to new numbers

With `service: "auto"` (the default):
- **Known contact:** uses whatever you last used with them, iMessage or SMS.
- **New number:** tries iMessage. If Messages reports it failed (the number isn't on iMessage), it resends as SMS and returns `fell_back_to_sms: true`.
- Use `service: "SMS"` or `"iMessage"` to force one.

Results include `new_recipient: true` the first time you text someone. To protect your Apple ID, first-time recipients are capped at **100 per rolling 24 hours** by default (`IMESSAGE_MAX_NEW_RECIPIENTS_PER_DAY`, 0 = no cap). Apple suspends iMessage on accounts that cold-text in bulk and get reported as junk.

### Attachments

Send up to 10 per message. Each one is any of:

```json
{ "path": "/Users/me/Desktop/quote.pdf" }
{ "url": "https://example.com/window-sticker.pdf" }
{ "data_base64": "iVBORw0...", "filename": "lot-photo.jpg" }
```

Files are copied into `~/Pictures/imessage-connector-outbox`, a folder Messages can read, and cleaned up after a day. Received files show up on each message as `attachments: [{ id, name, mime_type, size, downloaded }]`. Fetch them with `get_attachment`, or with `GET /attachments/:id` for big videos.

### Instant alerts

A file watcher on the Messages database picks up each new text within about a second, three ways:

1. **Event stream:** `GET /events` (Server-Sent Events). The harness holds it open and gets `event: message` with the message JSON. Reconnects send `Last-Event-ID` and get anything missed. Add `?include_from_me=1` to also see your own sends. This works when the harness can't accept inbound connections.
2. **Webhook:** set `IMESSAGE_WEBHOOK_URL` and the connector POSTs `{"type":"message.received","message":{...}}` with header `X-iMessage-Signature: sha256=<HMAC of body using IMESSAGE_WEBHOOK_SECRET>`. It retries 3 times.
3. **`wait_for_messages` tool:** for agents that just want to block on "the next text".

## Run it on a cloud Mac

Signed in as the Mac's user, in Terminal:

```bash
git clone <this repo> && cd imessage-connector
./scripts/install-macos.sh
```

The script builds the connector, creates `~/.imessage-connector/env` with a random access token, and installs an always-on background service. It then prints five one-time steps to do over Screen Sharing:

1. Full Disk Access for the `node` binary (it prints the exact path).
2. Messages signed in.
3. Text Message Forwarding on the iPhone.
4. Approve the "control Messages" prompt on the first send.
5. Automatic login.

Check it from anywhere with `curl http://<mac>:8787/health`. You should see `{"ok":true,"database_readable":true}`.

Cloud Mac notes:
- Use a bare-metal Mac (Mac mini/Studio hosting, AWS EC2 Mac). Apple often won't activate iMessage inside macOS virtual machines.
- Put the Mac and the harness on Tailscale, or use an SSH tunnel. The HTTP link isn't encrypted by itself; the token is all that guards your texts.

### Connect the harness

```json
{
  "mcpServers": {
    "imessage": {
      "type": "http",
      "url": "http://<mac-tailscale-name>:8787/mcp",
      "headers": { "Authorization": "Bearer <token from ~/.imessage-connector/env>" }
    }
  }
}
```

If the harness runs on the same Mac, it can use stdio instead: `"command": "node", "args": ["/path/to/dist/index.js"]`.

## Settings (`~/.imessage-connector/env`, then re-run the installer)

| Variable | Default | Purpose |
| --- | --- | --- |
| `IMESSAGE_HTTP_TOKEN` | generated | Bearer token for every route except `/health` |
| `IMESSAGE_HTTP_HOST` / `_PORT` | `0.0.0.0` / `8787` (installer) | Bind address |
| `IMESSAGE_ALLOWED_RECIPIENTS` | anyone | Comma-separated allowlist. Leave unset to text new numbers. |
| `IMESSAGE_MAX_NEW_RECIPIENTS_PER_DAY` | `100` | First-time recipients per 24h, 0 = no cap |
| `IMESSAGE_READ_ONLY` | off | `1` removes `send_message` |
| `IMESSAGE_WEBHOOK_URL` / `_SECRET` | off | Push new texts to the harness |
| `IMESSAGE_WEBHOOK_INCLUDE_FROM_ME` | off | Also push your own sends |
| `IMESSAGE_DELIVERY_TIMEOUT_MS` | `15000` | How long a send waits for confirmation |
| `IMESSAGE_MAX_ATTACHMENT_BYTES` | 100 MB | Per-file send limit |
| `IMESSAGE_MAX_INLINE_BYTES` | 8 MB | Larger received files go through `/attachments/:id` |

Logs: `~/.imessage-connector/connector.log`. Restart: `launchctl kickstart -k gui/$(id -u)/com.imessage-connector`.

## Notes

- Your message history is opened read-only; the connector never writes to it.
- Message text and file paths are passed to AppleScript as arguments, never pasted into the script.
- 10-digit numbers are treated as US (+1).
- SMS photos go out as MMS, which carriers compress to roughly 1 MB.

## Test

```bash
npm test   # synthetic chat.db + a fake Messages.app; runs on any OS
```
