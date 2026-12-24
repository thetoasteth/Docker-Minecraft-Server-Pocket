"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { Readable } = require("node:stream");
const { pipeline } = require("node:stream/promises");
const zlib = require("node:zlib");

const {
  WorldImportError,
  validateWorldName,
  requireStandaloneWorld,
  readWorldMetadata,
  parseReleaseVersion,
  parseZipCentralDirectory,
  extractEntryToFile,
  measureDir,
} = require("./worlds");
const { zipDirectory } = require("./zip-export");

const DEFAULT_MAX_DATAPACK_UPLOAD_BYTES = 64 * 1024 * 1024; // 64 MiB
const DEFAULT_MAX_DATAPACK_EXTRACTED_BYTES = 128 * 1024 * 1024; // 128 MiB
const DEFAULT_MAX_DATAPACK_ENTRIES = 10000;
const MAX_PACK_MCMETA_BYTES = 1024 * 1024; // 1 MiB
const MAX_DIR_SCAN_ENTRIES = 4000;

const UPLOAD_FILENAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,91}\.zip$/i;
const RCON_UNSAFE_RE = /["\\\r\n\x00-\x1f\x7f]/;

// Minecraft Java Edition release -> datapack pack_format mapping.
// Ordered from oldest to newest; versions outside this table skip mismatch warnings.
const MC_DATAPACK_FORMATS = [
  { min: [1, 16, 2], max: [1, 16, 5], format: 6, label: "1.16.2–1.16.5" },
  { min: [1, 17, 0], max: [1, 17, 1], format: 7, label: "1.17–1.17.1" },
  { min: [1, 18, 0], max: [1, 18, 1], format: 8, label: "1.18–1.18.1" },
  { min: [1, 18, 2], max: [1, 18, 2], format: 9, label: "1.18.2" },
  { min: [1, 19, 0], max: [1, 19, 3], format: 10, label: "1.19–1.19.3" },
  { min: [1, 19, 4], max: [1, 19, 4], format: 12, label: "1.19.4" },
  { min: [1, 20, 0], max: [1, 20, 1], format: 15, label: "1.20–1.20.1" },
  { min: [1, 20, 2], max: [1, 20, 2], format: 18, label: "1.20.2" },
  { min: [1, 20, 3], max: [1, 20, 4], format: 26, label: "1.20.3–1.20.4" },
  { min: [1, 20, 5], max: [1, 20, 6], format: 41, label: "1.20.5–1.20.6" },
  { min: [1, 21, 0], max: [1, 21, 1], format: 48, label: "1.21–1.21.1" },
  { min: [1, 21, 2], max: [1, 21, 3], format: 57, label: "1.21.2–1.21.3" },
  { min: [1, 21, 4], max: [1, 21, 4], format: 61, label: "1.21.4" },
  { min: [1, 21, 5], max: [1, 21, 5], format: 71, label: "1.21.5" },
  { min: [1, 21, 6], max: [1, 21, 6], format: 80, label: "1.21.6" },
  { min: [1, 21, 7], max: [1, 21, 8], format: 81, label: "1.21.7–1.21.8" },
  { min: [1, 21, 9], max: [1, 21, 10], format: 88, label: "1.21.9–1.21.10" },
  { min: [1, 21, 11], max: [1, 21, 11], format: 94, label: "1.21.11" },
];

const LEGACY_PLURAL_DIRS = new Set([
  "functions",
  "recipes",
  "loot_tables",
  "advancements",
  "predicates",
  "item_modifiers",
  "structures",
]);

const LEGACY_TAG_PLURAL_DIRS = new Set([
  "functions",
  "blocks",
  "items",
  "entity_types",
  "fluids",
  "game_events",
]);

const WORLDGEN_DIRS = new Set(["worldgen", "dimension", "dimension_type"]);

function compareTuple(a, b) {
  for (let i = 0; i < 3; i += 1) {
    if (a[i] > b[i]) return 1;
    if (a[i] < b[i]) return -1;
  }
  return 0;
}

function getExpectedDatapackFormat(mcVersion) {
  const parsed = parseReleaseVersion(mcVersion);
  if (!parsed) return null;
  for (const row of MC_DATAPACK_FORMATS) {
    if (compareTuple(parsed, row.min) >= 0 && compareTuple(parsed, row.max) <= 0) {
      return row.format;
    }
  }
  return null;
}

function describePackFormat(format) {
  const match = MC_DATAPACK_FORMATS.find((row) => row.format === format);
  return match ? match.label : null;
}

function isVersionAtLeast121(mcVersion) {
  const parsed = parseReleaseVersion(mcVersion);
  if (!parsed) return false;
  return compareTuple(parsed, [1, 21, 0]) >= 0;
}

function sanitizeDatapackFilename(rawName) {
  let base = String(rawName ?? "").trim();
  base = base.replace(/\\/g, "/");
  base = base.split("/").pop() || "";
  if (/\.zip$/i.test(base)) base = base.slice(0, -4);
  let stem = base
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^[._-]+|[._-]+$/g, "");
  if (!stem) stem = "datapack";
  if (!/^[A-Za-z0-9]/.test(stem)) stem = `pack-${stem}`;
  stem = stem.slice(0, 88).replace(/[._-]+$/, "") || "datapack";
  const filename = `${stem}.zip`;
  if (!UPLOAD_FILENAME_RE.test(filename)) {
    throw new WorldImportError(400, "Invalid datapack filename.");
  }
  return filename;
}

function validateExistingDatapackName(rawName) {
  const name = String(rawName ?? "");
  if (!name || name.length > 128) {
    throw new WorldImportError(400, "Datapack name is invalid.");
  }
  if (
    name === "." ||
    name === ".." ||
    name.startsWith(".") ||
    name.includes("/") ||
    name.includes("\\") ||
    /[\x00-\x1f\x7f]/.test(name)
  ) {
    throw new WorldImportError(400, "Datapack name contains disallowed characters.");
  }
  return name;
}

function isSafeForRconPackName(name) {
  return Boolean(name) && !RCON_UNSAFE_RE.test(name);
}

function stripMcFormatting(text) {
  return String(text ?? "")
    .replace(/§[0-9a-fk-or]/gi, "")
    .replace(/\s+/g, " ")
    .trim();
}

function extractTextComponent(node, depth = 0) {
  if (depth > 8 || node == null) return "";
  if (typeof node === "string" || typeof node === "number" || typeof node === "boolean") {
    return String(node);
  }
  if (Array.isArray(node)) {
    return node.map((item) => extractTextComponent(item, depth + 1)).join("");
  }
  if (typeof node === "object") {
    let out = "";
    if (typeof node.text === "string") out += node.text;
    else if (typeof node.translate === "string") out += node.translate;
    if (Array.isArray(node.extra)) {
      out += node.extra.map((item) => extractTextComponent(item, depth + 1)).join("");
    }
    return out;
  }
  return "";
}

function parseFormatVersionNumber(val) {
  if (typeof val === "number" && Number.isFinite(val) && val >= 0) return Math.floor(val);
  if (Array.isArray(val) && val.length >= 1 && typeof val[0] === "number" && Number.isFinite(val[0]) && val[0] >= 0) {
    return Math.floor(val[0]);
  }
  return null;
}

function parsePackMcmeta(rawText) {
  const cleaned = String(rawText ?? "").replace(/^\uFEFF/, "").trim();
  if (!cleaned) {
    throw new WorldImportError(400, "pack.mcmeta is empty.");
  }
  let parsed;
  try {
    parsed = JSON.parse(cleaned);
  } catch (err) {
    throw new WorldImportError(
      400,
      `pack.mcmeta is not valid JSON (${err instanceof Error ? err.message : "parse error"}).`
    );
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new WorldImportError(400, "pack.mcmeta must contain a JSON object.");
  }
  const pack = parsed.pack;
  if (!pack || typeof pack !== "object" || Array.isArray(pack)) {
    throw new WorldImportError(400, 'pack.mcmeta is missing its "pack" section.');
  }

  let packFormat = parseFormatVersionNumber(pack.pack_format);
  let minFormat = parseFormatVersionNumber(pack.min_format);
  let maxFormat = parseFormatVersionNumber(pack.max_format);

  if (pack.supported_formats != null) {
    const sf = pack.supported_formats;
    if (typeof sf === "number" && Number.isFinite(sf) && sf >= 0) {
      if (minFormat === null) minFormat = Math.floor(sf);
      if (maxFormat === null) maxFormat = Math.floor(sf);
    } else if (Array.isArray(sf) && sf.length >= 2) {
      const lo = parseFormatVersionNumber(sf[0]);
      const hi = parseFormatVersionNumber(sf[1]);
      if (lo !== null && minFormat === null) minFormat = lo;
      if (hi !== null && maxFormat === null) maxFormat = hi;
    } else if (typeof sf === "object") {
      const lo = parseFormatVersionNumber(sf.min_inclusive);
      const hi = parseFormatVersionNumber(sf.max_inclusive);
      if (lo !== null && minFormat === null) minFormat = lo;
      if (hi !== null && maxFormat === null) maxFormat = hi;
    }
  }

  if (packFormat === null && maxFormat !== null) packFormat = maxFormat;
  if (packFormat === null && minFormat !== null) packFormat = minFormat;
  if (minFormat === null && packFormat !== null) minFormat = packFormat;
  if (maxFormat === null && packFormat !== null) maxFormat = packFormat;

  if (packFormat === null && minFormat === null && maxFormat === null) {
    throw new WorldImportError(400, 'pack.mcmeta is missing "pack_format" (or "min_format"/"max_format").');
  }

  const description = stripMcFormatting(extractTextComponent(pack.description)).slice(0, 240);
  return {
    description,
    packFormat,
    minFormat,
    maxFormat,
  };
}

function analyzeDatapackPaths(relPaths) {
  let hasData = false;
  let hasAssets = false;
  let hasWorldgen = false;
  let hasLegacyFolders = false;
  const namespaces = new Set();

  for (const relPath of relPaths) {
    const parts = relPath.split("/").filter(Boolean);
    if (parts.length === 0) continue;
    if (parts[0] === "assets" && parts.length >= 2) {
      hasAssets = true;
    }
    if (parts[0] === "data" && parts.length >= 2) {
      hasData = true;
      if (parts.length >= 3) {
        namespaces.add(parts[1]);
        const category = parts[2];
        if (WORLDGEN_DIRS.has(category)) {
          hasWorldgen = true;
        }
        if (LEGACY_PLURAL_DIRS.has(category)) {
          hasLegacyFolders = true;
        } else if (category === "tags" && parts.length >= 4 && LEGACY_TAG_PLURAL_DIRS.has(parts[3])) {
          hasLegacyFolders = true;
        }
      }
    }
  }

  return {
    hasData,
    hasAssets,
    hasWorldgen,
    requiresRestart: hasWorldgen,
    hasLegacyFolders,
    namespaces: Array.from(namespaces).slice(0, 8),
  };
}

function buildCompatibilityWarnings({ meta, analysis, targetVersion }) {
  const warnings = [];
  if (analysis && analysis.hasWorldgen) {
    warnings.push("Contains worldgen or dimension data — requires a server restart to take effect.");
  }

  if (targetVersion && meta && meta.minFormat !== null && meta.maxFormat !== null) {
    const expected = getExpectedDatapackFormat(targetVersion);
    if (expected !== null && (expected < meta.minFormat || expected > meta.maxFormat)) {
      const rangeStr = meta.minFormat === meta.maxFormat ? `${meta.minFormat}` : `${meta.minFormat}–${meta.maxFormat}`;
      const packVerHint =
        meta.minFormat === meta.maxFormat ? describePackFormat(meta.minFormat) : null;
      const packLabel = packVerHint ? `format ${rangeStr} (${packVerHint})` : `format ${rangeStr}`;
      warnings.push(
        `Targets ${packLabel}, while this world is on Minecraft ${targetVersion} (format ${expected}).`
      );
    }
  }

  if (analysis && analysis.hasLegacyFolders && targetVersion && isVersionAtLeast121(targetVersion)) {
    warnings.push(
      "Uses pre-1.21 plural folders (such as functions/ or recipes/); Minecraft 1.21+ expects singular names (function/, recipe/)."
    );
  }

  return warnings;
}

async function readZipEntryBuffer(fh, fileSize, entry, maxBytes = MAX_PACK_MCMETA_BYTES) {
  if (entry.uncompressedSize > maxBytes) {
    throw new WorldImportError(400, `"${entry.path}" is too large (${entry.uncompressedSize} bytes).`);
  }
  const lfh = Buffer.alloc(30);
  if (entry.localHeaderOffset + 30 > fileSize) {
    throw new WorldImportError(400, `ZIP entry "${entry.path}" has an out-of-bounds header.`);
  }
  await fh.read(lfh, 0, 30, entry.localHeaderOffset);
  if (lfh.readUInt32LE(0) !== 0x04034b50) {
    throw new WorldImportError(400, `ZIP entry "${entry.path}" has an invalid local header.`);
  }
  const localNameLen = lfh.readUInt16LE(26);
  const localExtraLen = lfh.readUInt16LE(28);
  const dataStart = entry.localHeaderOffset + 30 + localNameLen + localExtraLen;
  if (dataStart + entry.compressedSize > fileSize) {
    throw new WorldImportError(400, `ZIP entry "${entry.path}" is truncated.`);
  }
  if (entry.compressedSize === 0 && entry.method === 0) {
    return Buffer.alloc(0);
  }
  const raw = Buffer.alloc(entry.compressedSize);
  await fh.read(raw, 0, entry.compressedSize, dataStart);
  if (entry.method === 0) {
    if (raw.length > maxBytes) {
      throw new WorldImportError(400, `"${entry.path}" exceeds the maximum allowed size.`);
    }
    return raw;
  }
  if (entry.method === 8) {
    try {
      return zlib.inflateRawSync(raw, { maxOutputLength: maxBytes });
    } catch (_err) {
      throw new WorldImportError(400, `Could not decompress "${entry.path}" from ZIP archive.`);
    }
  }
  throw new WorldImportError(400, `Unsupported ZIP compression method (${entry.method}).`);
}

function selectDatapackEntries(entries) {
  // Catch common wrong uploads before complaining about missing pack.mcmeta
  const hasLevelDat = entries.some((e) => !e.isDirectory && e.parts[e.parts.length - 1] === "level.dat");
  const hasModOrPluginManifest = entries.some((e) => {
    if (e.isDirectory) return false;
    const p = e.path.toLowerCase();
    return (
      p === "fabric.mod.json" ||
      p === "plugin.yml" ||
      p === "paper-plugin.yml" ||
      p === "bungee.yml" ||
      p === "velocity-plugin.json" ||
      p === "meta-inf/mods.toml" ||
      p === "meta-inf/neoforge.mods.toml" ||
      p === "quilt.mod.json"
    );
  });

  const mcmetaCandidates = entries.filter(
    (entry) => !entry.isDirectory && entry.parts[entry.parts.length - 1] === "pack.mcmeta"
  );

  if (hasLevelDat && mcmetaCandidates.length === 0) {
    throw new WorldImportError(
      400,
      'This looks like a Minecraft world save (found level.dat), not a datapack. Use "Import .zip" in Worlds & versions instead.'
    );
  }
  if (hasModOrPluginManifest && mcmetaCandidates.length === 0) {
    throw new WorldImportError(
      400,
      "This looks like a Minecraft mod or plugin, not a Vanilla datapack."
    );
  }
  if (mcmetaCandidates.length === 0) {
    throw new WorldImportError(
      400,
      'No "pack.mcmeta" found in this ZIP. A Minecraft datapack must include pack.mcmeta and a data/ folder.'
    );
  }

  mcmetaCandidates.sort((a, b) => a.parts.length - b.parts.length);
  const chosenMcmeta = mcmetaCandidates[0];
  const rootParts = chosenMcmeta.parts.slice(0, -1);
  const rootPrefix = rootParts.length > 0 ? `${rootParts.join("/")}/` : "";

  const scoped = [];
  for (const entry of entries) {
    if (rootPrefix && !entry.path.startsWith(rootPrefix)) continue;
    const relPath = rootPrefix ? entry.path.slice(rootPrefix.length) : entry.path;
    if (!relPath) continue;
    scoped.push({ ...entry, relPath });
  }

  const analysis = analyzeDatapackPaths(scoped.map((e) => e.relPath));
  if (!analysis.hasData) {
    if (analysis.hasAssets) {
      throw new WorldImportError(
        400,
        "This looks like a Resource Pack (contains assets/ but no data/). Datapacks must include a data/ folder."
      );
    }
    throw new WorldImportError(
      400,
      'This ZIP contains pack.mcmeta, but no "data/" folder. Make sure you uploaded a Minecraft datapack.'
    );
  }

  return {
    rootPrefix,
    unwrapped: rootParts.length > 0,
    mcmetaEntry: chosenMcmeta,
    entries: scoped,
    analysis,
  };
}

async function inspectDatapackZip(zipPath, { maxEntries = DEFAULT_MAX_DATAPACK_ENTRIES, targetVersion = null } = {}) {
  let fh = null;
  try {
    const stat = await fs.promises.stat(zipPath);
    fh = await fs.promises.open(zipPath, "r");
    const allEntries = await parseZipCentralDirectory(fh, stat.size, maxEntries);
    const selected = selectDatapackEntries(allEntries);
    const mcmetaBuf = await readZipEntryBuffer(fh, stat.size, selected.mcmetaEntry, MAX_PACK_MCMETA_BYTES);
    const meta = parsePackMcmeta(mcmetaBuf.toString("utf8"));
    const warnings = buildCompatibilityWarnings({ meta, analysis: selected.analysis, targetVersion });
    return {
      sizeBytes: stat.size,
      updatedAt: stat.mtime.toISOString(),
      meta,
      analysis: selected.analysis,
      unwrapped: selected.unwrapped,
      warnings,
      entries: selected.entries,
    };
  } finally {
    if (fh) await fh.close().catch(() => {});
  }
}

async function walkRelPaths(dir, prefix = "", limit = MAX_DIR_SCAN_ENTRIES, out = []) {
  if (out.length >= limit) return out;
  const entries = await fs.promises.readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const entry of entries) {
    if (out.length >= limit) break;
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    out.push(rel);
    if (entry.isDirectory()) {
      await walkRelPaths(path.join(dir, entry.name), rel, limit, out);
    }
  }
  return out;
}

async function inspectDatapackDir(dirPath, { targetVersion = null } = {}) {
  const stat = await fs.promises.stat(dirPath);
  const mcmetaRaw = await fs.promises.readFile(path.join(dirPath, "pack.mcmeta"), "utf8");
  const meta = parsePackMcmeta(mcmetaRaw);
  const relPaths = await walkRelPaths(dirPath);
  const analysis = analyzeDatapackPaths(relPaths);
  const sizeBytes = await measureDir(dirPath);
  const warnings = buildCompatibilityWarnings({ meta, analysis, targetVersion });
  return {
    sizeBytes,
    updatedAt: stat.mtime.toISOString(),
    meta,
    analysis,
    warnings,
  };
}

// Parses Minecraft's `datapack list enabled` or `datapack list available` response.
// Example: "There are 2 data pack(s) enabled: [vanilla (built-in)], [file/foo.zip (world)]"
function parseRconDatapackList(responseText) {
  const names = new Set();
  const text = String(responseText ?? "");
  const bracketRe = /\[([^\]]+)\]/g;
  let match;
  while ((match = bracketRe.exec(text)) !== null) {
    let token = match[1].trim();
    // Strip trailing source label like " (world)" or " (built-in)"
    token = token.replace(/\s+\([^()]+\)\s*$/, "").trim();
    if (token.startsWith("file/")) {
      const packName = token.slice("file/".length);
      if (packName) names.add(packName);
    }
  }
  return names;
}

// Extracts datapack-related warnings/errors appended to latest.log after a reload/toggle.
function parseDatapackLogErrors(chunkText) {
  const lines = String(chunkText ?? "").split(/\r?\n/);
  const errors = [];
  const seen = new Set();
  const relevantRe =
    /(?:failed to (?:load|reload|read|parse)|couldn't (?:parse|load)|parsing error|validation error|unknown function|data ?pack|pack\.mcmeta|mcfunction|json(?:syntax|parse)exception|non \[a-z0-9\/._-\] character)/i;
  const toggleConfirmation = /^(?:System chat:\s*)?(?:\[Rcon:\s*)?(?:Enabling|Disabling|Enabled|Disabled) data ?pack\s+\[.+\]\]?$/i;

  for (const raw of lines) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    if (!/\/ERROR\]:/i.test(trimmed) && !relevantRe.test(trimmed)) continue;
    // Strip leading timestamp + thread header "[12:34:56] [Server thread/ERROR]: "
    const cleaned = trimmed
      .replace(/^\[[0-9:.]+\]\s+\[[^\]]+\/(?:ERROR|WARN|INFO)\]:\s*/i, "")
      .trim();
    // Minecraft echoes successful toggle commands as system chat in latest.log.
    if (!/\/(?:WARN|ERROR)\]:/i.test(trimmed) && toggleConfirmation.test(cleaned)) continue;
    if (!cleaned || seen.has(cleaned)) continue;
    seen.add(cleaned);
    errors.push(cleaned.slice(0, 300));
    if (errors.length >= 8) break;
  }
  return errors;
}

async function resolveWorldDir(dataDir, rawWorldName) {
  const worldName = validateWorldName(rawWorldName);
  await requireStandaloneWorld(dataDir, worldName);
  const worldDir = path.join(dataDir, worldName);
  const levelPath = path.join(worldDir, "level.dat");
  const stat = await fs.promises.lstat(levelPath).catch(() => null);
  if (!stat || !stat.isFile()) {
    throw new WorldImportError(404, `World "${worldName}" was not found.`);
  }
  const meta = await readWorldMetadata(levelPath);
  return { worldName, worldDir, levelMeta: meta };
}

async function listWorldDatapacks({
  dataDir,
  worldName,
  targetVersion = null,
  liveState = null, // { enabled: Set<string>, available: Set<string> } from RCON when active
}) {
  const { worldName: safeWorld, worldDir, levelMeta } = await resolveWorldDir(dataDir, worldName);
  const effectiveVersion = (levelMeta && levelMeta.mcVersion) || targetVersion || null;
  const dpDir = path.join(worldDir, "datapacks");

  let dirEntries;
  try {
    dirEntries = await fs.promises.readdir(dpDir, { withFileTypes: true });
  } catch (err) {
    if (err && err.code === "ENOENT") {
      return { worldName: safeWorld, mcVersion: effectiveVersion, datapacks: [] };
    }
    throw err;
  }

  const levelEnabled = new Set(
    ((levelMeta && levelMeta.datapacks && levelMeta.datapacks.enabled) || [])
      .filter((s) => typeof s === "string" && s.startsWith("file/"))
      .map((s) => s.slice("file/".length))
  );
  const levelDisabled = new Set(
    ((levelMeta && levelMeta.datapacks && levelMeta.datapacks.disabled) || [])
      .filter((s) => typeof s === "string" && s.startsWith("file/"))
      .map((s) => s.slice("file/".length))
  );

  const datapacks = [];
  for (const dirent of dirEntries) {
    if (dirent.name.startsWith(".")) continue;
    const fullPath = path.join(dpDir, dirent.name);
    let kind = null;
    if (dirent.isFile() && dirent.name.toLowerCase().endsWith(".zip")) {
      kind = "zip";
    } else if (dirent.isDirectory()) {
      const hasMeta = await fs.promises
        .lstat(path.join(fullPath, "pack.mcmeta"))
        .then((s) => s.isFile())
        .catch(() => false);
      if (hasMeta) kind = "dir";
    }
    if (!kind) continue;

    let info = null;
    let parseError = null;
    try {
      info =
        kind === "zip"
          ? await inspectDatapackZip(fullPath, { targetVersion: effectiveVersion })
          : await inspectDatapackDir(fullPath, { targetVersion: effectiveVersion });
    } catch (err) {
      parseError = err instanceof Error ? err.message : "Could not read pack.mcmeta.";
      const fallbackStat = await fs.promises.lstat(fullPath).catch(() => null);
      info = {
        sizeBytes: fallbackStat && fallbackStat.isFile() ? fallbackStat.size : 0,
        updatedAt: fallbackStat ? fallbackStat.mtime.toISOString() : null,
        meta: null,
        analysis: { hasWorldgen: false, requiresRestart: false, hasLegacyFolders: false, namespaces: [] },
        warnings: [],
      };
    }

    let enabled = true;
    let stateSource = "pending";
    if (liveState) {
      if (liveState.enabled.has(dirent.name)) {
        enabled = true;
        stateSource = "live";
      } else if (liveState.available.has(dirent.name)) {
        enabled = false;
        stateSource = "live";
      } else {
        enabled = false;
        stateSource = "unloaded";
      }
    } else if (levelEnabled.has(dirent.name)) {
      enabled = true;
      stateSource = "saved";
    } else if (levelDisabled.has(dirent.name)) {
      enabled = false;
      stateSource = "saved";
    } else {
      enabled = true;
      stateSource = "pending";
    }

    datapacks.push({
      name: dirent.name,
      kind,
      sizeBytes: info.sizeBytes,
      updatedAt: info.updatedAt,
      description: info.meta ? info.meta.description : "",
      packFormat: info.meta ? info.meta.packFormat : null,
      minFormat: info.meta ? info.meta.minFormat : null,
      maxFormat: info.meta ? info.meta.maxFormat : null,
      hasWorldgen: Boolean(info.analysis && info.analysis.hasWorldgen),
      requiresRestart: Boolean(info.analysis && info.analysis.requiresRestart),
      hasLegacyFolders: Boolean(info.analysis && info.analysis.hasLegacyFolders),
      warnings: info.warnings || [],
      parseError,
      enabled,
      stateSource,
      canRconToggle: isSafeForRconPackName(dirent.name),
    });
  }

  datapacks.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }));
  return { worldName: safeWorld, mcVersion: effectiveVersion, datapacks };
}

async function installDatapackFromZip({
  zipPath,
  dataDir,
  worldName,
  filename,
  overwrite = false,
  targetVersion = null,
  maxExtractedBytes = DEFAULT_MAX_DATAPACK_EXTRACTED_BYTES,
  maxEntries = DEFAULT_MAX_DATAPACK_ENTRIES,
}) {
  const { worldName: safeWorld, worldDir, levelMeta } = await resolveWorldDir(dataDir, worldName);
  const safeFilename = sanitizeDatapackFilename(filename);
  const effectiveVersion = (levelMeta && levelMeta.mcVersion) || targetVersion || null;

  const dpDir = path.join(worldDir, "datapacks");
  const destPath = path.join(dpDir, safeFilename);
  const existingStat = await fs.promises.lstat(destPath).catch(() => null);
  if (existingStat) {
    if (existingStat.isDirectory()) {
      throw new WorldImportError(
        409,
        `A datapack folder named "${safeFilename}" already exists. Delete it first or rename the upload.`
      );
    }
    if (!overwrite) {
      const err = new WorldImportError(409, `A datapack named "${safeFilename}" is already installed in "${safeWorld}".`);
      err.code = "DATAPACK_EXISTS";
      err.datapackName = safeFilename;
      throw err;
    }
  }

  const importsRoot = path.join(dataDir, ".world-imports");
  await fs.promises.mkdir(importsRoot, { recursive: true });
  const stageDir = path.join(importsRoot, `dp-stage-${Date.now()}-${crypto.randomBytes(6).toString("hex")}`);
  const tempFinalZip = path.join(importsRoot, `dp-final-${Date.now()}-${crypto.randomBytes(6).toString("hex")}.zip`);

  let fh = null;
  try {
    const stat = await fs.promises.stat(zipPath);
    fh = await fs.promises.open(zipPath, "r");
    const allEntries = await parseZipCentralDirectory(fh, stat.size, maxEntries);
    const selected = selectDatapackEntries(allEntries);

    // Check total declared uncompressed size up front
    let declaredBytes = 0;
    for (const entry of selected.entries) {
      if (!entry.isDirectory) declaredBytes += entry.uncompressedSize;
      if (declaredBytes > maxExtractedBytes) {
        throw new WorldImportError(
          413,
          `Datapack exceeds the maximum allowed extracted size (${Math.round(maxExtractedBytes / (1024 * 1024))} MiB).`
        );
      }
    }

    const mcmetaBuf = await readZipEntryBuffer(fh, stat.size, selected.mcmetaEntry, MAX_PACK_MCMETA_BYTES);
    const meta = parsePackMcmeta(mcmetaBuf.toString("utf8"));
    const warnings = buildCompatibilityWarnings({ meta, analysis: selected.analysis, targetVersion: effectiveVersion });

    await fs.promises.mkdir(dpDir, { recursive: true });

    if (selected.unwrapped) {
      // Extract scoped files (stripping outer wrapper folder) and re-zip cleanly at archive root
      await fs.promises.mkdir(stageDir, { recursive: true });
      const stagePrefix = path.resolve(stageDir) + path.sep;
      const budget = { bytesWritten: 0, maxBytes: maxExtractedBytes };
      for (const entry of selected.entries) {
        const targetPath = path.resolve(stageDir, entry.relPath);
        if (!targetPath.startsWith(stagePrefix)) {
          throw new WorldImportError(400, `ZIP entry escapes staging directory: ${entry.relPath}`);
        }
        if (entry.isDirectory) {
          await fs.promises.mkdir(targetPath, { recursive: true });
        } else {
          await extractEntryToFile(fh, zipPath, stat.size, entry, targetPath, budget);
        }
      }
      await fh.close();
      fh = null;

      await pipeline(
        Readable.from(zipDirectory(stageDir, ""), { objectMode: false }),
        fs.createWriteStream(tempFinalZip, { flags: "wx" })
      );
      await fs.promises.rename(tempFinalZip, destPath);
    } else {
      await fh.close();
      fh = null;
      await fs.promises.rename(zipPath, destPath);
    }

    const finalStat = await fs.promises.stat(destPath);
    return {
      worldName: safeWorld,
      name: safeFilename,
      replaced: Boolean(existingStat),
      unwrapped: selected.unwrapped,
      sizeBytes: finalStat.size,
      description: meta.description,
      packFormat: meta.packFormat,
      minFormat: meta.minFormat,
      maxFormat: meta.maxFormat,
      hasWorldgen: selected.analysis.hasWorldgen,
      requiresRestart: selected.analysis.requiresRestart,
      hasLegacyFolders: selected.analysis.hasLegacyFolders,
      warnings,
    };
  } catch (err) {
    if (fh) await fh.close().catch(() => {});
    await fs.promises.rm(tempFinalZip, { force: true }).catch(() => {});
    throw err;
  } finally {
    await fs.promises.rm(stageDir, { recursive: true, force: true }).catch(() => {});
  }
}

async function deleteWorldDatapack({ dataDir, worldName, packName }) {
  const { worldName: safeWorld, worldDir } = await resolveWorldDir(dataDir, worldName);
  const safePack = validateExistingDatapackName(packName);
  const dpDir = path.join(worldDir, "datapacks");
  const targetPath = path.resolve(dpDir, safePack);
  if (!targetPath.startsWith(path.resolve(dpDir) + path.sep)) {
    throw new WorldImportError(400, "Invalid datapack path.");
  }
  const stat = await fs.promises.lstat(targetPath).catch(() => null);
  if (!stat) {
    throw new WorldImportError(404, `Datapack "${safePack}" was not found in "${safeWorld}".`);
  }
  let hasWorldgen = false;
  try {
    const info = stat.isDirectory()
      ? await inspectDatapackDir(targetPath)
      : await inspectDatapackZip(targetPath);
    hasWorldgen = Boolean(info.analysis && info.analysis.hasWorldgen);
  } catch (_ignore) {
    // Allow deleting malformed packs cleanly
  }
  await fs.promises.rm(targetPath, { recursive: true, force: false });
  return { worldName: safeWorld, deleted: safePack, hasWorldgen, requiresRestart: hasWorldgen };
}

async function copyWorldDatapack({ dataDir, sourceWorld, packName, targetWorld, overwrite = false }) {
  const src = await resolveWorldDir(dataDir, sourceWorld);
  const dst = await resolveWorldDir(dataDir, targetWorld);
  if (src.worldName === dst.worldName) {
    throw new WorldImportError(400, "Choose a different world to copy this datapack to.");
  }
  const safePack = validateExistingDatapackName(packName);
  const srcDpDir = path.join(src.worldDir, "datapacks");
  const srcPath = path.resolve(srcDpDir, safePack);
  if (!srcPath.startsWith(path.resolve(srcDpDir) + path.sep)) {
    throw new WorldImportError(400, "Invalid datapack path.");
  }
  const srcStat = await fs.promises.lstat(srcPath).catch(() => null);
  if (!srcStat) {
    throw new WorldImportError(404, `Datapack "${safePack}" was not found in "${src.worldName}".`);
  }

  const dstDpDir = path.join(dst.worldDir, "datapacks");
  const dstPath = path.resolve(dstDpDir, safePack);
  if (!dstPath.startsWith(path.resolve(dstDpDir) + path.sep)) {
    throw new WorldImportError(400, "Invalid target datapack path.");
  }
  const dstStat = await fs.promises.lstat(dstPath).catch(() => null);
  if (dstStat && !overwrite) {
    const err = new WorldImportError(
      409,
      `A datapack named "${safePack}" is already installed in "${dst.worldName}".`
    );
    err.code = "DATAPACK_EXISTS";
    err.datapackName = safePack;
    throw err;
  }

  await fs.promises.mkdir(dstDpDir, { recursive: true });
  // Stage outside the live pack folder, on the same volume for atomic file replacement.
  const stage = await fs.promises.mkdtemp(path.join(dataDir, ".datapack-copy-"));
  const tmpPath = path.join(stage, "new");
  const previous = path.join(stage, "previous");
  let keepPrevious = false;
  try {
    if (srcStat.isDirectory()) {
      await fs.promises.cp(srcPath, tmpPath, { recursive: true, errorOnExist: true });
    } else {
      await fs.promises.copyFile(srcPath, tmpPath);
    }
    // A non-empty directory cannot be replaced directly by rename.
    if (dstStat && (dstStat.isDirectory() || srcStat.isDirectory())) {
      await fs.promises.rename(dstPath, previous);
      keepPrevious = true;
    }
    try {
      await fs.promises.rename(tmpPath, dstPath);
    } catch (err) {
      if (keepPrevious) {
        await fs.promises.rename(previous, dstPath);
        keepPrevious = false;
      }
      throw err;
    }
    keepPrevious = false;
  } finally {
    // If even rollback failed, keep the original available for recovery.
    if (!keepPrevious) await fs.promises.rm(stage, { recursive: true, force: true }).catch(() => {});
  }

  let hasWorldgen = false;
  let warnings = [];
  try {
    const info = srcStat.isDirectory()
      ? await inspectDatapackDir(dstPath, { targetVersion: dst.levelMeta && dst.levelMeta.mcVersion })
      : await inspectDatapackZip(dstPath, { targetVersion: dst.levelMeta && dst.levelMeta.mcVersion });
    hasWorldgen = Boolean(info.analysis && info.analysis.hasWorldgen);
    warnings = info.warnings || [];
  } catch (_ignore) {
    // Ignore inspection error on copy
  }

  return {
    sourceWorld: src.worldName,
    targetWorld: dst.worldName,
    name: safePack,
    replaced: Boolean(dstStat),
    hasWorldgen,
    requiresRestart: hasWorldgen,
    warnings,
  };
}

async function resolveDatapackDownload({ dataDir, worldName, packName }) {
  const { worldName: safeWorld, worldDir } = await resolveWorldDir(dataDir, worldName);
  const safePack = validateExistingDatapackName(packName);
  const dpDir = path.join(worldDir, "datapacks");
  const fullPath = path.resolve(dpDir, safePack);
  if (!fullPath.startsWith(path.resolve(dpDir) + path.sep)) {
    throw new WorldImportError(400, "Invalid datapack path.");
  }
  const stat = await fs.promises.lstat(fullPath).catch(() => null);
  if (!stat || (!stat.isFile() && !stat.isDirectory())) {
    throw new WorldImportError(404, `Datapack "${safePack}" was not found in "${safeWorld}".`);
  }
  const downloadFilename = safePack.toLowerCase().endsWith(".zip")
    ? sanitizeDatapackFilename(safePack)
    : sanitizeDatapackFilename(`${safePack}.zip`);
  return {
    worldName: safeWorld,
    name: safePack,
    fullPath,
    kind: stat.isDirectory() ? "dir" : "zip",
    downloadFilename,
  };
}

module.exports = {
  DEFAULT_MAX_DATAPACK_UPLOAD_BYTES,
  DEFAULT_MAX_DATAPACK_EXTRACTED_BYTES,
  DEFAULT_MAX_DATAPACK_ENTRIES,
  getExpectedDatapackFormat,
  sanitizeDatapackFilename,
  validateExistingDatapackName,
  isSafeForRconPackName,
  parsePackMcmeta,
  analyzeDatapackPaths,
  buildCompatibilityWarnings,
  selectDatapackEntries,
  parseRconDatapackList,
  parseDatapackLogErrors,
  listWorldDatapacks,
  installDatapackFromZip,
  deleteWorldDatapack,
  copyWorldDatapack,
  resolveDatapackDownload,
};
