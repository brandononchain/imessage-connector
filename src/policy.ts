import { randomInt } from "node:crypto";
import type { Config } from "./config.js";
import type { Contact } from "./contacts.js";

/** Minutes past midnight in `timeZone` for a given instant. */
function localMinutes(ms: number, timeZone: string): number {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(ms);
  const get = (t: string) => Number(parts.find((p) => p.type === t)?.value ?? 0);
  return get("hour") * 60 + get("minute");
}

/** True if `minutes` falls inside a window that may wrap past midnight (e.g. 21:00-08:00). */
function inWindow(minutes: number, w: { start: number; end: number }): boolean {
  if (w.start === w.end) return false;
  return w.start < w.end ? minutes >= w.start && minutes < w.end : minutes >= w.start || minutes < w.end;
}

/** The earliest time at or after `ms` that is outside quiet hours. */
export function nextAllowedTime(ms: number, config: Pick<Config, "quietHours" | "timezone">): number {
  const q = config.quietHours;
  if (!q) return ms;
  const now = localMinutes(ms, config.timezone);
  if (!inWindow(now, q)) return ms;
  const wait = (q.end - now + 1440) % 1440;
  const at = ms + wait * 60_000;
  return at - (at % 60_000); // on the minute
}

const CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789"; // no 0/O, 1/I/L
export const approvalCode = () => Array.from({ length: 4 }, () => CODE_ALPHABET[randomInt(CODE_ALPHABET.length)]).join("");

/** Fill {{placeholders}} from the caller's variables, then the recipient's contact card. */
export function renderTemplate(text: string, vars: Record<string, string> | undefined, contact: Contact | null): string {
  const known: Record<string, string | null | undefined> = {
    name: contact?.name,
    first_name: contact?.first_name ?? contact?.name?.split(" ")[0],
    last_name: contact?.last_name,
    company: contact?.organization,
    ...vars,
  };
  const missing = new Set<string>();
  const out = text.replace(/\{\{\s*([a-zA-Z_][\w]*)\s*\}\}/g, (_, key: string) => {
    const v = known[key];
    if (v === undefined || v === null || v === "") {
      missing.add(key);
      return "";
    }
    return v;
  });
  if (missing.size) {
    throw new Error(`No value for {{${[...missing].join("}}, {{")}}}. Pass it in \`variables\`, or add the person to Contacts.`);
  }
  return out;
}

/** Commands you can text from the owner conversation. */
export type Control =
  | { kind: "approve"; code: string | null }
  | { kind: "reject"; code: string | null }
  | { kind: "pause" }
  | { kind: "resume" }
  | { kind: "status" };

export function parseControl(text: string | null): Control | null {
  const t = (text ?? "").trim().replace(/[.!]+$/, "");
  let m = t.match(/^(?:y|yes|approve|ok|send)\s*#?\s*([a-z0-9]{4})?$/i);
  if (m) return { kind: "approve", code: m[1]?.toUpperCase() ?? null };
  m = t.match(/^(?:n|no|deny|reject|cancel)\s*#?\s*([a-z0-9]{4})?$/i);
  if (m) return { kind: "reject", code: m[1]?.toUpperCase() ?? null };
  if (/^(?:pause|stop)\s+bot$/i.test(t)) return { kind: "pause" };
  if (/^(?:resume|start|unpause)\s+bot$/i.test(t)) return { kind: "resume" };
  if (/^bot\s+status$/i.test(t)) return { kind: "status" };
  return null;
}

/** Carrier-standard opt-out and opt-in keywords, matched against the whole message. */
const OPT_OUT = new Set(["stop", "stopall", "unsubscribe", "cancel", "end", "quit", "opt out", "optout", "stop texting", "remove me"]);
const OPT_IN = new Set(["start", "unstop", "opt in", "optin"]);

export function parseOptKeyword(text: string | null): "out" | "in" | null {
  const t = (text ?? "").trim().toLowerCase().replace(/[.!]+$/, "");
  if (OPT_OUT.has(t)) return "out";
  if (OPT_IN.has(t)) return "in";
  return null;
}

/** Random gap of interval ±30%, in ms. */
export const jittered = (seconds: number) => Math.round(seconds * 1000 * (0.7 + Math.random() * 0.6));
