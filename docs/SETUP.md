# Setup guide

A step-by-step walkthrough, with screenshots, from a fresh Mac to an agent that can text, with approvals turned on. It takes about 10 minutes.

You'll need:
- A Mac, physical or a cloud macOS VM, on macOS 13 or later, with Node.js 22.13+ (`brew install node`).
- An Apple ID.
- For SMS: an iPhone signed in to the same Apple ID.

---

## 1. Install the connector

In Terminal on the Mac:

```bash
curl -L https://github.com/brandononchain/imessage-connector/archive/refs/heads/main.tar.gz | tar xz
cd imessage-connector-main
./scripts/install-macos.sh
```

The installer builds the project, creates `~/.imessage-connector/env` with a random access token, and starts an always-on background service. At the end it prints the exact `node` path you need for the next step.

## 2. Give `node` Full Disk Access

The connector reads your message history from `~/Library/Messages/chat.db`, which macOS protects. Only a person can grant this.

1. Open **System Settings › Privacy & Security › Full Disk Access**.
2. Click **+**, press **Cmd+Shift+G**, paste the `node` path from step 1, and click **Open**.
3. Make sure the **node** toggle is on.

![Full Disk Access with node enabled](images/01-full-disk-access.png)

Then restart the service so it picks up the permission:

```bash
launchctl kickstart -k gui/$(id -u)/com.imessage-connector
```

## 3. Check that it can read Messages

```bash
curl -s http://127.0.0.1:8787/health
```

You want `"database_readable":true`:

![Health check returning ok and database_readable true](images/02-health-check.png)

If it says `false`, Full Disk Access isn't applied yet. Check that the toggle is on for the same `node` path the installer printed, then run the `kickstart` command again.

## 4. Sign in to Messages

Open **Messages**, sign in with your Apple ID, and make sure iMessage is on (**Messages › Settings › iMessage**).

Send yourself a test through your agent. The first time it sends, macOS asks whether **node** may control Messages. Click **OK**. Your test shows up in the conversation:

![Messages signed in, showing connector test messages](images/03-messages-signed-in.png)

### SMS (optional)

To text phone numbers that aren't on iMessage, go to the iPhone's **Settings › Apps › Messages › Text Message Forwarding** and turn on this Mac. The iPhone needs to stay powered on and online.

## 5. Connect the Mac to Tailscale

[Tailscale](https://tailscale.com) gives the Mac a stable, secure address without opening any ports.

```bash
brew install --cask tailscale
```

Open the Tailscale app, sign in, and confirm the Mac shows as connected:

![Tailscale connected, with the Mac listed under Devices](images/04-tailscale-connected.png)

If your agent runs on a device that's on your tailnet, you can skip to step 7 and use `http://<mac-name>:8787/mcp`.

## 6. Publish it with Tailscale Funnel

Hosted agents such as Grok Bot reach your connector over the public internet. [Funnel](https://tailscale.com/kb/1223/funnel) gives the Mac a public HTTPS address that forwards to the connector:

```bash
tailscale funnel --bg 8787
```

- **First time:** it prints a link to enable Funnel for your tailnet. Open it, approve, and run the command again.
- **Your public URL:** printed when it starts, looking like `https://<mac-name>.<tailnet>.ts.net`.
- **Reboots:** `--bg` keeps Funnel running across them.

Check it from another computer:

```bash
curl -s https://<mac-name>.<tailnet>.ts.net/health
# {"ok":true,"database_readable":true}
```

## 7. Add the connector to your agent

Use your Funnel URL with `/mcp` on the end, and the token from `~/.imessage-connector/env`. To show the token:

```bash
grep IMESSAGE_HTTP_TOKEN ~/.imessage-connector/env
```

![Connector settings: Remote HTTPS, the ts.net MCP URL, and an Authorization header](images/05-connector-settings.png)

| Field | Value |
| --- | --- |
| Type | Remote HTTPS |
| URL | `https://<mac-name>.<tailnet>.ts.net/mcp` |
| Header name | `Authorization` |
| Header value | `Bearer <token>` |

For Claude Code, Cursor and other clients, see [Connect your agent](../README.md#-connect-your-agent) in the README.

Screen control is a second connector. Uncomment `MAC_SCREEN_TOKEN` in `~/.imessage-connector/env`, re-run the installer, and grant Screen Recording and Accessibility to the `node` binary. Then add a Remote HTTPS connector at `https://<mac-name>.<tailnet>.ts.net/screen/mcp` with `Authorization: Bearer <MAC_SCREEN_TOKEN>`.

## 8. Keep it running

```bash
sudo pmset -a sleep 0 disksleep 0
```

Then turn on **automatic login** in **System Settings › Users & Groups**. The connector starts at login and restarts itself if it crashes, and Tailscale and Funnel come back after a reboot.

## 9. Turn on approvals (recommended)

Add your own phone number or Apple ID email to `~/.imessage-connector/env`:

```bash
IMESSAGE_OWNER_HANDLE=+13125550100
```

Then re-run `./scripts/install-macos.sh`. From now on:
- **New contacts and group chats:** texts to them wait for you. The connector texts you an approval request with a code, and you reply `Y <code>` to send or `N <code>` to cancel.
- **Kill switch:** text `PAUSE BOT` to stop all sending, and `RESUME BOT` to continue.

Opt-outs, pacing and quiet hours work with or without this. See [Approvals and safety](../README.md#-approvals-and-safety) for every setting.

---

## Troubleshooting

| Symptom | Fix |
| --- | --- |
| `"database_readable":false` | Full Disk Access is missing or on a different `node`. Redo step 2, then `kickstart`. |
| `AppleEvent handler failed (-10000)` | Messages isn't signed in. Do step 4. |
| A send hangs or fails the first time | Click **OK** on the "control Messages" prompt on the Mac's screen. |
| iMessage works but SMS fails | Text Message Forwarding is off, or the iPhone is offline. |
| `401 unauthorized` | The header must be exactly `Bearer <token>`, with the current token. |
| Agent can't reach the URL | Check Funnel is running: `tailscale funnel status`. |
| Approval texts never arrive | Check `IMESSAGE_OWNER_HANDLE` is your number or Apple ID email, then re-run the installer. |
| A send says `awaiting_approval` | It's waiting for your `Y <code>` reply. See step 9. |
| iMessage won't activate on a cloud Mac | Some virtual Macs can't activate iMessage with Apple. Try another host or physical hardware. |

Logs are in `~/.imessage-connector/connector.log`.

**Never share a screenshot that shows your token.** If one leaks, delete `~/.imessage-connector/env`, re-run the installer, and update the header in your agent.
