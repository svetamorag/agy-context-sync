import * as zlib from "node:zlib";
import { compareStrings, toPosixPath } from "./paths.js";

export interface ZipEntryInput {
  /** POSIX path inside the ZIP archive (no leading slash) */
  path: string;
  /** Raw bytes or UTF-8 string */
  content: Buffer | string;
  /** Preserve UNIX executable bit (0o755 vs 0o644) */
  executable?: boolean;
}

export interface ExtractedZipEntry {
  path: string;
  content: Buffer;
  executable: boolean;
}

// Precomputed standard IEEE 802.3 CRC-32 lookup table
const CRC32_TABLE = new Uint32Array(256);
for (let i = 0; i < 256; i++) {
  let c = i;
  for (let k = 0; k < 8; k++) {
    c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  }
  CRC32_TABLE[i] = c >>> 0;
}

export function crc32(buf: Buffer): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC32_TABLE[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

// Fixed deterministic DOS timestamp: 2026-01-01 00:00:00
const FIXED_DOS_TIME = 0;
const FIXED_DOS_DATE = ((2026 - 1980) << 9) | (1 << 5) | 1;
const UTF8_FLAG = 0x0800;

function normalizeEntryPath(rawPath: string): string {
  const posix = toPosixPath(rawPath).replace(/^\/+/, "");
  if (!posix || posix.includes("..")) {
    throw new Error(`Invalid ZIP entry path: "${rawPath}"`);
  }
  return posix;
}

/**
 * Create a deterministic, standard PKZIP 2.0 archive buffer with zero external dependencies.
 * Uses raw DEFLATE when smaller than STORE, UTF-8 filename flags, and UNIX file permissions.
 */
export function createZipBuffer(entries: ZipEntryInput[]): Buffer {
  const sorted = [...entries]
    .map((e) => ({
      path: normalizeEntryPath(e.path),
      content: typeof e.content === "string" ? Buffer.from(e.content, "utf8") : e.content,
      executable: Boolean(e.executable),
    }))
    .sort((a, b) => compareStrings(a.path, b.path));

  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const entry of sorted) {
    const nameBuf = Buffer.from(entry.path, "utf8");
    const uncompressed = entry.content;
    const checksum = crc32(uncompressed);

    const deflated = zlib.deflateRawSync(uncompressed);
    const useDeflate = deflated.length < uncompressed.length;
    const data = useDeflate ? deflated : uncompressed;
    const method = useDeflate ? 8 : 0;

    // Local file header (30 bytes + filename)
    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0); // Local file header signature
    localHeader.writeUInt16LE(20, 4); // Version needed to extract (2.0)
    localHeader.writeUInt16LE(UTF8_FLAG, 6); // General purpose bit flag (UTF-8)
    localHeader.writeUInt16LE(method, 8); // Compression method
    localHeader.writeUInt16LE(FIXED_DOS_TIME, 10); // Mod time
    localHeader.writeUInt16LE(FIXED_DOS_DATE, 12); // Mod date
    localHeader.writeUInt32LE(checksum, 14); // CRC-32
    localHeader.writeUInt32LE(data.length, 18); // Compressed size
    localHeader.writeUInt32LE(uncompressed.length, 22); // Uncompressed size
    localHeader.writeUInt16LE(nameBuf.length, 26); // Filename length
    localHeader.writeUInt16LE(0, 28); // Extra field length

    localParts.push(localHeader, nameBuf, data);

    // Central directory file header (46 bytes + filename)
    const unixMode = entry.executable ? 0o100755 : 0o100644;
    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0); // Central directory header signature
    centralHeader.writeUInt16LE((3 << 8) | 20, 4); // Version made by: UNIX (3), ZIP 2.0
    centralHeader.writeUInt16LE(20, 6); // Version needed to extract (2.0)
    centralHeader.writeUInt16LE(UTF8_FLAG, 8); // General purpose bit flag (UTF-8)
    centralHeader.writeUInt16LE(method, 10); // Compression method
    centralHeader.writeUInt16LE(FIXED_DOS_TIME, 12); // Mod time
    centralHeader.writeUInt16LE(FIXED_DOS_DATE, 14); // Mod date
    centralHeader.writeUInt32LE(checksum, 16); // CRC-32
    centralHeader.writeUInt32LE(data.length, 20); // Compressed size
    centralHeader.writeUInt32LE(uncompressed.length, 24); // Uncompressed size
    centralHeader.writeUInt16LE(nameBuf.length, 28); // Filename length
    centralHeader.writeUInt16LE(0, 30); // Extra field length
    centralHeader.writeUInt16LE(0, 32); // File comment length
    centralHeader.writeUInt16LE(0, 34); // Disk number start
    centralHeader.writeUInt16LE(0, 36); // Internal file attributes
    centralHeader.writeUInt32LE((unixMode << 16) >>> 0, 38); // External file attributes
    centralHeader.writeUInt32LE(offset, 42); // Relative offset of local header

    centralParts.push(centralHeader, nameBuf);

    offset += localHeader.length + nameBuf.length + data.length;
  }

  const centralDirBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); // End of central directory signature
  eocd.writeUInt16LE(0, 4); // Number of this disk
  eocd.writeUInt16LE(0, 6); // Disk where central directory starts
  eocd.writeUInt16LE(sorted.length, 8); // Entries on this disk
  eocd.writeUInt16LE(sorted.length, 10); // Total entries
  eocd.writeUInt32LE(centralDirBuf.length, 12); // Size of central directory
  eocd.writeUInt32LE(offset, 16); // Offset of central directory
  eocd.writeUInt16LE(0, 20); // Comment length

  return Buffer.concat([...localParts, centralDirBuf, eocd]);
}

/**
 * Read and verify all entries from a ZIP buffer (used for validation and tests).
 */
export function readZipBuffer(zipBuf: Buffer): ExtractedZipEntry[] {
  // Locate EOCD record from end of buffer
  let eocdOffset = -1;
  for (let i = zipBuf.length - 22; i >= Math.max(0, zipBuf.length - 65557); i--) {
    if (zipBuf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset === -1) {
    throw new Error("Invalid ZIP archive: missing End of Central Directory record");
  }

  const entryCount = zipBuf.readUInt16LE(eocdOffset + 10);
  const cdOffset = zipBuf.readUInt32LE(eocdOffset + 16);

  const entries: ExtractedZipEntry[] = [];
  let cursor = cdOffset;

  for (let i = 0; i < entryCount; i++) {
    if (zipBuf.readUInt32LE(cursor) !== 0x02014b50) {
      throw new Error("Invalid ZIP archive: corrupted Central Directory header");
    }
    const method = zipBuf.readUInt16LE(cursor + 10);
    const expectedCrc = zipBuf.readUInt32LE(cursor + 16);
    const compSize = zipBuf.readUInt32LE(cursor + 20);
    const nameLen = zipBuf.readUInt16LE(cursor + 28);
    const extraLen = zipBuf.readUInt16LE(cursor + 30);
    const commentLen = zipBuf.readUInt16LE(cursor + 32);
    const extAttrs = zipBuf.readUInt32LE(cursor + 38);
    const localOffset = zipBuf.readUInt32LE(cursor + 42);

    const entryPath = zipBuf.subarray(cursor + 46, cursor + 46 + nameLen).toString("utf8");
    cursor += 46 + nameLen + extraLen + commentLen;

    if (zipBuf.readUInt32LE(localOffset) !== 0x04034b50) {
      throw new Error(`Invalid ZIP archive: corrupted Local File Header for "${entryPath}"`);
    }
    const localNameLen = zipBuf.readUInt16LE(localOffset + 26);
    const localExtraLen = zipBuf.readUInt16LE(localOffset + 28);
    const dataStart = localOffset + 30 + localNameLen + localExtraLen;
    const rawData = zipBuf.subarray(dataStart, dataStart + compSize);

    let content: Buffer;
    if (method === 0) {
      content = Buffer.from(rawData);
    } else if (method === 8) {
      content = zlib.inflateRawSync(rawData);
    } else {
      throw new Error(`Unsupported ZIP compression method ${method} for "${entryPath}"`);
    }

    if (crc32(content) !== expectedCrc) {
      throw new Error(`CRC-32 mismatch for ZIP entry "${entryPath}"`);
    }

    const unixMode = (extAttrs >>> 16) & 0o777;
    entries.push({
      path: entryPath,
      content,
      executable: (unixMode & 0o111) !== 0,
    });
  }

  return entries;
}
