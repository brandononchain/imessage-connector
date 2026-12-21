/**
 * Since macOS Ventura, Messages often leaves `message.text` NULL and stores the body only in
 * `message.attributedBody`, an NSAttributedString in Apple's "typedstream" format.
 * The plain string sits right after the "NSString" class marker, prefixed by a length.
 */
const MARKER = Buffer.from("NSString");

export function decodeAttributedBody(blob: Uint8Array | null | undefined): string | null {
  if (!blob || blob.length === 0) return null;
  const buf = Buffer.from(blob);
  const at = buf.indexOf(MARKER);
  if (at === -1) return null;

  // After the marker: 5 bytes of typedstream bookkeeping, then the length.
  let cursor = at + MARKER.length + 5;
  if (cursor >= buf.length) return null;

  let length = buf[cursor];
  cursor += 1;
  if (length === 0x81) {
    length = buf.readUInt16LE(cursor);
    cursor += 2;
  } else if (length === 0x82) {
    length = buf.readUIntLE(cursor, 3);
    cursor += 3;
  } else if (length === 0x83) {
    length = buf.readUInt32LE(cursor);
    cursor += 4;
  }

  if (cursor + length > buf.length) return null;
  return buf.subarray(cursor, cursor + length).toString("utf8");
}
