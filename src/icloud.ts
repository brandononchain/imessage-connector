import { execFile } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { promisify } from "node:util";
import type { Config } from "./config.js";

const run = promisify(execFile);

export const ICLOUD_KEYCHAIN_SERVICE = "imessage-connector.icloud";
const REPAIR_COOLDOWN_MS = 10 * 60_000;

export type ICloudRepair =
  | "signed_in"
  | "submitted"
  | "needs_password"
  | "needs_verification"
  | "wrong_password"
  | "vault_empty"
  | "no_dialog"
  | "failed";

export interface ICloudStatus {
  signed_in: boolean;
  messages_authenticated: boolean | null;
  icloud_authenticated: boolean | null;
  apple_id: string | null;
  vault_saved: boolean;
  last_repair: ICloudRepair | null;
  next: string;
}

interface RepairState {
  at: number;
  result: ICloudRepair;
  vaultSavedAt: number;
}

function accountsPath(): string {
  return process.env.IMESSAGE_ACCOUNTS_DB ?? join(homedir(), "Library", "Accounts", "Accounts4.sqlite");
}

function repairScript(): string {
  return process.env.IMESSAGE_ICLOUD_REPAIR ?? new URL("../scripts/icloud-repair.applescript", import.meta.url).pathname;
}

function statePath(config: Config): string {
  return join(config.stateDir, "icloud-repair.json");
}

function readRepairState(config: Config): RepairState | null {
  try {
    return JSON.parse(readFileSync(statePath(config), "utf8")) as RepairState;
  } catch {
    return null;
  }
}

function writeRepairState(config: Config, state: RepairState) {
  writeFileSync(statePath(config), JSON.stringify(state), { mode: 0o600 });
}

/** Messages and iCloud each have their own account row. The Apple ID row can stay signed in while those two are not. */
export function readAccountAuth(dbPath = accountsPath()): {
  messages: boolean | null;
  icloud: boolean | null;
  appleId: string | null;
} {
  if (!existsSync(dbPath)) return { messages: null, icloud: null, appleId: null };
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const rows = db
      .prepare(
        `SELECT t.ZIDENTIFIER AS kind, a.ZAUTHENTICATED AS authenticated, a.ZUSERNAME AS username
         FROM ZACCOUNT a JOIN ZACCOUNTTYPE t ON a.ZACCOUNTTYPE = t.Z_PK
         WHERE t.ZIDENTIFIER IN ('com.apple.account.IdentityServices', 'com.apple.account.AppleAccount', 'com.apple.account.AppleIDAuthentication')`,
      )
      .all() as Array<{ kind: string; authenticated: number; username: string | null }>;
    const flag = (kind: string) => {
      const row = rows.find((r) => r.kind === kind);
      return row ? row.authenticated === 1 : null;
    };
    const apple = rows.find((r) => r.kind === "com.apple.account.AppleIDAuthentication" || r.kind === "com.apple.account.AppleAccount");
    return {
      messages: flag("com.apple.account.IdentityServices"),
      icloud: flag("com.apple.account.AppleAccount"),
      appleId: apple?.username ?? rows.find((r) => r.username)?.username ?? null,
    };
  } finally {
    db.close();
  }
}

export async function vaultSaved(account = userInfo().username): Promise<boolean> {
  if (process.env.IMESSAGE_ICLOUD_VAULT === "1") return true;
  if (process.env.IMESSAGE_ICLOUD_VAULT === "0") return false;
  try {
    await run("/usr/bin/security", ["find-generic-password", "-s", ICLOUD_KEYCHAIN_SERVICE, "-a", account], { timeout: 8_000 });
    return true;
  } catch {
    return false;
  }
}

function nextStep(status: Omit<ICloudStatus, "next">): string {
  if (status.signed_in) return "Messages and iCloud are signed in.";
  if (!status.vault_saved) {
    return "Save the Apple Account password on the Mac with: node dist/index.js icloud-save. Do not paste the password into chat.";
  }
  if (status.last_repair === "needs_verification") {
    return "Apple asked for a verification code. Approve it on a trusted device. The password alone cannot finish this sign-in.";
  }
  if (status.last_repair === "wrong_password") {
    return "The saved password was rejected. Save it again on the Mac with: node dist/index.js icloud-save.";
  }
  return "Call icloud_relogin to enter the saved password. If Apple asks for a verification code, approve it on a trusted device.";
}

export async function icloudStatus(config: Config): Promise<ICloudStatus> {
  const auth = readAccountAuth();
  const saved = await vaultSaved();
  const last = readRepairState(config);
  const signedIn = auth.messages === true && auth.icloud !== false;
  const status = {
    signed_in: signedIn,
    messages_authenticated: auth.messages,
    icloud_authenticated: auth.icloud,
    apple_id: auth.appleId,
    vault_saved: saved,
    last_repair: last?.result ?? null,
  };
  return { ...status, next: nextStep(status) };
}

async function runRepair(account: string): Promise<ICloudRepair> {
  if (process.env.IMESSAGE_ICLOUD_REPAIR_RESULT) return process.env.IMESSAGE_ICLOUD_REPAIR_RESULT as ICloudRepair;
  try {
    const { stdout } = await run("/usr/bin/osascript", [repairScript(), ICLOUD_KEYCHAIN_SERVICE, account], {
      timeout: 30_000,
    });
    const token = stdout.trim().split("\n").pop() ?? "";
    const allowed: ICloudRepair[] = ["submitted", "needs_verification", "wrong_password", "vault_empty", "no_dialog", "needs_password"];
    return allowed.includes(token as ICloudRepair) ? (token as ICloudRepair) : "failed";
  } catch {
    return "failed";
  }
}

export async function repairICloud(config: Config, { force = false } = {}): Promise<ICloudStatus> {
  const before = await icloudStatus(config);
  if (before.signed_in) return before;
  if (!before.vault_saved) return before;

  const previous = readRepairState(config);
  if (!force && previous?.result === "wrong_password") return before;
  if (!force && previous && Date.now() - previous.at < REPAIR_COOLDOWN_MS && previous.result !== "signed_in") {
    return { ...before, last_repair: previous.result, next: nextStep({ ...before, last_repair: previous.result }) };
  }

  const account = userInfo().username;
  let result = await runRepair(account);
  // Give Accounts a moment to mark the rows authenticated after the password is accepted.
  for (let i = 0; i < 8 && result === "submitted"; i++) {
    await new Promise((r) => setTimeout(r, 1000));
    const auth = readAccountAuth();
    if (auth.messages === true) {
      result = "signed_in";
      break;
    }
  }
  if (result === "submitted") {
    const ui = await icloudStatus(config);
    if (!ui.signed_in) result = "needs_verification";
  }

  writeRepairState(config, { at: Date.now(), result, vaultSavedAt: previous?.vaultSavedAt ?? 0 });
  const after = await icloudStatus(config);
  return { ...after, last_repair: result, next: nextStep({ ...after, last_repair: result }) };
}

/** Ask on the Mac's screen, then store the password in the login keychain. The password is not printed. */
export async function saveICloudPassword(): Promise<{ saved: boolean; apple_id: string | null }> {
  const auth = readAccountAuth();
  const label = auth.appleId ?? "this Apple Account";
  const script = `display dialog "Save the Apple Account password for ${label.replace(/"/g, "")} in the Mac keychain. It is used only to sign back in when iCloud logs out." default answer "" with hidden answer buttons {"Cancel", "Save"} default button "Save"`;
  const { stdout } = await run("/usr/bin/osascript", ["-e", script], { timeout: 300_000 });
  const password = /text returned:(.*)$/s.exec(stdout)?.[1] ?? "";
  if (!password) throw new Error("No password was entered.");
  const account = userInfo().username;
  try {
    await run("/usr/bin/security", ["add-generic-password", "-U", "-s", ICLOUD_KEYCHAIN_SERVICE, "-a", account, "-w", password], {
      timeout: 8_000,
    });
  } finally {
    // Drop the only copy this process holds.
  }
  return { saved: true, apple_id: auth.appleId };
}

export function startICloudWatch(config: Config) {
  if (process.env.IMESSAGE_ICLOUD_WATCH !== "1") return;
  const tick = () => {
    void repairICloud(config).catch(() => {});
  };
  tick();
  setInterval(tick, 60_000).unref();
}
