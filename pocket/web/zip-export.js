"use strict";

const fs = require("node:fs");
const path = require("node:path");
const zlib = require("node:zlib");
const { promisify } = require("node:util");

const deflateRaw = promisify(zlib.deflateRaw);
const SMALL_FILE_BYTES = 16 * 1024 * 1024;
const MAX32 = 0xffffffff;
const MAX16 = 0xffff;
const FLAG_UTF8 = 0x0800;
const FLAG_DESCRIPTOR = 0x0008;

function dosDateTime(date) {
  const year = Math.min(2107, Math.max(1980, date.getFullYear()));
  return {
    time: (date.getHours() << 11) | (date.getMinutes() << 5) | (date.getSeconds() >> 1),
    date: ((year - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate(),
  };
}

function localHeader(name, flags, method, stamp, crc, compSize, size) {
  const h = Buffer.alloc(30);
  h.writeUInt32LE(0x04034b50, 0);
  h.writeUInt16LE(20, 4);
  h.writeUInt16LE(flags, 6);
  h.writeUInt16LE(method, 8);
  h.writeUInt16LE(stamp.time, 10);
  h.writeUInt16LE(stamp.date, 12);
  h.writeUInt32LE(crc, 14);
  h.writeUInt32LE(compSize, 18);
  h.writeUInt32LE(size, 22);
  h.writeUInt16LE(name.length, 26);
  return Buffer.concat([h, name]);
}

function centralHeader(e) {
  // Files are far below 4 GB each, so only the position in a large archive can need the 64-bit field.
  const big = e.offset >= MAX32;
  const extra = Buffer.alloc(big ? 12 : 0);
  if (big) {
    extra.writeUInt16LE(1, 0);
    extra.writeUInt16LE(8, 2);
    extra.writeBigUInt64LE(BigInt(e.offset), 4);
  }
  const h = Buffer.alloc(46);
  h.writeUInt32LE(0x02014b50, 0);
  h.writeUInt16LE((3 << 8) | 45, 4);
  h.writeUInt16LE(big ? 45 : 20, 6);
  h.writeUInt16LE(e.flags, 8);
  h.writeUInt16LE(e.method, 10);
  h.writeUInt16LE(e.stamp.time, 12);
  h.writeUInt16LE(e.stamp.date, 14);
  h.writeUInt32LE(e.crc, 16);
  h.writeUInt32LE(e.compSize, 20);
  h.writeUInt32LE(e.size, 24);
  h.writeUInt16LE(e.name.length, 28);
  h.writeUInt16LE(extra.length, 30);
  h.writeUInt32LE((0o100644 << 16) >>> 0, 38);
  h.writeUInt32LE(big ? MAX32 : e.offset, 42);
  return Buffer.concat([h, e.name, extra]);
}

function endRecords(count, size, offset) {
  const parts = [];
  if (count >= MAX16 || size >= MAX32 || offset >= MAX32) {
    const z = Buffer.alloc(56);
    z.writeUInt32LE(0x06064b50, 0);
    z.writeBigUInt64LE(44n, 4);
    z.writeUInt16LE(45, 12);
    z.writeUInt16LE(45, 14);
    z.writeBigUInt64LE(BigInt(count), 24);
    z.writeBigUInt64LE(BigInt(count), 32);
    z.writeBigUInt64LE(BigInt(size), 40);
    z.writeBigUInt64LE(BigInt(offset), 48);
    const loc = Buffer.alloc(20);
    loc.writeUInt32LE(0x07064b50, 0);
    loc.writeBigUInt64LE(BigInt(offset + size), 8);
    loc.writeUInt32LE(1, 16);
    parts.push(z, loc);
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(Math.min(count, MAX16), 8);
  end.writeUInt16LE(Math.min(count, MAX16), 10);
  end.writeUInt32LE(Math.min(size, MAX32), 12);
  end.writeUInt32LE(Math.min(offset, MAX32), 16);
  parts.push(end);
  return Buffer.concat(parts);
}

async function* walkFiles(dir, prefix) {
  const entries = await fs.promises.readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) yield* walkFiles(full, `${prefix}${entry.name}/`);
    else if (entry.isFile() && entry.name !== "session.lock") yield { full, name: prefix + entry.name };
  }
}

async function* deflateLargeFile(full, totals) {
  const input = fs.createReadStream(full);
  const deflate = zlib.createDeflateRaw({ level: 1 });
  input.on("data", (chunk) => {
    totals.crc = zlib.crc32(chunk, totals.crc);
    totals.size += chunk.length;
  });
  input.on("error", (err) => deflate.destroy(err));
  input.pipe(deflate);
  try {
    for await (const chunk of deflate) {
      totals.compSize += chunk.length;
      yield chunk;
    }
  } finally {
    input.destroy();
    deflate.destroy();
  }
}

// Streams `sourceDir` as a .zip whose files sit under `rootName/` (or at the archive root when `rootName` is empty). Nothing is buffered beyond one small file.
async function* zipDirectory(sourceDir, rootName = "", dimensions = []) {
  const entries = [];
  let offset = 0;
  const prefix = rootName ? `${rootName}/` : "";
  async function* files() {
    yield* walkFiles(sourceDir, prefix);
    for (const { dir, folder } of dimensions) {
      yield* walkFiles(path.join(dir, folder), prefix + folder + "/");
    }
  }
  for await (const file of files()) {
    const stat = await fs.promises.stat(file.full);
    const entry = { name: Buffer.from(file.name, "utf8"), stamp: dosDateTime(stat.mtime), offset, flags: FLAG_UTF8, method: 0 };
    if (stat.size <= SMALL_FILE_BYTES) {
      const data = await fs.promises.readFile(file.full);
      // Region files are compressed already, so squeezing them again only costs time.
      const packed = file.name.endsWith(".mca") ? data : await deflateRaw(data, { level: 6 });
      entry.method = packed === data ? 0 : 8;
      entry.crc = zlib.crc32(data);
      entry.size = data.length;
      entry.compSize = packed.length;
      const head = localHeader(entry.name, entry.flags, entry.method, entry.stamp, entry.crc, entry.compSize, entry.size);
      yield head;
      if (packed.length) yield packed;
      offset += head.length + packed.length;
    } else {
      entry.flags |= FLAG_DESCRIPTOR;
      entry.method = 8;
      const head = localHeader(entry.name, entry.flags, 8, entry.stamp, 0, 0, 0);
      yield head;
      const totals = { crc: 0, size: 0, compSize: 0 };
      yield* deflateLargeFile(file.full, totals);
      if (totals.size >= MAX32 || totals.compSize >= MAX32) throw new Error(`${file.name} is too large to download.`);
      const tail = Buffer.alloc(16);
      tail.writeUInt32LE(0x08074b50, 0);
      tail.writeUInt32LE(totals.crc, 4);
      tail.writeUInt32LE(totals.compSize, 8);
      tail.writeUInt32LE(totals.size, 12);
      yield tail;
      Object.assign(entry, totals);
      offset += head.length + totals.compSize + tail.length;
    }
    entries.push(entry);
  }
  const start = offset;
  for (const entry of entries) {
    const head = centralHeader(entry);
    yield head;
    offset += head.length;
  }
  yield endRecords(entries.length, offset - start, start);
}

module.exports = { zipDirectory };
