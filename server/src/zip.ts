// SPDX-License-Identifier: AGPL-3.0-only
// A small zip reader and writer for skills. The reader never trusts the archive: it refuses paths that
// leave the folder and encrypted entries, skips links, and stops unpacking at a size limit (zip bombs).
import { crc32, deflateRawSync, inflateRawSync } from "node:zlib";

export interface ZipEntry {
  path: string;
  /** symbolic link or another special file: never read, only named */
  link: boolean;
  /** unpacked size as the archive states it (checked again while unpacking) */
  size: number;
  /** Unpack this entry. Throws when it is larger than maxBytes or damaged. */
  read(maxBytes: number): Buffer;
}

const EOCD = 0x06054b50;
const CENTRAL = 0x02014b50;
const LOCAL = 0x04034b50;
const damaged = () => new Error("This zip file is damaged or uses a format we cannot read.");

/** Is this a plain relative path that stays inside its folder? */
export function safeZipPath(path: string): boolean {
  if (!path || path.length > 500 || path.startsWith("/") || /[\\\x00-\x1f\x7f]/.test(path) || /^[a-zA-Z]:/.test(path)) return false;
  return path.split("/").every((p) => p !== "" && p !== "." && p !== "..");
}

/** List the files in a zip. One unsafe path makes the whole archive refused. */
export function readZip(buf: Buffer, maxEntries: number): ZipEntry[] {
  let at = -1;
  // the end record sits in the last 22 bytes plus an optional comment of up to 64 kB
  for (let i = buf.length - 22; i >= 0 && i >= buf.length - 22 - 0xffff; i--) {
    if (buf.readUInt32LE(i) === EOCD) {
      at = i;
      break;
    }
  }
  if (at < 0) throw new Error("This is not a zip file.");
  const count = buf.readUInt16LE(at + 10);
  const start = buf.readUInt32LE(at + 16);
  if (buf.readUInt16LE(at + 4) !== 0 || count === 0xffff || start === 0xffffffff) throw damaged();
  if (count > maxEntries) throw new Error("This zip file holds too many files.");

  const out: ZipEntry[] = [];
  const seen = new Set<string>();
  let p = start;
  for (let i = 0; i < count; i++) {
    if (p + 46 > at || buf.readUInt32LE(p) !== CENTRAL) throw damaged();
    const flags = buf.readUInt16LE(p + 8);
    const method = buf.readUInt16LE(p + 10);
    const crc = buf.readUInt32LE(p + 16);
    const packed = buf.readUInt32LE(p + 20);
    const size = buf.readUInt32LE(p + 24);
    const nameLen = buf.readUInt16LE(p + 28);
    const next = p + 46 + nameLen + buf.readUInt16LE(p + 30) + buf.readUInt16LE(p + 32);
    const mode = buf.readUInt32LE(p + 38) >>> 16;
    const local = buf.readUInt32LE(p + 42);
    if (next > at) throw damaged();
    const raw = buf.toString("utf8", p + 46, p + 46 + nameLen);
    p = next;
    const dir = raw.endsWith("/");
    const path = dir ? raw.slice(0, -1) : raw;
    if (!safeZipPath(path)) throw new Error("This zip file has a file path that is not safe, so it was refused.");
    if (dir) continue;
    if (seen.has(path)) throw new Error("This zip file has the same file twice, so it was refused.");
    seen.add(path);
    if (flags & 1) throw new Error("This zip file is locked with a password. Unlock it first.");
    const type = mode & 0xf000;
    out.push({
      path,
      link: type !== 0 && type !== 0x8000,
      size,
      read(maxBytes) {
        if (size > maxBytes) throw new Error(`${path} is too large.`);
        if (local + 30 > buf.length || buf.readUInt32LE(local) !== LOCAL) throw damaged();
        const from = local + 30 + buf.readUInt16LE(local + 26) + buf.readUInt16LE(local + 28);
        if (from + packed > buf.length) throw damaged();
        const body = buf.subarray(from, from + packed);
        let data: Buffer;
        if (method === 0) data = Buffer.from(body);
        else if (method === 8) {
          try {
            // the stated size can lie, so unpacking itself stops one byte after it
            data = inflateRawSync(body, { maxOutputLength: size + 1 });
          } catch {
            throw damaged();
          }
        } else throw damaged();
        if (data.length !== size || crc32(data) >>> 0 !== crc) throw damaged();
        return data;
      },
    });
  }
  return out;
}

export function writeZip(files: { path: string; content: string | Buffer }[]): Buffer {
  const parts: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const f of files) {
    const name = Buffer.from(f.path, "utf8");
    const data = Buffer.isBuffer(f.content) ? f.content : Buffer.from(f.content, "utf8");
    const packed = deflateRawSync(data);
    const crc = crc32(data) >>> 0;
    const head = Buffer.alloc(30);
    head.writeUInt32LE(LOCAL, 0);
    head.writeUInt16LE(20, 4);
    head.writeUInt16LE(0x0800, 6); // names are UTF-8
    head.writeUInt16LE(8, 8);
    head.writeUInt16LE(0x21, 12); // 1 January 1980
    head.writeUInt32LE(crc, 14);
    head.writeUInt32LE(packed.length, 18);
    head.writeUInt32LE(data.length, 22);
    head.writeUInt16LE(name.length, 26);
    const c = Buffer.alloc(46);
    c.writeUInt32LE(CENTRAL, 0);
    c.writeUInt16LE(0x0314, 4); // made on unix, so the file mode below counts
    head.copy(c, 6, 4, 28);
    c.writeUInt32LE((0o100644 << 16) >>> 0, 38);
    c.writeUInt32LE(offset, 42);
    parts.push(head, name, packed);
    central.push(c, name);
    offset += head.length + name.length + packed.length;
  }
  const dir = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(EOCD, 0);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(dir.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, dir, end]);
}
