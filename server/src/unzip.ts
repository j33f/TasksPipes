/**
 * A small zip reader for files people upload (Excel workbooks, tools' exports): stored or deflated entries, read
 * from the central directory, with limits on the number of entries and on what they inflate to (zip bombs).
 */
import { crc32, inflateRawSync } from "node:zlib";
import { HttpError } from "./errors.js";

const MAX_ENTRIES = 5000;

export interface UnzipLimits {
  /** Most entries of the archive, those not wanted included. */
  maxEntries?: number;
  /** Largest size one entry may inflate to. */
  maxEntry?: number;
  /** Largest size all the entries read may inflate to together. */
  maxTotal?: number;
}

const broken = () => new HttpError(400, "This file is damaged or is not a zip archive");

/** Whether these bytes start like a zip archive. */
export const isZip = (buf: Buffer) => buf.length >= 4 && buf.readUInt32LE(0) === 0x04034b50;

/**
 * The entries of an archive (name → content), only those `want` accepts when given. Encrypted entries and methods
 * other than stored and deflate are refused.
 */
export function unzip(buf: Buffer, want: (name: string) => boolean = () => true, limits: UnzipLimits = {}): Map<string, Buffer> {
  const maxEntry = limits.maxEntry ?? 50 * 1024 * 1024;
  const maxTotal = limits.maxTotal ?? 200 * 1024 * 1024;
  // The end of central directory record is in the last 64 KiB (+ its 22 bytes), after an optional comment.
  const from = Math.max(0, buf.length - 65_557);
  const end = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  if (end < from || end + 22 > buf.length) throw broken();
  const count = buf.readUInt16LE(end + 10);
  if (count > (limits.maxEntries ?? MAX_ENTRIES)) throw new HttpError(400, "This archive holds too many files");
  let p = buf.readUInt32LE(end + 16);
  const files = new Map<string, Buffer>();
  let total = 0;
  for (let i = 0; i < count; i++) {
    if (p + 46 > buf.length || buf.readUInt32LE(p) !== 0x02014b50) throw broken();
    const flags = buf.readUInt16LE(p + 8);
    const method = buf.readUInt16LE(p + 10);
    const crc = buf.readUInt32LE(p + 16);
    const compressed = buf.readUInt32LE(p + 20);
    const size = buf.readUInt32LE(p + 24);
    const nameLen = buf.readUInt16LE(p + 28);
    const offset = buf.readUInt32LE(p + 42);
    const name = buf.subarray(p + 46, p + 46 + nameLen).toString("utf8");
    p += 46 + nameLen + buf.readUInt16LE(p + 30) + buf.readUInt16LE(p + 32);
    if (name.endsWith("/") || !want(name)) continue;
    if (flags & 1) throw new HttpError(400, "Encrypted archives cannot be read");
    if (size > maxEntry || total + size > maxTotal) throw new HttpError(400, "This archive is too large once uncompressed");
    if (offset + 30 > buf.length || buf.readUInt32LE(offset) !== 0x04034b50) throw broken();
    const start = offset + 30 + buf.readUInt16LE(offset + 26) + buf.readUInt16LE(offset + 28);
    if (start + compressed > buf.length) throw broken();
    const raw = buf.subarray(start, start + compressed);
    let data: Buffer;
    try {
      // The declared size may lie: inflating stops past it.
      if (method === 0) data = Buffer.from(raw);
      else if (method === 8) data = inflateRawSync(raw, { maxOutputLength: Math.max(size, 1) });
      else throw new HttpError(400, "This archive uses a compression that cannot be read");
    } catch (err) {
      if (err instanceof HttpError) throw err;
      throw broken();
    }
    if (data.length !== size || crc32(data) !== crc) throw broken();
    total += size;
    files.set(name, data);
  }
  return files;
}
