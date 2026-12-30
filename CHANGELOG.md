# Changelog

## 0.5.0

- **iCloud vault.** Save the Apple Account password in the Mac keychain with `node dist/index.js icloud-save`. If Messages or iCloud logs out, the connector can enter that password again. Apple's verification code still has to be approved on a trusted device. The password is never returned by a tool or written to the log.

## 0.4.0

- **Screen control.** With `MAC_SCREEN_CONTROL=1`, the same `/mcp` connector can see the Mac screen and click, type, scroll, and press keys. Grok Bot needs only the existing connector URL and token.
- **Wake relay.** An optional Vercel function in `relay/` keeps the connector reachable while a cloud agent's Mac is off, and adds `mac_status` and `wake_mac`.
- **Fixed:** strict MCP clients rejected results from `send_message`, `get_connector_status` and three other tools, because their output schemas forbade extra fields. A text could be sent and still be reported as an error.

## 0.3.0

### Approvals and safety
- **Approve by text.** With `IMESSAGE_OWNER_HANDLE` set, texts to new contacts and group chats wait for you to reply `Y <code>` or `N <code>`. You choose the rules with `IMESSAGE_REQUIRE_APPROVAL`, and requests expire after `IMESSAGE_APPROVAL_TIMEOUT_HOURS`.
- **Kill switch.** Text `PAUSE BOT` to stop all sending, `RESUME BOT` to continue, or `BOT STATUS` for counts.
- **Opt-outs.** STOP, UNSUBSCRIBE and similar replies are recorded automatically, cancel queued sends, and block future ones. START reverses it, and `IMESSAGE_OPT_OUT_REPLY` adds an optional confirmation text. Agents can opt people out with the `opt_out` tool.
- **Pacing and quiet hours** for first-time recipients: `IMESSAGE_NEW_RECIPIENT_INTERVAL_SEC` (with jitter) and `IMESSAGE_QUIET_HOURS` with `IMESSAGE_TIMEZONE`. The daily cap now counts queued sends.
- **Audit log** of every request, approval, delivery, failure, opt-out and pause: the `get_audit_log` tool and `GET /admin/audit`.
- **Admin API** on its own token (`IMESSAGE_ADMIN_TOKEN`): list, approve, reject and cancel sends, pause and resume, manage opt-outs.

### Speed
- **Sends without waiting.** `wait: false` returns instantly with a `request_id`, and results arrive via `get_send_status`, `list_outbox`, the event stream or the webhook.
- **Full-text search** over your whole history, indexed in the background and kept current.
- **Cached handle lookups,** rebuilt only when the handle table changes.
- **No double sends.** Several connector processes can share one queue safely, because each send is claimed by exactly one process.

### Features
- **Scheduled sends** (`send_at`, up to 7 days) and `cancel_send`.
- **Templates:** `{{first_name}}`, `{{name}}`, `{{company}}` from Contacts, plus your own `variables`.
- **Contacts names** on messages and chats, and the `search_contacts` tool.
- **More in each message:** read receipts (`read_at`), tapbacks (`reactions`), edits, unsends and threaded replies (`reply_to_id`).
- **Voice-note transcription** (`transcribe_attachment`) through any Whisper-compatible API, with caching.
- **More events.** The event stream and webhook now also carry `send.updated`, `opt_out`, `opt_in`, `bot.paused` and `bot.resumed`.
- **Status tool.** `get_connector_status` reports whether sending is paused, the approval rules, queue counts, the daily cap, quiet hours and search-index progress.

### Skills
- **Three bundled skills:** inbox triage, follow-ups and compliant outreach. Each also ships as an MCP prompt (`inbox_triage`, `follow_ups`, `outreach`).

### Development
- **GitHub Actions CI** on Linux and macOS with Node 22 and 24, including an `osacompile` check of the AppleScript.
- **Release workflow:** push a `v*` tag to publish to npm with provenance and create a GitHub release.
- **Output schemas** on `send_message`, `get_send_status`, `cancel_send`, `wait_for_messages` and `get_connector_status`.
- **22 end-to-end tests,** up from 10.

### Changed
- `send_message` reports send errors as `status: "failed"` with an `error` field, instead of a tool error. Validation problems such as opt-outs and caps are still tool errors.

## 0.2.0
- **New numbers:** texts to numbers you've never messaged, with automatic SMS fallback.
- **Attachments** in both directions, with HEIC converted to JPEG.
- **Instant alerts** via SSE and signed webhooks, plus `wait_for_messages`.
- **macOS installer** with an always-on LaunchAgent.

## 0.1.0
- First release: read chats, search and send.
