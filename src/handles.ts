/**
 * Normalize phone numbers and emails so "(312) 555-0142", "312-555-0142" and "+13125550142"
 * all compare equal. Defaults to US (+1) for 10-digit numbers.
 */
export function normalizeHandle(raw: string): string {
  const value = raw.trim();
  if (value.includes("@")) return value.toLowerCase();
  const digits = value.replace(/[^\d]/g, "");
  if (!digits) return value;
  if (value.startsWith("+")) return `+${digits}`;
  if (digits.length === 10) return `+1${digits}`;
  if (digits.length === 11 && digits.startsWith("1")) return `+${digits}`;
  return `+${digits}`;
}

export function isAllowed(recipient: string, allowlist: string[] | null): boolean {
  if (!allowlist) return true;
  const target = normalizeHandle(recipient);
  return allowlist.some((entry) => normalizeHandle(entry) === target);
}
