import { execFile } from "node:child_process";
import { promisify } from "node:util";

const run = promisify(execFile);

export type Service = "iMessage" | "SMS";

/**
 * One script for every send. Values arrive as argv, never spliced into the source, so message
 * text can't inject AppleScript. argv: mode, service, target, text, file paths...
 *
 * `participant <handle> of <account>` resolves any phone or email, so this works for numbers you've
 * never texted. If it can't, it falls back to an existing 1:1 chat with that handle.
 */
export const SCRIPT = `
on run argv
  set sendMode to item 1 of argv
  set svcName to item 2 of argv
  set targetId to item 3 of argv
  set msgText to item 4 of argv
  set theFiles to {}
  repeat with i from 5 to (count of argv)
    set end of theFiles to (POSIX file (item i of argv))
  end repeat
  tell application "Messages"
    if sendMode is "chat" then
      set dest to chat id targetId
    else
      if svcName is "SMS" then
        set svc to 1st account whose service type = SMS
      else
        set svc to 1st account whose service type = iMessage
      end if
      try
        set dest to participant targetId of svc
      on error
        try
          set dest to chat id (svcName & ";-;" & targetId)
        on error
          set dest to chat id ("any;-;" & targetId)
        end try
      end try
    end if
    if msgText is not "" then send msgText to dest
    repeat with i from 1 to (count of theFiles)
      send (item i of theFiles) to dest
    end repeat
  end tell
end run`;

export interface SendTarget {
  /** Phone number or email for a 1:1 message (new or existing). */
  to?: string;
  /** Existing chat id (from list_chats), required for group chats. */
  chatId?: string;
  service: Service;
  text: string;
  files: string[];
}

export function buildOsascriptArgs(t: SendTarget): string[] {
  if (t.chatId) return ["-e", SCRIPT, "chat", t.service, t.chatId, t.text, ...t.files];
  if (t.to) return ["-e", SCRIPT, "person", t.service, t.to, t.text, ...t.files];
  throw new Error("Give either `to` or `chat_id`.");
}

export async function runSend(t: SendTarget): Promise<void> {
  // IMESSAGE_OSASCRIPT lets tests swap in a fake Messages.app.
  const bin = process.env.IMESSAGE_OSASCRIPT ?? "osascript";
  if (process.platform !== "darwin" && !process.env.IMESSAGE_OSASCRIPT) {
    throw new Error("Sending needs macOS with Messages.app signed in to your Apple ID.");
  }
  try {
    await run(bin, buildOsascriptArgs(t), { timeout: 60_000 });
  } catch (err) {
    const stderr = (err as { stderr?: string }).stderr?.trim();
    const hint =
      t.service === "SMS"
        ? " For SMS, turn on iPhone > Settings > Apps > Messages > Text Message Forwarding for this Mac, and keep the iPhone online."
        : "";
    throw new Error(`Messages couldn't send: ${stderr || (err as Error).message}.${hint}`);
  }
}
