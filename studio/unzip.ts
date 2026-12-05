// Reads a zip archive in the browser (no dependency): stored and deflated entries (DecompressionStream), no
// encryption, no ZIP64. Used for zips uploaded to the AI builder (builder.ts unpackArchive). No DOM: runs under node.

export interface ZipEntry {
  /** As stored in the archive ("/"-separated; not checked: the caller confines it). */
  path: string;
  data: Uint8Array;
}

export interface UnzipLimits {
  /** Files in the archive. */
  maxFiles: number;
  /** Bytes of all files once unpacked (a zip bomb stops here). */
  maxBytes: number;
}

const EOCD = 0x06054b50, CENTRAL = 0x02014b50, LOCAL = 0x04034b50;
const S_IFMT = 0o170000, S_IFLNK = 0o120000;

/** The archive's regular files (directories and symlinks left out). Throws, saying why, for one it can't read. */
export async function unzip(bytes: Uint8Array, { maxFiles, maxBytes }: UnzipLimits): Promise<ZipEntry[]> {
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const u16 = (at: number) => v.getUint16(at, true), u32 = (at: number) => v.getUint32(at, true);
  // The end of central directory record: the last 22 bytes, or before a comment of up to 65535 bytes.
  let end = -1;
  for (let i = bytes.length - 22; i >= Math.max(0, bytes.length - 22 - 0xffff); i--) {
    if (u32(i) === EOCD) {
      end = i;
      break;
    }
  }
  if (end < 0) throw new Error("isn't a zip archive");
  const count = u16(end + 10), size = u32(end + 12), offset = u32(end + 16);
  if (count === 0xffff || size === 0xffffffff || offset === 0xffffffff) throw new Error("is a ZIP64 archive, which isn't supported");
  if (offset + size > end) throw new Error("is a damaged zip archive");

  const names = new TextDecoder("utf-8"); // UTF-8 names (flag 11), and in practice most others
  const out: ZipEntry[] = [];
  let total = 0;
  for (let i = 0, at = offset; i < count; i++) {
    if (at + 46 > end || u32(at) !== CENTRAL) throw new Error("is a damaged zip archive");
    const flags = u16(at + 8), method = u16(at + 10), packed = u32(at + 20), unpacked = u32(at + 24);
    const nameLen = u16(at + 28), extraLen = u16(at + 30), commentLen = u16(at + 32);
    const mode = u32(at + 38) >>> 16, local = u32(at + 42);
    const path = names.decode(bytes.subarray(at + 46, at + 46 + nameLen));
    at += 46 + nameLen + extraLen + commentLen;
    if (path.endsWith("/") || (mode & S_IFMT) === S_IFLNK) continue; // a directory, a symlink
    if (flags & 1) throw new Error("is encrypted (password protected), which isn't supported");
    if (method !== 0 && method !== 8) throw new Error(`has ${path} compressed in a way that isn't supported (method ${method})`);
    if (out.length >= maxFiles) throw new Error(`has more than ${maxFiles.toLocaleString("en")} files`);
    total += unpacked;
    if (total > maxBytes) throw new Error(`unpacks to more than ${Math.round(maxBytes / 1e6)} MB`);
    if (local + 30 > bytes.length || u32(local) !== LOCAL) throw new Error("is a damaged zip archive");
    const start = local + 30 + u16(local + 26) + u16(local + 28);
    if (start + packed > bytes.length) throw new Error("is a damaged zip archive");
    const raw = bytes.subarray(start, start + packed);
    if (method === 0 && packed !== unpacked) throw new Error("is a damaged zip archive");
    out.push({ path, data: method === 0 ? raw.slice() : await inflate(raw, unpacked) });
  }
  return out;
}

/** Raw deflate data, which must unpack to exactly `size` bytes (the size the archive gives: never more). */
async function inflate(data: Uint8Array, size: number): Promise<Uint8Array> {
  const out = new Uint8Array(size);
  let n = 0;
  const reader = new Blob([data as Uint8Array<ArrayBuffer>]).stream().pipeThrough(new DecompressionStream("deflate-raw")).getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (n + value.length > size) throw new Error("is a damaged zip archive");
      out.set(value, n);
      n += value.length;
    }
  } catch (e) {
    await reader.cancel().catch(() => {});
    throw (e as Error).message === "is a damaged zip archive" ? e : new Error("is a damaged zip archive");
  }
  if (n !== size) throw new Error("is a damaged zip archive");
  return out;
}
