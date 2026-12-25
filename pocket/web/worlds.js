"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { Transform } = require("node:stream");
const { pipeline } = require("node:stream/promises");
const zlib = require("node:zlib");

const DEFAULT_MAX_UPLOAD_BYTES = 2 * 1024 * 1024 * 1024; // 2 GiB
const DEFAULT_MAX_EXTRACTED_BYTES = 4 * 1024 * 1024 * 1024; // 4 GiB
const DEFAULT_MAX_ENTRIES = 50000;
const MAX_CD_BYTES = 64 * 1024 * 1024; // 64 MiB
const MAX_LEVEL_DAT_COMPRESSED_BYTES = 2 * 1024 * 1024; // 2 MiB
const MAX_LEVEL_DAT_UNCOMPRESSED_BYTES = 8 * 1024 * 1024; // 8 MiB
const MAX_NBT_DEPTH = 64;
const MC_VERSION_NAME_RE = /^[A-Za-z0-9._+\- ]{1,40}$/;

const WORLD_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const WORLD_LEVEL_TYPES = Object.freeze(["DEFAULT", "FLAT", "LARGEBIOMES", "AMPLIFIED"]);
const MAX_SEED_LENGTH = 128;
const RESERVED_DIR_NAMES = new Set([
  "logs",
  "mods",
  "plugins",
  "config",
  "libraries",
  "versions",
  "cache",
  "crash-reports",
  "debug",
  "datapacks",
  "downloads",
  "local",
  "bundler",
]);

class WorldImportError extends Error {
  constructor(statusCode, message) {
    super(message);
    this.name = "WorldImportError";
    this.statusCode = statusCode;
  }
}

function validateWorldName(rawName) {
  const name = String(rawName ?? "").trim();
  if (!name) {
    throw new WorldImportError(400, "World name is required.");
  }
  if (!WORLD_NAME_RE.test(name)) {
    throw new WorldImportError(
      400,
      "World name must start with a letter or number and contain only letters, numbers, hyphens, or underscores (max 64 chars)."
    );
  }
  if (RESERVED_DIR_NAMES.has(name.toLowerCase())) {
    throw new WorldImportError(400, `World name "${name}" is reserved by the Minecraft server. Choose another name.`);
  }
  return name;
}

function validateLevelType(rawType) {
  const normalized = String(rawType ?? "").trim().toUpperCase();
  if (!normalized) return "DEFAULT";
  if (!WORLD_LEVEL_TYPES.includes(normalized)) {
    throw new WorldImportError(
      400,
      `Unsupported world type "${rawType}". Choose Default, Superflat, Large Biomes, or Amplified.`
    );
  }
  return normalized;
}

function validateWorldSeed(rawSeed) {
  const seed = String(rawSeed ?? "").trim();
  if (seed.length > MAX_SEED_LENGTH) {
    throw new WorldImportError(400, `World seed must be at most ${MAX_SEED_LENGTH} characters.`);
  }
  if (/[\x00-\x1f\x7f]/.test(seed)) {
    throw new WorldImportError(400, "World seed cannot contain line breaks or control characters.");
  }
  return seed;
}

const NBT_FIXED_SIZES = { 1: 1, 2: 2, 3: 4, 4: 8, 5: 4, 6: 8 };

function parseLevelDatMetadata(rawBuf) {
  if (!Buffer.isBuffer(rawBuf) || rawBuf.length < 4) return null;

  let buf = rawBuf;
  if (rawBuf[0] === 0x1f && rawBuf[1] === 0x8b) {
    try {
      buf = zlib.gunzipSync(rawBuf, { maxOutputLength: MAX_LEVEL_DAT_UNCOMPRESSED_BYTES });
    } catch (_err) {
      return null;
    }
  }

  if (buf.length < 4 || buf[0] !== 10) return null; // Root must be TAG_Compound (10)

  let offset = 1;
  const readUInt8 = () => {
    if (offset + 1 > buf.length) throw new RangeError("EOF");
    return buf[offset++];
  };
  const readUInt16 = () => {
    if (offset + 2 > buf.length) throw new RangeError("EOF");
    const v = buf.readUInt16BE(offset);
    offset += 2;
    return v;
  };
  const readInt32 = () => {
    if (offset + 4 > buf.length) throw new RangeError("EOF");
    const v = buf.readInt32BE(offset);
    offset += 4;
    return v;
  };
  const readString = () => {
    const len = readUInt16();
    if (offset + len > buf.length) throw new RangeError("EOF");
    const str = buf.toString("utf8", offset, offset + len);
    offset += len;
    return str;
  };
  const skipBytes = (n) => {
    if (n < 0 || offset + n > buf.length) throw new RangeError("EOF");
    offset += n;
  };

  function skipPayload(tagType, depth) {
    if (depth > MAX_NBT_DEPTH) throw new RangeError("Max NBT depth");
    if (NBT_FIXED_SIZES[tagType]) {
      skipBytes(NBT_FIXED_SIZES[tagType]);
      return;
    }
    if (tagType === 7) {
      skipBytes(readInt32());
      return;
    }
    if (tagType === 8) {
      skipBytes(readUInt16());
      return;
    }
    if (tagType === 9) {
      const elemType = readUInt8();
      const count = readInt32();
      if (count < 0) throw new RangeError("Negative list length");
      if (count === 0 || elemType === 0) return;
      if (NBT_FIXED_SIZES[elemType]) {
        skipBytes(count * NBT_FIXED_SIZES[elemType]);
        return;
      }
      for (let i = 0; i < count; i += 1) {
        skipPayload(elemType, depth + 1);
      }
      return;
    }
    if (tagType === 10) {
      while (true) {
        const subType = readUInt8();
        if (subType === 0) break;
        skipBytes(readUInt16());
        skipPayload(subType, depth + 1);
      }
      return;
    }
    if (tagType === 11) {
      skipBytes(readInt32() * 4);
      return;
    }
    if (tagType === 12) {
      skipBytes(readInt32() * 8);
      return;
    }
    throw new RangeError(`Unknown NBT tag ${tagType}`);
  }

  try {
    // Skip root compound name
    skipBytes(readUInt16());

    let mcVersion = null;
    let dataVersion = null;
    let isSnapshot = false;
    let datapacks = null;

    while (offset < buf.length) {
      const tagType = readUInt8();
      if (tagType === 0) break;
      const name = readString();
      if (tagType === 10 && name === "Data") {
        while (offset < buf.length) {
          const dataTag = readUInt8();
          if (dataTag === 0) break;
          const dataName = readString();
          if (dataTag === 10 && dataName === "Version") {
            while (offset < buf.length) {
              const verTag = readUInt8();
              if (verTag === 0) break;
              const verName = readString();
              if (verTag === 8 && verName === "Name") {
                const candidate = readString().trim();
                if (MC_VERSION_NAME_RE.test(candidate)) mcVersion = candidate;
              } else if (verTag === 3 && verName === "Id") {
                const id = readInt32();
                if (id > 0) dataVersion = id;
              } else if (verTag === 1 && verName === "Snapshot") {
                isSnapshot = readUInt8() !== 0;
              } else {
                skipPayload(verTag, 3);
              }
            }
          } else if (dataTag === 10 && dataName === "DataPacks") {
            const enabled = [];
            const disabled = [];
            while (offset < buf.length) {
              const dpTag = readUInt8();
              if (dpTag === 0) break;
              const dpName = readString();
              if (dpTag === 9 && (dpName === "Enabled" || dpName === "Disabled")) {
                const elemType = readUInt8();
                const count = readInt32();
                if (count < 0) throw new RangeError("Negative list length");
                if (elemType === 8) {
                  const target = dpName === "Enabled" ? enabled : disabled;
                  for (let i = 0; i < count; i += 1) {
                    const entryName = readString();
                    if (target.length < 512) target.push(entryName);
                  }
                } else if (count > 0 && elemType !== 0) {
                  if (NBT_FIXED_SIZES[elemType]) {
                    skipBytes(count * NBT_FIXED_SIZES[elemType]);
                  } else {
                    for (let i = 0; i < count; i += 1) {
                      skipPayload(elemType, 4);
                    }
                  }
                }
              } else {
                skipPayload(dpTag, 3);
              }
            }
            datapacks = { enabled, disabled };
          } else if (dataTag === 3 && dataName === "DataVersion" && dataVersion === null) {
            const id = readInt32();
            if (id > 0) dataVersion = id;
          } else {
            skipPayload(dataTag, 2);
          }
        }
        break;
      }
      skipPayload(tagType, 1);
    }

    if (!mcVersion && dataVersion === null && !datapacks) return null;
    return datapacks ? { mcVersion, dataVersion, isSnapshot, datapacks } : { mcVersion, dataVersion, isSnapshot };
  } catch (_err) {
    return null;
  }
}

async function readWorldMetadata(levelDatPath) {
  try {
    const stat = await fs.promises.stat(levelDatPath);
    if (!stat.isFile() || stat.size === 0 || stat.size > MAX_LEVEL_DAT_COMPRESSED_BYTES) {
      return null;
    }
    const raw = await fs.promises.readFile(levelDatPath);
    return parseLevelDatMetadata(raw);
  } catch (_err) {
    return null;
  }
}

function parseReleaseVersion(raw) {
  const s = String(raw ?? "").trim();
  if (!s || /^latest$/i.test(s) || /^snapshot$/i.test(s)) return null;
  if (/(?:^|\b)\d{2}w\d{2}[a-z]\b/i.test(s)) return null;
  if (/-(?:pre|rc|alpha|beta|snapshot)/i.test(s)) return null;
  const m = s.match(/(?:^|[^0-9.])(\d{1,3})\.(\d{1,3})(?:\.(\d{1,3}))?(?:$|[^0-9.])/);
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), m[3] ? Number(m[3]) : 0];
}

function compareMcVersions(worldVersion, serverVersion) {
  const w = String(worldVersion ?? "").trim();
  const s = String(serverVersion ?? "").trim();
  if (!w || !s) return "unknown";
  if (w.toLowerCase() === s.toLowerCase()) return "match";
  const a = parseReleaseVersion(w);
  const b = parseReleaseVersion(s);
  if (!a || !b) return "unknown";
  for (let i = 0; i < 3; i += 1) {
    if (a[i] > b[i]) return "newer";
    if (a[i] < b[i]) return "older";
  }
  return "match";
}

function normalizeZipPath(rawName) {
  if (typeof rawName !== "string" || rawName.includes("\0")) {
    throw new WorldImportError(400, "ZIP archive contains an invalid filename.");
  }
  let p = rawName.replace(/\\/g, "/");
  // Strip leading "./" segments if present
  while (p.startsWith("./")) {
    p = p.slice(2);
  }
  if (p.startsWith("/") || /^[A-Za-z]:/.test(p)) {
    throw new WorldImportError(400, `ZIP archive contains an unsafe absolute path: ${rawName}`);
  }
  const parts = p.split("/").filter((part) => part.length > 0);
  for (const part of parts) {
    if (part === "." || part === "..") {
      throw new WorldImportError(400, `ZIP archive contains an unsafe relative path: ${rawName}`);
    }
  }
  return {
    normalized: parts.join("/"),
    isDirectory: p.endsWith("/"),
    parts,
  };
}

function isIgnoredArchiveEntry(parts) {
  if (parts.length === 0) return true;
  if (parts[0] === "__MACOSX") return true;
  const base = parts[parts.length - 1];
  if (base === ".DS_Store" || base === "Thumbs.db" || base === "desktop.ini") return true;
  return false;
}

function readBigUInt64AsSafeNumber(buf, offset, label) {
  const val = buf.readBigUInt64LE(offset);
  if (val > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new WorldImportError(400, `ZIP ${label} exceeds supported size.`);
  }
  return Number(val);
}

async function parseZipCentralDirectory(fh, fileSize, maxEntries = DEFAULT_MAX_ENTRIES) {
  if (fileSize < 22) {
    throw new WorldImportError(400, "Uploaded file is not a valid ZIP archive.");
  }

  const tailSize = Math.min(fileSize, 65557);
  const tailOffset = fileSize - tailSize;
  const tail = Buffer.alloc(tailSize);
  await fh.read(tail, 0, tailSize, tailOffset);

  let eocdPos = -1;
  for (let i = tailSize - 22; i >= 0; i -= 1) {
    if (tail.readUInt32LE(i) === 0x06054b50) {
      const commentLen = tail.readUInt16LE(i + 20);
      if (i + 22 + commentLen === tailSize) {
        eocdPos = i;
        break;
      }
    }
  }

  if (eocdPos === -1) {
    throw new WorldImportError(400, "Uploaded file is not a valid ZIP archive (missing central directory).");
  }

  let entryCount = tail.readUInt16LE(eocdPos + 10);
  let cdSize = tail.readUInt32LE(eocdPos + 12);
  let cdOffset = tail.readUInt32LE(eocdPos + 16);

  // ZIP64 End of Central Directory support
  if (entryCount === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    const locatorPos = eocdPos - 20;
    if (locatorPos < 0 || tail.readUInt32LE(locatorPos) !== 0x07064b50) {
      throw new WorldImportError(400, "ZIP64 archive is missing its EOCD locator.");
    }
    const zip64EocdOffset = readBigUInt64AsSafeNumber(tail, locatorPos + 8, "ZIP64 EOCD offset");
    if (zip64EocdOffset < 0 || zip64EocdOffset + 56 > fileSize) {
      throw new WorldImportError(400, "ZIP64 EOCD offset is out of bounds.");
    }
    const z64 = Buffer.alloc(56);
    await fh.read(z64, 0, 56, zip64EocdOffset);
    if (z64.readUInt32LE(0) !== 0x06064b50) {
      throw new WorldImportError(400, "Invalid ZIP64 EOCD signature.");
    }
    entryCount = readBigUInt64AsSafeNumber(z64, 32, "entry count");
    cdSize = readBigUInt64AsSafeNumber(z64, 40, "central directory size");
    cdOffset = readBigUInt64AsSafeNumber(z64, 48, "central directory offset");
  }

  if (entryCount > maxEntries) {
    throw new WorldImportError(400, `ZIP archive has too many entries (${entryCount}; max ${maxEntries}).`);
  }
  if (cdSize > MAX_CD_BYTES || cdOffset + cdSize > fileSize) {
    throw new WorldImportError(400, "ZIP central directory is corrupt or out of bounds.");
  }

  const cdBuf = Buffer.alloc(cdSize);
  await fh.read(cdBuf, 0, cdSize, cdOffset);

  const entries = [];
  let cursor = 0;

  for (let i = 0; i < entryCount; i += 1) {
    if (cursor + 46 > cdBuf.length || cdBuf.readUInt32LE(cursor) !== 0x02014b50) {
      throw new WorldImportError(400, "ZIP central directory entry is malformed.");
    }

    const versionMadeBy = cdBuf.readUInt16LE(cursor + 4);
    const flags = cdBuf.readUInt16LE(cursor + 8);
    const method = cdBuf.readUInt16LE(cursor + 10);
    const crc = cdBuf.readUInt32LE(cursor + 16);
    let compressedSize = cdBuf.readUInt32LE(cursor + 20);
    let uncompressedSize = cdBuf.readUInt32LE(cursor + 24);
    const nameLen = cdBuf.readUInt16LE(cursor + 28);
    const extraLen = cdBuf.readUInt16LE(cursor + 30);
    const commentLen = cdBuf.readUInt16LE(cursor + 32);
    const extAttr = cdBuf.readUInt32LE(cursor + 38);
    let localHeaderOffset = cdBuf.readUInt32LE(cursor + 42);

    const recordEnd = cursor + 46 + nameLen + extraLen + commentLen;
    if (recordEnd > cdBuf.length) {
      throw new WorldImportError(400, "ZIP central directory entry extends past end of directory.");
    }

    const rawName = cdBuf.subarray(cursor + 46, cursor + 46 + nameLen).toString("utf8");
    const extraBuf = cdBuf.subarray(cursor + 46 + nameLen, cursor + 46 + nameLen + extraLen);

    if (
      uncompressedSize === 0xffffffff ||
      compressedSize === 0xffffffff ||
      localHeaderOffset === 0xffffffff
    ) {
      let ex = 0;
      while (ex + 4 <= extraBuf.length) {
        const headerId = extraBuf.readUInt16LE(ex);
        const fieldSize = extraBuf.readUInt16LE(ex + 2);
        const fieldEnd = ex + 4 + fieldSize;
        if (fieldEnd > extraBuf.length) break;
        if (headerId === 0x0001) {
          let p = ex + 4;
          if (uncompressedSize === 0xffffffff && p + 8 <= fieldEnd) {
            uncompressedSize = readBigUInt64AsSafeNumber(extraBuf, p, "uncompressed size");
            p += 8;
          }
          if (compressedSize === 0xffffffff && p + 8 <= fieldEnd) {
            compressedSize = readBigUInt64AsSafeNumber(extraBuf, p, "compressed size");
            p += 8;
          }
          if (localHeaderOffset === 0xffffffff && p + 8 <= fieldEnd) {
            localHeaderOffset = readBigUInt64AsSafeNumber(extraBuf, p, "local header offset");
          }
          break;
        }
        ex = fieldEnd;
      }
    }

    cursor = recordEnd;

    const { normalized, isDirectory, parts } = normalizeZipPath(rawName);
    if (isIgnoredArchiveEntry(parts)) {
      continue;
    }

    // Reject Unix symlinks
    const creatorOs = versionMadeBy >> 8;
    const unixMode = (extAttr >>> 16) & 0o170000;
    if (creatorOs === 3 && unixMode === 0o120000) {
      throw new WorldImportError(400, "ZIP archive contains symlinks, which are not allowed.");
    }

    if ((flags & 0x01) !== 0) {
      throw new WorldImportError(400, "Encrypted ZIP archives are not supported.");
    }

    if (!isDirectory && method !== 0 && method !== 8) {
      throw new WorldImportError(
        400,
        `Unsupported ZIP compression method (${method}) for "${normalized}". Re-zip with standard Deflate compression.`
      );
    }

    entries.push({
      path: normalized,
      parts,
      isDirectory,
      method,
      crc,
      compressedSize,
      uncompressedSize,
      localHeaderOffset,
    });
  }

  return entries;
}

function selectWorldEntries(entries) {
  const levelDatCandidates = entries.filter(
    (entry) => !entry.isDirectory && entry.parts[entry.parts.length - 1] === "level.dat"
  );

  if (levelDatCandidates.length === 0) {
    throw new WorldImportError(
      400,
      'No "level.dat" found inside the ZIP. Make sure you zipped a Minecraft world folder (e.g. from %appdata%\\.minecraft\\saves).'
    );
  }

  // Pick the shallowest level.dat as the world root
  levelDatCandidates.sort((a, b) => a.parts.length - b.parts.length);
  const rootParts = levelDatCandidates[0].parts.slice(0, -1);
  const rootPrefix = rootParts.length > 0 ? `${rootParts.join("/")}/` : "";

  const scoped = [];
  let hasDbDir = false;
  let hasLevelNameTxt = false;
  let hasRegionDir = false;

  for (const entry of entries) {
    if (rootPrefix && !entry.path.startsWith(rootPrefix)) continue;
    const relPath = rootPrefix ? entry.path.slice(rootPrefix.length) : entry.path;
    if (!relPath) continue;

    const relParts = relPath.split("/");
    if (relParts[0] === "db" && relParts.length > 1) hasDbDir = true;
    if (relPath === "levelname.txt") hasLevelNameTxt = true;
    if (relParts[0] === "region") hasRegionDir = true;

    // Skip stale session.lock files so the server starts cleanly
    if (!entry.isDirectory && relPath === "session.lock") continue;

    scoped.push({
      ...entry,
      relPath,
    });
  }

  if (hasDbDir && !hasRegionDir && hasLevelNameTxt) {
    throw new WorldImportError(
      400,
      "This looks like a Minecraft Bedrock Edition world (found db/ instead of region/). Convert it to Java Edition at https://chunker.app first, then upload the converted ZIP."
    );
  }

  return { rootPrefix, entries: scoped };
}

async function extractEntryToFile(fh, zipPath, fileSize, entry, destPath, budget, signal) {
  const lfh = Buffer.alloc(30);
  if (entry.localHeaderOffset + 30 > fileSize) {
    throw new WorldImportError(400, `ZIP entry "${entry.relPath}" has an out-of-bounds header.`);
  }
  await fh.read(lfh, 0, 30, entry.localHeaderOffset);
  if (lfh.readUInt32LE(0) !== 0x04034b50) {
    throw new WorldImportError(400, `ZIP entry "${entry.relPath}" has an invalid local header.`);
  }

  const localNameLen = lfh.readUInt16LE(26);
  const localExtraLen = lfh.readUInt16LE(28);
  const dataStart = entry.localHeaderOffset + 30 + localNameLen + localExtraLen;
  const dataEndExclusive = dataStart + entry.compressedSize;

  if (dataEndExclusive > fileSize) {
    throw new WorldImportError(400, `ZIP entry "${entry.relPath}" is truncated.`);
  }

  await fs.promises.mkdir(path.dirname(destPath), { recursive: true });

  let bytes = 0;
  let crc = 0;
  function verifyEntry() {
    if (bytes !== entry.uncompressedSize || crc !== entry.crc) {
      throw new WorldImportError(400, `ZIP entry "${entry.relPath}" is damaged (size or CRC mismatch). Re-export the ZIP and try again.`);
    }
  }
  if (entry.compressedSize === 0) {
    if (entry.method !== 0) throw new WorldImportError(400, `ZIP entry "${entry.relPath}" is truncated.`);
    verifyEntry();
    await fs.promises.writeFile(destPath, Buffer.alloc(0));
    return;
  }

  const readStream = fs.createReadStream(zipPath, {
    start: dataStart,
    end: dataEndExclusive - 1,
  });

  const limiter = new Transform({
    transform(chunk, _encoding, callback) {
      budget.bytesWritten += chunk.length;
      if (budget.bytesWritten > budget.maxBytes) {
        callback(
          new WorldImportError(
            413,
            `Extracted world exceeds the maximum allowed size (${Math.round(budget.maxBytes / (1024 * 1024))} MiB).`
          )
        );
        return;
      }
      bytes += chunk.length;
      crc = zlib.crc32(chunk, crc);
      callback(null, chunk);
    },
  });

  const writeStream = fs.createWriteStream(destPath, { flags: "w" });

  if (entry.method === 0) {
    await pipeline(readStream, limiter, writeStream, { signal });
  } else {
    const inflate = zlib.createInflateRaw();
    try {
      await pipeline(readStream, inflate, limiter, writeStream, { signal });
    } catch (err) {
      if (err.code === "Z_DATA_ERROR" || err.code === "Z_BUF_ERROR") {
        throw new WorldImportError(400, `ZIP entry "${entry.relPath}" is damaged or incomplete.`);
      }
      throw err;
    }
  }
  verifyEntry();
}

async function importWorldFromZip({
  zipPath,
  dataDir,
  worldName,
  signal,
  activeLevel = "world",
  maxExtractedBytes = DEFAULT_MAX_EXTRACTED_BYTES,
  maxEntries = DEFAULT_MAX_ENTRIES,
}) {
  signal?.throwIfAborted();
  const safeName = validateWorldName(worldName);

  if (safeName === activeLevel) {
    throw new WorldImportError(
      409,
      `Cannot overwrite the currently active world "${activeLevel}" while the server is running. Choose a new name (for example "${activeLevel}-imported"), then switch LEVEL in Pockets.`
    );
  }

  const destDir = path.join(dataDir, safeName);
  try {
    await fs.promises.lstat(destDir);
    throw new WorldImportError(
      409,
      `A world or folder named "${safeName}" already exists. Choose a different name or delete the inactive world first.`
    );
  } catch (err) {
    if (err instanceof WorldImportError) throw err;
    if (!err || err.code !== "ENOENT") throw err;
  }

  const importsRoot = path.join(dataDir, ".world-imports");
  await fs.promises.mkdir(importsRoot, { recursive: true });

  const stageDir = path.join(importsRoot, `stage-${Date.now()}-${crypto.randomBytes(6).toString("hex")}`);
  await fs.promises.mkdir(stageDir, { recursive: true });
  const stagePrefix = path.resolve(stageDir) + path.sep;

  let fh = null;
  try {
    const stat = await fs.promises.stat(zipPath);
    fh = await fs.promises.open(zipPath, "r");

    const allEntries = await parseZipCentralDirectory(fh, stat.size, maxEntries);
    signal?.throwIfAborted();
    const { entries } = selectWorldEntries(allEntries);

    const budget = { bytesWritten: 0, maxBytes: maxExtractedBytes };
    let filesExtracted = 0;

    for (const entry of entries) {
      signal?.throwIfAborted();
      const targetPath = path.resolve(stageDir, entry.relPath);
      if (!targetPath.startsWith(stagePrefix)) {
        throw new WorldImportError(400, `ZIP entry escapes staging directory: ${entry.relPath}`);
      }

      if (entry.isDirectory) {
        await fs.promises.mkdir(targetPath, { recursive: true });
      } else {
        await extractEntryToFile(fh, zipPath, stat.size, entry, targetPath, budget, signal);
        filesExtracted += 1;
      }
    }

    await fh.close();
    fh = null;

    // Verify level.dat is at the root of the staged world and inspect version metadata
    signal?.throwIfAborted();
    const stagedLevelDat = path.join(stageDir, "level.dat");
    await fs.promises.stat(stagedLevelDat);
    const meta = await readWorldMetadata(stagedLevelDat);

    // Final non-existence check before atomic move
    try {
      await fs.promises.lstat(destDir);
      throw new WorldImportError(409, `A world named "${safeName}" already exists.`);
    } catch (err) {
      if (err instanceof WorldImportError) throw err;
      if (!err || err.code !== "ENOENT") throw err;
    }

    // Once the atomic move starts, report its result even if cancellation arrives.
    signal?.throwIfAborted();
    await fs.promises.rename(stageDir, destDir);

    return {
      name: safeName,
      filesExtracted,
      extractedBytes: budget.bytesWritten,
      mcVersion: meta ? meta.mcVersion : null,
      dataVersion: meta ? meta.dataVersion : null,
      isSnapshot: meta ? meta.isSnapshot : false,
    };
  } catch (err) {
    if (fh) {
      try {
        await fh.close();
      } catch (_ignore) {
        // ignore close error
      }
    }
    await fs.promises.rm(stageDir, { recursive: true, force: true }).catch(() => {});
    throw err;
  }
}

const WORLD_SIZE_TTL_MS = 60 * 1000;
const worldSizeCache = new Map();

async function measureDir(dir) {
  let total = 0;
  const entries = await fs.promises.readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) total += await measureDir(full);
    else if (entry.isFile()) total += await fs.promises.lstat(full).then((s) => s.size, () => 0);
  }
  return total;
}

// Walking a large save is slow, so sizes are reused briefly and shared between simultaneous requests.
function getWorldSize(worldPath) {
  const cached = worldSizeCache.get(worldPath);
  if (cached && Date.now() - cached.at < WORLD_SIZE_TTL_MS) return cached.size;
  const size = measureDir(worldPath);
  worldSizeCache.set(worldPath, { at: Date.now(), size });
  return size;
}

async function countWorldDatapacks(worldPath) {
  const dpDir = path.join(worldPath, "datapacks");
  let entries;
  try {
    entries = await fs.promises.readdir(dpDir, { withFileTypes: true });
  } catch (_err) {
    return 0;
  }
  let count = 0;
  for (const entry of entries) {
    if (entry.name.startsWith(".")) continue;
    if (entry.isFile() && entry.name.toLowerCase().endsWith(".zip")) {
      count += 1;
    } else if (entry.isDirectory()) {
      const hasMeta = await fs.promises
        .lstat(path.join(dpDir, entry.name, "pack.mcmeta"))
        .then((s) => s.isFile())
        .catch(() => false);
      if (hasMeta) count += 1;
    }
  }
  return count;
}

// Legacy Paper/Bukkit saves store DIM-1 and DIM1 beside the overworld.
// A suffix alone does not make an independent save a dimension.
const SPLIT_DIMENSIONS = [
  { suffix: "_nether", folder: "DIM-1" },
  { suffix: "_the_end", folder: "DIM1" },
];

async function statIfPresent(file) {
  try {
    return await fs.promises.lstat(file);
  } catch (err) {
    if (err.code === "ENOENT" || err.code === "ENOTDIR") return null;
    throw err;
  }
}

async function splitDimensions(dataDir, name) {
  const dimensions = [];
  for (const { suffix, folder } of SPLIT_DIMENSIONS) {
    const dir = path.join(dataDir, name + suffix);
    if (!(await statIfPresent(dir))?.isDirectory()) continue;
    if (!(await statIfPresent(path.join(dir, folder)))?.isDirectory()) continue;
    if (await statIfPresent(path.join(dir, "region"))) continue;
    if (await statIfPresent(path.join(dir, "dimensions", "minecraft", "overworld"))) continue;
    dimensions.push({ suffix, folder, dir });
  }
  return dimensions;
}

async function dimensionParent(dataDir, name) {
  const part = SPLIT_DIMENSIONS.find(({ suffix }) => name.endsWith(suffix));
  if (!part) return null;
  const parent = name.slice(0, -part.suffix.length);
  if (!parent || !(await statIfPresent(path.join(dataDir, parent, "level.dat")))?.isFile()) return null;
  return (await splitDimensions(dataDir, parent)).some(d => d.suffix === part.suffix) ? parent : null;
}

async function requireStandaloneWorld(dataDir, name) {
  const parent = await dimensionParent(dataDir, name);
  if (parent) throw new WorldImportError(409, `"${name}" is a dimension of "${parent}". Manage the main world instead.`);
}

async function listWorlds(dataDir, activeLevel = "world", selectedLevel = activeLevel, { includeSize = false } = {}) {
  const nextLevel = selectedLevel || activeLevel;
  let canImport = false;
  try {
    await fs.promises.access(dataDir, fs.constants.R_OK | fs.constants.W_OK);
    canImport = true;
  } catch (_err) {
    canImport = false;
  }

  let dirEntries;
  try {
    dirEntries = await fs.promises.readdir(dataDir, { withFileTypes: true });
  } catch (_err) {
    return { activeLevel, selectedLevel: nextLevel, canImport, worlds: [] };
  }

  const worlds = [];
  for (const dirent of dirEntries) {
    if (!dirent.isDirectory() || dirent.name.startsWith(".")) continue;
    const worldPath = path.join(dataDir, dirent.name);
    let levelStat;
    try {
      levelStat = await fs.promises.lstat(path.join(worldPath, "level.dat"));
      if (!levelStat.isFile()) continue;
    } catch (_err) {
      continue;
    }

    if (await dimensionParent(dataDir, dirent.name)) continue;
    const dimensions = await splitDimensions(dataDir, dirent.name);
    const [hasNether, hasEnd, regionFiles, meta, sizeBytes, datapackCount] = await Promise.all([
      fs.promises
        .stat(path.join(worldPath, "DIM-1"))
        .then((s) => s.isDirectory())
        .catch(() => false),
      fs.promises
        .stat(path.join(worldPath, "DIM1"))
        .then((s) => s.isDirectory())
        .catch(() => false),
      fs.promises
        .readdir(path.join(worldPath, "region"))
        .then((list) => list.filter((f) => f.endsWith(".mca")).length)
        .catch(() => 0),
      readWorldMetadata(path.join(worldPath, "level.dat")),
      includeSize ? Promise.all([worldPath, ...dimensions.map(d => d.dir)].map(getWorldSize))
        .then(sizes => sizes.reduce((sum, size) => sum + size, 0)) : null,
      countWorldDatapacks(worldPath),
    ]);

    worlds.push({
      name: dirent.name,
      active: dirent.name === activeLevel,
      selected: dirent.name === nextLevel,
      mcVersion: meta ? meta.mcVersion : null,
      dataVersion: meta ? meta.dataVersion : null,
      isSnapshot: meta ? meta.isSnapshot : false,
      hasNether: hasNether || dimensions.some(d => d.folder === "DIM-1"),
      hasEnd: hasEnd || dimensions.some(d => d.folder === "DIM1"),
      splitFolders: dimensions.map(d => dirent.name + d.suffix),
      regionFiles,
      sizeBytes,
      datapackCount,
      updatedAt: levelStat.mtime.toISOString(),
    });
  }

  worlds.sort((a, b) => {
    if (a.active !== b.active) return a.active ? -1 : 1;
    if (a.selected !== b.selected) return a.selected ? -1 : 1;
    return b.updatedAt.localeCompare(a.updatedAt);
  });

  return { activeLevel, selectedLevel: nextLevel, canImport, worlds };
}

async function deleteWorld(dataDir, rawName, activeLevel = "world", confirmedFolders = []) {
  const safeName = validateWorldName(rawName);
  await requireStandaloneWorld(dataDir, safeName);
  if (safeName === activeLevel) {
    throw new WorldImportError(409, `Cannot delete the currently active world "${activeLevel}".`);
  }

  const targetDir = path.join(dataDir, safeName);
  let dirStat;
  try {
    dirStat = await fs.promises.lstat(targetDir);
  } catch (err) {
    if (err && err.code === "ENOENT") {
      throw new WorldImportError(404, `World "${safeName}" was not found.`);
    }
    throw err;
  }

  if (!dirStat.isDirectory()) {
    throw new WorldImportError(400, `"${safeName}" is not a world directory.`);
  }

  try {
    const levelStat = await fs.promises.lstat(path.join(targetDir, "level.dat"));
    if (!levelStat.isFile()) {
      throw new WorldImportError(400, `"${safeName}" does not appear to be a Minecraft world.`);
    }
  } catch (err) {
    if (err instanceof WorldImportError) throw err;
    throw new WorldImportError(400, `"${safeName}" does not contain level.dat and cannot be deleted here.`);
  }

  const dimensions = await splitDimensions(dataDir, safeName);
  const folders = dimensions.map(d => safeName + d.suffix);
  if (folders.includes(activeLevel) || folders.length !== confirmedFolders.length ||
      folders.some(name => !confirmedFolders.includes(name))) {
    throw new WorldImportError(409, "Check the linked dimension folders before deleting this world. Refresh and try again.");
  }
  for (const { dir } of dimensions) await fs.promises.rm(dir, { recursive: true });
  await fs.promises.rm(targetDir, { recursive: true, force: false });
  return { deleted: safeName };
}

async function copyWorld(dataDir, sourceName, backupName, activeLevel = "") {
  const safeSource = validateWorldName(sourceName);
  const safeBackup = validateWorldName(backupName);
  await requireStandaloneWorld(dataDir, safeSource);

  if (safeSource === safeBackup) {
    throw new WorldImportError(400, "Backup name must be different from the world name.");
  }
  if (activeLevel && safeSource === activeLevel) {
    throw new WorldImportError(409, `Cannot back up "${safeSource}" while it is currently running.`);
  }
  if (activeLevel && safeBackup === activeLevel) {
    throw new WorldImportError(409, `Cannot overwrite the currently active world "${activeLevel}".`);
  }

  const srcDir = path.join(dataDir, safeSource);
  const destDir = path.join(dataDir, safeBackup);

  try {
    const levelStat = await fs.promises.lstat(path.join(srcDir, "level.dat"));
    if (!levelStat.isFile()) {
      throw new WorldImportError(404, `World "${safeSource}" was not found.`);
    }
  } catch (err) {
    if (err instanceof WorldImportError) throw err;
    throw new WorldImportError(404, `World "${safeSource}" was not found.`);
  }

  try {
    await fs.promises.lstat(destDir);
    throw new WorldImportError(
      409,
      `A world or folder named "${safeBackup}" already exists. Choose a different backup name.`
    );
  } catch (err) {
    if (err instanceof WorldImportError) throw err;
    if (!err || err.code !== "ENOENT") throw err;
  }

  const importsRoot = path.join(dataDir, ".world-imports");
  await fs.promises.mkdir(importsRoot, { recursive: true });
  const stageDir = path.join(importsRoot, `backup-${Date.now()}-${crypto.randomBytes(6).toString("hex")}`);

  const dimensions = await splitDimensions(dataDir, safeSource);
  if (dimensions.some(d => safeSource + d.suffix === activeLevel || safeBackup + d.suffix === activeLevel)) {
    throw new WorldImportError(409, "Cannot copy a running dimension.");
  }
  const published = [];
  try {
    // Preserve each dimension's own metadata. Publish the overworld last.
    const parts = [...dimensions, { suffix: "", dir: srcDir }];
    for (const { suffix, dir } of parts) {
      await fs.promises.cp(dir, path.join(stageDir, safeBackup + suffix), {
        recursive: true,
        filter: (src) => path.basename(src) !== "session.lock",
      });
    }
    for (const { suffix } of parts) {
      const dest = destDir + suffix;
      if (await statIfPresent(dest)) throw new WorldImportError(409, `"${safeBackup + suffix}" already exists.`);
      await fs.promises.rename(path.join(stageDir, safeBackup + suffix), dest);
      published.push(dest);
    }
    return { source: safeSource, backup: safeBackup };
  } catch (err) {
    for (const dest of published) await fs.promises.rm(dest, { recursive: true, force: true }).catch(() => {});
    throw err;
  } finally {
    await fs.promises.rm(stageDir, { recursive: true, force: true }).catch(() => {});
  }
}

async function streamRequestToTempZip(req, dataDir, maxUploadBytes = DEFAULT_MAX_UPLOAD_BYTES) {
  const importsRoot = path.join(dataDir, ".world-imports");
  await fs.promises.mkdir(importsRoot, { recursive: true });

  const zipPath = path.join(importsRoot, `upload-${Date.now()}-${crypto.randomBytes(6).toString("hex")}.zip`);
  const writeStream = fs.createWriteStream(zipPath, { flags: "wx" });

  let received = 0;
  const contentLength = Number(req.headers["content-length"] || 0);
  if (Number.isFinite(contentLength) && contentLength > maxUploadBytes) {
    writeStream.destroy();
    await fs.promises.rm(zipPath, { force: true }).catch(() => {});
    throw new WorldImportError(
      413,
      `Upload exceeds the maximum allowed size (${Math.round(maxUploadBytes / (1024 * 1024))} MiB).`
    );
  }

  const limiter = new Transform({
    transform(chunk, _encoding, callback) {
      received += chunk.length;
      if (received > maxUploadBytes) {
        callback(
          new WorldImportError(
            413,
            `Upload exceeds the maximum allowed size (${Math.round(maxUploadBytes / (1024 * 1024))} MiB).`
          )
        );
        return;
      }
      callback(null, chunk);
    },
  });

  try {
    await pipeline(req, limiter, writeStream);
    if (received === 0) {
      throw new WorldImportError(400, "Uploaded file is empty.");
    }
    return { zipPath, uploadedBytes: received };
  } catch (err) {
    await fs.promises.rm(zipPath, { force: true }).catch(() => {});
    throw err;
  }
}

module.exports = {
  DEFAULT_MAX_UPLOAD_BYTES,
  DEFAULT_MAX_EXTRACTED_BYTES,
  DEFAULT_MAX_ENTRIES,
  WORLD_LEVEL_TYPES,
  WorldImportError,
  validateWorldName,
  validateLevelType,
  validateWorldSeed,
  parseLevelDatMetadata,
  readWorldMetadata,
  parseReleaseVersion,
  compareMcVersions,
  normalizeZipPath,
  isIgnoredArchiveEntry,
  parseZipCentralDirectory,
  extractEntryToFile,
  selectWorldEntries,
  importWorldFromZip,
  countWorldDatapacks,
  splitDimensions,
  requireStandaloneWorld,
  measureDir,
  listWorlds,
  deleteWorld,
  copyWorld,
  streamRequestToTempZip,
};
