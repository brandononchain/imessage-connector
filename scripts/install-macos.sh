#!/bin/bash
# Installs the connector as an always-on background service (LaunchAgent) on a Mac,
# including a cloud Mac. Run from the project folder, in the logged-in user's Terminal:
#   ./scripts/install-macos.sh
# Re-run any time to apply changes to ~/.imessage-connector/env.
set -euo pipefail

LABEL="com.imessage-connector"
APP_DIR="$(cd "$(dirname "$0")/.." && pwd)"
CONF_DIR="$HOME/.imessage-connector"
ENV_FILE="$CONF_DIR/env"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"

[[ "$(uname)" == "Darwin" ]] || { echo "This installer is for macOS."; exit 1; }
command -v node >/dev/null || { echo "Install Node 22.13+ first (brew install node)."; exit 1; }
NODE_BIN="$(node -p 'require("fs").realpathSync(process.execPath)')"
node -e 'const [a,b]=process.versions.node.split(".").map(Number); process.exit(a>22||(a===22&&b>=13)?0:1)' \
  || { echo "Node 22.13+ required (found $(node -v))."; exit 1; }

echo "==> Building"
cd "$APP_DIR"
npm ci --no-audit --no-fund
npm run build

mkdir -p "$CONF_DIR" "$HOME/Library/LaunchAgents"
if [[ ! -f "$ENV_FILE" ]]; then
  cat > "$ENV_FILE" <<EOF
# Settings for the iMessage connector. Edit, then re-run scripts/install-macos.sh.
IMESSAGE_HTTP_TOKEN=$(openssl rand -hex 32)
IMESSAGE_HTTP_HOST=0.0.0.0
IMESSAGE_HTTP_PORT=8787
IMESSAGE_MAX_NEW_RECIPIENTS_PER_DAY=100
# Approvals: your own phone or email. First-time and group texts then wait for you to reply Y <code>.
# IMESSAGE_OWNER_HANDLE=+13125550100
# IMESSAGE_REQUIRE_APPROVAL=new_recipients,groups
# IMESSAGE_QUIET_HOURS=21:00-08:00
# IMESSAGE_ADMIN_TOKEN=$(openssl rand -hex 32)
# IMESSAGE_TRANSCRIBE_URL=https://api.openai.com/v1/audio/transcriptions
# IMESSAGE_TRANSCRIBE_API_KEY=
# IMESSAGE_ALLOWED_RECIPIENTS=+13125550142,+17085550199
# IMESSAGE_WEBHOOK_URL=https://your-harness.example.com/hooks/imessage
# IMESSAGE_WEBHOOK_SECRET=$(openssl rand -hex 16)
EOF
  chmod 600 "$ENV_FILE"
  echo "==> Created $ENV_FILE with a new access token"
fi

# Screen control stays off until this flag is set. It uses the same connector and token.
if ! grep -q 'MAC_SCREEN_CONTROL=' "$ENV_FILE"; then
  printf '\n# Set to 1 to add screen, click, and type tools to the same connector.\n# MAC_SCREEN_CONTROL=1\n' >> "$ENV_FILE"
fi

# Off until the password has been saved with icloud-save. Then the connector re-enters it after a logout.
if ! grep -q 'IMESSAGE_ICLOUD_WATCH=' "$ENV_FILE"; then
  printf '\n# Set to 1 after saving the Apple Account password with icloud-save.\n# IMESSAGE_ICLOUD_WATCH=1\n' >> "$ENV_FILE"
fi

if command -v swiftc >/dev/null; then
  echo "==> Building the screen helper"
  swiftc -O "$APP_DIR/scripts/mac-screen.swift" -o "$CONF_DIR/mac-screen"
else
  echo "==> swiftc not found; screen control needs Xcode command line tools"
fi

# Build EnvironmentVariables for the plist from the env file.
ENV_XML=""
while IFS='=' read -r key value; do
  [[ -z "$key" || "$key" == \#* ]] && continue
  value="${value//&/&amp;}"; value="${value//</&lt;}"; value="${value//>/&gt;}"
  ENV_XML+="    <key>$key</key><string>$value</string>"$'\n'
done < "$ENV_FILE"

# node is launched directly (no shell wrapper) so macOS ties Full Disk Access and Automation to it.
cat > "$PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key>
  <array>
    <string>$NODE_BIN</string>
    <string>$APP_DIR/dist/index.js</string>
    <string>--http</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
$ENV_XML  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ProcessType</key><string>Interactive</string>
  <key>StandardErrorPath</key><string>$CONF_DIR/connector.log</string>
  <key>StandardOutPath</key><string>$CONF_DIR/connector.log</string>
</dict>
</plist>
EOF

launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
launchctl bootstrap "gui/$(id -u)" "$PLIST"
sleep 2

PORT="$(grep -E '^IMESSAGE_HTTP_PORT=' "$ENV_FILE" | cut -d= -f2)"; PORT="${PORT:-8787}"
TOKEN="$(grep -E '^IMESSAGE_HTTP_TOKEN=' "$ENV_FILE" | cut -d= -f2)"
HEALTH="$(curl -s "http://127.0.0.1:$PORT/health" || true)"

cat <<EOF

==> Service running. Health: ${HEALTH:-not responding yet (see $CONF_DIR/connector.log)}

Finish these once on the Mac's screen (Screen Sharing / VNC):
  1. System Settings > Privacy & Security > Full Disk Access: click +, press Cmd+Shift+G and add
       $NODE_BIN
     then run:  launchctl kickstart -k gui/$(id -u)/$LABEL
  2. Messages.app: signed in to your Apple ID, iMessage on.
  3. iPhone: Settings > Apps > Messages > Text Message Forwarding > turn on this Mac (for SMS).
  4. Send one test message through the bot and click OK on the "node wants to control Messages" prompt.
  5. Enable automatic login for this user so the service survives reboots
     (System Settings > Users & Groups).
  6. For screen control, set MAC_SCREEN_CONTROL=1 in $ENV_FILE, re-run this installer, then grant
     Screen Recording and Accessibility to:
       $NODE_BIN

Connect the harness:
  MCP URL:      http://<this-mac>:$PORT/mcp
  Live events:  http://<this-mac>:$PORT/events
  Header:       Authorization: Bearer $TOKEN
EOF
open "x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles" 2>/dev/null || true
