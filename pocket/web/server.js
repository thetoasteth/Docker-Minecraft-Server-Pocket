"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const net = require("node:net");
const path = require("node:path");
const { Readable } = require("node:stream");
const { pipeline } = require("node:stream/promises");
const zlib = require("node:zlib");
const { classifyProtocolPrefix, pingMinecraftServer, stripFormattingCodes } = require("./mc-protocol");
const { normalizePlayerId, createSkinCache } = require("./avatars");
const { sendRconCommand, commandFailed, noPlayerFound } = require("./rcon");
const { CAMPFIRE_SVG, CAMPFIRE_CSS } = require("./campfire");
const { zipDirectory } = require("./zip-export");
const {
  DEFAULT_MAX_UPLOAD_BYTES,
  DEFAULT_MAX_EXTRACTED_BYTES,
  DEFAULT_MAX_ENTRIES,
  WorldImportError,
  validateWorldName,
  validateLevelType,
  validateWorldSeed,
  readWorldMetadata,
  compareMcVersions,
  importWorldFromZip,
  listWorlds,
  splitDimensions,
  requireStandaloneWorld,
  deleteWorld,
  copyWorld,
  streamRequestToTempZip,
} = require("./worlds");
const {
  DEFAULT_MAX_DATAPACK_UPLOAD_BYTES,
  DEFAULT_MAX_DATAPACK_EXTRACTED_BYTES,
  DEFAULT_MAX_DATAPACK_ENTRIES,
  sanitizeDatapackFilename,
  validateExistingDatapackName,
  isSafeForRconPackName,
  parseRconDatapackList,
  parseDatapackLogErrors,
  listWorldDatapacks,
  installDatapackFromZip,
  deleteWorldDatapack,
  copyWorldDatapack,
  resolveDatapackDownload,
} = require("./datapacks");

const STATUS_CACHE_TTL_MS = 2000;
const PRESENCE_INTERVAL_MS = 30 * 1000;
const PLAYER_NAME_RE = /^[A-Za-z0-9_]{1,16}$/;
const KNOWN_PLAYER_TTL_MS = 60 * 60 * 1000;
const MAX_KNOWN_PLAYERS = 512;
const PEEK_TIMEOUT_MS = 3000;
const SESSION_COOKIE = "mc_dash_session";
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const UNLOCK_WINDOW_MS = 5 * 60 * 1000;
const UNLOCK_MAX_FAILURES = 10;
const MAX_SESSION_BODY_BYTES = 4096;

const BRAND_DIR = path.join(__dirname, "brand");
const POCKETS_EDITION_DARK_SVG = fs.readFileSync(path.join(BRAND_DIR, "pockets-edition-dark.svg"), "utf8");
const MONO_FONT = fs.readFileSync(path.join(BRAND_DIR, "jetbrains-mono.woff2"));
const POCKETS_EDITION_LIGHT_SVG = fs.readFileSync(path.join(BRAND_DIR, "pockets-edition-light.svg"), "utf8");
const DEFAULT_SERVER_ICON_PNG = fs.readFileSync(path.join(BRAND_DIR, "server-icon.png"));

const FAVICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="8 8 48 48" shape-rendering="crispEdges">
  <rect x="8" y="8" width="48" height="16" fill="#6BCB8B"/>
  <rect x="8" y="24" width="12" height="8" fill="#6BCB8B"/>
  <rect x="32" y="24" width="12" height="8" fill="#6BCB8B"/>
  <rect x="44" y="24" width="12" height="4" fill="#6BCB8B"/>
  <rect x="20" y="24" width="12" height="32" fill="#7c5333"/>
  <rect x="8" y="32" width="12" height="24" fill="#6b4428"/>
  <rect x="32" y="32" width="24" height="24" fill="#7c5333"/>
  <rect x="44" y="28" width="12" height="28" fill="#6b4428"/>
  <rect x="14" y="40" width="8" height="8" fill="#59371f"/>
  <rect x="38" y="42" width="10" height="8" fill="#59371f"/>
</svg>`;

// Default Steve-style face shown while a skin loads or when none is available.
const DEFAULT_FACE_SVG = (() => {
  const palette = { H: "#3b2a1a", S: "#b98a6e", W: "#ffffff", B: "#4a3a8a", N: "#94634a", M: "#6b4331" };
  const rows = ["HHHHHHHH", "HHHHHHHH", "HSSSSSSH", "SSSSSSSS", "SWBSSBWS", "SSSNNSSS", "SSMSSMSS", "SSMMMMSS"];
  let rects = "";
  rows.forEach((row, y) => {
    [...row].forEach((ch, x) => {
      rects += `<rect x="${x}" y="${y}" width="1" height="1" fill="${palette[ch]}"/>`;
    });
  });
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 8 8" shape-rendering="crispEdges">${rects}</svg>`;
})();

function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function parseCsvList(value) {
  return String(value ?? "")
    .split(/[\n,]/)
    .map((item) => item.trim())
    .filter(Boolean);
}

function isTruthyFlag(value) {
  return String(value ?? "").trim().toLowerCase() === "true";
}

function getRequestHost(req) {
  const forwarded = req.headers["x-forwarded-host"];
  const raw = Array.isArray(forwarded) ? forwarded[0] : forwarded || req.headers.host || "";
  return String(raw).split(",")[0].trim();
}

const VERSION_NAME_RE = /^[A-Za-z0-9._-]{1,40}$/;

// VERSION is a single Minecraft version or a comma-separated list (e.g. latest,1.21.5).
function parseVersionList(raw) {
  const seen = new Set();
  const out = [];
  for (const item of String(raw ?? "").split(",")) {
    const v = item.trim();
    if (!v || !VERSION_NAME_RE.test(v)) continue;
    const key = v.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(v);
    if (out.length >= 12) break;
  }
  return out.length ? out : ["LATEST"];
}

const STARTUP_LOG_TAIL_BYTES = 64 * 1024;
const MAX_LIVE_LOG_SCAN_BYTES = 8 * 1024 * 1024;
const LIVE_LOG_CHUNK_BYTES = 64 * 1024;

const DIFFICULTY_MAP = Object.freeze({
  "0": "peaceful",
  "1": "easy",
  "2": "normal",
  "3": "hard",
  peaceful: "peaceful",
  easy: "easy",
  normal: "normal",
  hard: "hard",
});

const GAMEMODE_MAP = Object.freeze({
  "0": "survival",
  "1": "creative",
  "2": "adventure",
  "3": "spectator",
  survival: "survival",
  creative: "creative",
  adventure: "adventure",
  spectator: "spectator",
});

const LOG_INFO_PREFIX_RE = /^\[\d{2}:\d{2}:\d{2}(?:\.\d+)?\s*(?:INFO\]|\]\s*\[[^\]]*\/INFO\](?:\s*\[[^\]]*\])?):\s*(.*)$/;

function parseServerProperties(text) {
  const result = {
    difficulty: null,
    mode: null,
    maxPlayers: null,
    whitelistEnabled: null,
    motd: null,
  };
  if (typeof text !== "string") return result;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#") || line.startsWith("!")) continue;
    const eqIdx = line.indexOf("=");
    const colonIdx = line.indexOf(":");
    let sepIdx = -1;
    if (eqIdx !== -1 && colonIdx !== -1) sepIdx = Math.min(eqIdx, colonIdx);
    else sepIdx = eqIdx !== -1 ? eqIdx : colonIdx;
    if (sepIdx <= 0) continue;
    const key = line.slice(0, sepIdx).trim().toLowerCase();
    const val = line.slice(sepIdx + 1).trim();
    if (key === "difficulty") {
      const normalized = DIFFICULTY_MAP[val.toLowerCase()];
      if (normalized) result.difficulty = normalized;
    } else if (key === "gamemode") {
      const normalized = GAMEMODE_MAP[val.toLowerCase()];
      if (normalized) result.mode = normalized;
    } else if (key === "max-players") {
      if (/^\d+$/.test(val) && Number(val) > 0) result.maxPlayers = val;
    } else if (key === "motd") {
      const unescaped = val.replace(/\\(?:u([0-9a-fA-F]{4})|(.))/g, (_m, hex, ch) =>
        hex ? String.fromCharCode(parseInt(hex, 16)) : ch === "n" ? "\n" : ch);
      result.motd = stripFormattingCodes(unescaped).slice(0, 300);
    } else if (key === "white-list") {
      const lower = val.toLowerCase();
      if (lower === "true") result.whitelistEnabled = true;
      else if (lower === "false") result.whitelistEnabled = false;
    }
  }
  return result;
}

function parsePlayerListJson(text) {
  if (typeof text !== "string" || !text.trim()) return null;
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (_err) {
    return null;
  }
  if (!Array.isArray(parsed)) return null;
  const names = new Set();
  const uuids = new Set();
  const keys = new Set();
  const displayByKey = new Map();
  for (const entry of parsed) {
    if (!entry || typeof entry !== "object") continue;
    const rawName = typeof entry.name === "string" ? entry.name.trim() : "";
    const normUuid = normalizePlayerId(entry.uuid);
    if (!rawName && !normUuid) continue;
    if (rawName) names.add(rawName.toLowerCase());
    if (normUuid) uuids.add(normUuid);
    const key = normUuid ? `id:${normUuid}` : `name:${rawName.toLowerCase()}`;
    keys.add(key);
    if (rawName && !displayByKey.has(key)) displayByKey.set(key, rawName);
  }
  const list = Array.from(displayByKey.values()).sort((a, b) => a.localeCompare(b, undefined, { sensitivity: "base" }));
  return { count: keys.size, names, uuids, list };
}

function parseLiveLogLine(line) {
  const clean = String(line || "")
    .replace(/\u001b\[[0-9;]*[A-Za-z]/g, "")
    .trim();
  if (!clean || /Chat Thread/i.test(clean)) return null;
  const prefixMatch = clean.match(LOG_INFO_PREFIX_RE);
  if (!prefixMatch) return null;
  const msg = prefixMatch[1].trim();
  if (!msg) return null;

  if (/^Starting minecraft server version\b/i.test(msg) || /^Stopping (?:the )?server\b/i.test(msg)) {
    return { type: "reset" };
  }

  const opMatch = msg.match(/^\[([A-Za-z0-9_@]{1,32}):\s*(.+)\]$/);
  const body = opMatch ? opMatch[2].trim() : msg;

  const diffMatch = body.match(/^The difficulty has been set to (Peaceful|Easy|Normal|Hard)$/i);
  if (diffMatch) {
    return { type: "difficulty", value: diffMatch[1].toLowerCase() };
  }

  const modeMatch = body.match(/^The default game mode is now (Survival|Creative|Adventure|Spectator)(?:\s+Mode)?$/i);
  if (modeMatch) {
    return { type: "mode", value: modeMatch[1].toLowerCase() };
  }

  return null;
}

function cleanLogLine(line) {
  return String(line)
    .replace(/\u001b\[[0-9;]*[A-Za-z]/g, "")
    .replace(/\b\d{1,3}(?:\.\d{1,3}){3}(?::\d+)?\b/g, "x.x.x.x")
    .replace(/\s+$/, "")
    .slice(0, 300);
}

// Work out which startup stage the Minecraft container is in from its console output.
function parseStartupLog(text) {
  const lines = String(text || "")
    .split(/\r?\n/)
    .map(cleanLogLine)
    .filter((l) => l.trim());
  const state = { phase: "unknown", version: null, percent: null, detail: null, error: null, failed: false };

  for (const line of lines) {
    let m;
    const phaseLine = /\[pockets\] Using Minecraft|Done \([\d.,]+s\)!|Preparing (level|spawn area)|Starting (the Minecraft server|net\.minecraft|minecraft server version)|download|installing minecraft/i;
    // An error only counts as a failed start until later output shows the server moved on.
    if (phaseLine.test(line)) state.failed = false;
    if ((m = line.match(/\[pockets\] Using Minecraft VERSION=(\S+)/))) {
      state.phase = "preparing";
      state.version = m[1];
      state.percent = null;
      state.detail = null;
      state.error = null;
    } else if (/Done \([\d.,]+s\)!/.test(line)) {
      state.phase = "online";
      state.percent = null;
      state.detail = null;
      state.error = null;
    } else if (/Stopping (the )?server/i.test(line)) {
      state.phase = "stopping";
      state.percent = null;
      state.detail = null;
    } else if (/Preparing (level|spawn area)/i.test(line)) {
      const wasWorld = state.phase === "world";
      state.phase = "world";
      m = line.match(/(\d{1,3})%/);
      state.percent = m ? Math.min(100, Number(m[1])) : wasWorld ? state.percent : null;
      state.detail = null;
    } else if (/Starting the Minecraft server|Starting net\.minecraft|Starting minecraft server version/i.test(line)) {
      if (state.phase !== "world") {
        state.phase = "starting";
        state.percent = null;
        state.detail = null;
      }
    } else if (
      /download|reinstalling minecraft|installing minecraft/i.test(line) &&
      state.phase !== "world" &&
      state.phase !== "online"
    ) {
      state.phase = "downloading";
      m = line.match(/(\d{1,3}(?:\.\d+)?)\s?%/);
      state.percent = m ? Math.min(100, Math.round(Number(m[1]))) : null;
      state.detail = line.replace(/^.*?\]\s*/, "").replace(/^\d{2}:\d{2}:\d{2}\.\d+\s+\w+\s*:\s*/, "").slice(0, 160);
    } else if (/Resolving type/i.test(line) && state.phase === "unknown") {
      state.phase = "preparing";
    }

    if (/\[ERROR\]|\bERROR\s*:|Exception in thread|Failed to (install|start|download)/.test(line) && state.phase !== "online") {
      state.error = line.replace(/^.*?\]\s*/, "").slice(0, 200);
      state.failed = true;
    }
  }

  return { ...state, lines };
}

const DEFAULT_MOTD = "A Minecraft Server powered by Pockets";
const MAX_MOTD_LINE_LENGTH = 120;

// Shared with the inline dashboard script. Only a standalone stock message is a subtitle.
function motdFields(motd) {
  const lines = String(motd || "").split(/\r\n?|\n/).map(line => line.trim()).filter(Boolean);
  const stock = lines.length === 1 && /^A Minecraft Server(?: powered by Pockets)?$/i.test(lines[0]);
  return {
    title: stock || !lines.length ? "Minecraft Java Server" : lines[0],
    subtitle: stock ? lines[0] : lines.slice(1).join(" "),
  };
}

function normalizeMotdInput(raw) {
  if (typeof raw !== "string") {
    throw new Error("Expected a message of the day string.");
  }
  const cleaned = raw.replace(/\r\n?/g, "\n").replace(/[\x00-\x08\x0b-\x1f\x7f]/g, "");
  const lines = cleaned.split("\n").map((line) => line.trim()).filter(Boolean);
  if (lines.length > 2) {
    throw new Error("Message of the day can have at most two lines.");
  }
  for (const line of lines) {
    if (line.length > MAX_MOTD_LINE_LENGTH) {
      throw new Error(`Each line can be at most ${MAX_MOTD_LINE_LENGTH} characters.`);
    }
  }
  return lines.join("\n");
}

const MAX_PLAYER_MESSAGE_LENGTH = 256;
function normalizePlayerMessageInput(payload) {
  const body = payload && typeof payload === "object" ? payload : {};
  if (typeof body.message !== "string") {
    throw new Error("Enter a message to send.");
  }
  const message = body.message
    .replace(/[\r\n\t]+/g, " ")
    .replace(/[\x00-\x1f\x7f]/g, "")
    .trim();
  if (!message) {
    throw new Error("Enter a message to send.");
  }
  if (message.length > MAX_PLAYER_MESSAGE_LENGTH) {
    throw new Error(`Messages can be at most ${MAX_PLAYER_MESSAGE_LENGTH} characters.`);
  }
  const target = body.target === undefined || body.target === null ? "" : String(body.target).trim();
  if (target && !PLAYER_NAME_RE.test(target)) {
    throw new Error("Minecraft usernames must be 1–16 letters, numbers, or underscores.");
  }
  const style =
    body.style === undefined || body.style === null || body.style === ""
      ? "chat"
      : String(body.style).trim().toLowerCase();
  if (style !== "chat" && style !== "banner") {
    throw new Error("Message style must be chat or banner.");
  }
  return { message, target, style };
}

function buildPlayerMessageCommands({ message, target, style }) {
  const selector = target || "@a";
  const chatPayload = target
    ? JSON.stringify([
        { text: "[Server → you] ", color: "gray", italic: true },
        { text: message, color: "gray", italic: true },
      ])
    : JSON.stringify([
        { text: "[Server] ", color: "gold" },
        { text: message, color: "white" },
      ]);
  const commands = [`tellraw ${selector} ${chatPayload}`];
  if (style === "banner") {
    commands.push(`title ${selector} subtitle ${JSON.stringify({ text: message, color: "white" })}`);
    commands.push(`title ${selector} title ${JSON.stringify({ text: "Server", color: "gold" })}`);
  }
  return commands;
}

// Plain-language next step for common startup failures. The raw line is always shown next to it.
function explainStartupError(error) {
  const text = String(error || "");
  if (!text) return null;
  if (/OutOfMemory|heap space|Could not reserve enough space/i.test(text)) {
    return "The server ran out of memory. Check MEMORY in Pockets Runtime variables. It must stay at least 1 GB below the 4 GB limit.";
  }
  if (/No space left/i.test(text)) return "The disk is full. Free up some space, then restart in Pockets.";
  if (/UnsupportedClassVersion/i.test(text)) {
    return "This Minecraft version needs a different Java version. Choose another version in Pockets Runtime variables.";
  }
  if (/Failed to (download|install)|UnknownHost/i.test(text)) {
    return "Minecraft could not be downloaded or installed. Check the internet connection, and TYPE and VERSION in Pockets Runtime variables.";
  }
  return "The server could not start. Fix the problem below, then restart in Pockets.";
}

function parseCookies(req) {
  const out = {};
  const header = String(req.headers.cookie || "");
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx < 1) continue;
    const key = part.slice(0, idx).trim();
    const value = part.slice(idx + 1).trim();
    if (key && !(key in out)) out[key] = value;
  }
  return out;
}

function safeEqual(a, b) {
  const ha = crypto.createHash("sha256").update(String(a)).digest();
  const hb = crypto.createHash("sha256").update(String(b)).digest();
  return crypto.timingSafeEqual(ha, hb);
}

function isHttpsRequest(req) {
  const proto = String(req.headers["x-forwarded-proto"] || "").split(",")[0].trim().toLowerCase();
  return proto === "https" || Boolean(req.socket && req.socket.encrypted);
}

function readSmallBody(req, limit) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(new Error("Request body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

// Stateless signed session: "<expiresMs>.<hmac>". Changing DASHBOARD_PASSWORD
// invalidates every existing session.
function createSessionAuth(password) {
  const secret = String(password || "");
  const failures = [];

  function sign(expires) {
    return crypto.createHmac("sha256", secret).update(`mc-dashboard-session:${expires}`).digest("base64url");
  }

  return {
    configured: secret.length > 0,
    issue() {
      const expires = Date.now() + SESSION_TTL_MS;
      return `${expires}.${sign(expires)}`;
    },
    isUnlocked(req) {
      if (!secret) return false;
      const token = parseCookies(req)[SESSION_COOKIE];
      if (!token) return false;
      const dot = token.indexOf(".");
      if (dot < 1) return false;
      const expires = Number(token.slice(0, dot));
      if (!Number.isFinite(expires) || expires < Date.now()) return false;
      return safeEqual(token.slice(dot + 1), sign(expires));
    },
    isRateLimited() {
      const cutoff = Date.now() - UNLOCK_WINDOW_MS;
      while (failures.length && failures[0] < cutoff) failures.shift();
      return failures.length >= UNLOCK_MAX_FAILURES;
    },
    check(candidate) {
      if (!secret) return false;
      const ok = safeEqual(candidate, secret);
      if (!ok) failures.push(Date.now());
      return ok;
    },
  };
}

function isSameOriginWrite(req) {
  const secFetchSite = String(req.headers["sec-fetch-site"] || "").toLowerCase();
  if (secFetchSite && secFetchSite !== "same-origin" && secFetchSite !== "none") {
    return false;
  }

  const origin = req.headers.origin;
  if (origin) {
    try {
      const originHost = new URL(origin).host.toLowerCase();
      const requestHost = getRequestHost(req).toLowerCase();
      if (!requestHost || originHost !== requestHost) {
        return false;
      }
    } catch (_err) {
      return false;
    }
  }

  return true;
}

function sendCompressed(req, res, statusCode, contentType, body) {
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(body, "utf8");
  const accept = String(req.headers["accept-encoding"] || "");
  const headers = {
    "Content-Type": contentType,
    "Cache-Control": "no-cache",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    Vary: "Accept-Encoding",
  };

  if (buf.length >= 512 && accept.includes("br")) {
    const encoded = zlib.brotliCompressSync(buf);
    res.writeHead(statusCode, { ...headers, "Content-Encoding": "br", "Content-Length": encoded.length });
    res.end(req.method === "HEAD" ? undefined : encoded);
    return;
  }

  if (buf.length >= 512 && accept.includes("gzip")) {
    const encoded = zlib.gzipSync(buf);
    res.writeHead(statusCode, { ...headers, "Content-Encoding": "gzip", "Content-Length": encoded.length });
    res.end(req.method === "HEAD" ? undefined : encoded);
    return;
  }

  res.writeHead(statusCode, { ...headers, "Content-Length": buf.length });
  res.end(req.method === "HEAD" ? undefined : buf);
}

function renderSetupSection(config) {
  if (config.eulaAccepted) return "";

  const opsState = config.opsCount > 0 ? `Configured (${config.opsCount})` : "Your username, for admin commands in the game";
  const whitelistState = config.whitelistCount > 0
    ? `Enabled (${config.whitelistCount})`
    : "Who can join. Recommended before sharing publicly";
  const playitState = config.playitConfigured ? "Key set. Starts after setup" : "Lets friends outside your network join";
  const options = [
    ["OPS", opsState, config.opsCount > 0],
    ["WHITELIST", whitelistState, config.whitelistCount > 0],
    ["PLAYIT_SECRET_KEY", playitState, config.playitConfigured],
    ["TYPE", "VANILLA, PAPER, FABRIC and others (defaults to VANILLA)", false],
    ["VERSION", "Minecraft version, or a list to switch between (defaults to LATEST)", false],
    ["MEMORY", "Defaults to 2G", false],
    ["MOTD", 'Message in the multiplayer server list (defaults to "A Minecraft Server powered by Pockets")', false],
  ];

  return `
    <section class="card setup-card">
      <div class="card-head">
        <h2 class="card-title">Accept the Minecraft EULA to start</h2>
      </div>
      <ol class="steps">
        <li>In Pockets, open <strong>Runtime variables</strong> for this Pocket.</li>
        <li>Set <code>EULA</code> to <code>TRUE</code> to accept the <a href="https://aka.ms/MinecraftEULA" target="_blank" rel="noopener noreferrer">Minecraft EULA</a>.</li>
        <li>Restart this Pocket. The first start downloads Minecraft and creates your world, usually in 30–90 seconds.</li>
      </ol>
      <p class="hint" role="status">This page updates by itself when the server starts.</p>
      <details class="tunnel-details setup-options">
        <summary>Optional settings you can add at the same time</summary>
        <div class="checklist">
          ${options.map(([key, text, set]) => `<div class="check-item${set ? " ok" : ""}">
            <span class="check-key"><code>${key}</code></span>
            <span class="check-val">${escapeHtml(text)}</span>
          </div>`).join("\n          ")}
        </div>
      </details>
    </section>`;
}

function extractHostnameAndPort(hostStr) {
  const s = String(hostStr || "").trim();
  if (!s) return { hostname: "", port: "" };
  if (s.startsWith("[")) {
    const end = s.indexOf("]");
    if (end > 0) {
      const hostname = s.slice(1, end).toLowerCase();
      const rest = s.slice(end + 1);
      const port = rest.startsWith(":") ? rest.slice(1) : "";
      return { hostname, port };
    }
  }
  const lastColon = s.lastIndexOf(":");
  if (lastColon > 0 && s.indexOf(":") === lastColon) {
    return { hostname: s.slice(0, lastColon).toLowerCase(), port: s.slice(lastColon + 1) };
  }
  return { hostname: s.toLowerCase(), port: "" };
}

function classifyHost(hostStr) {
  const { hostname } = extractHostnameAndPort(hostStr);
  if (!hostname || hostname === "localhost" || hostname.endsWith(".localhost") ||
      (hostname.startsWith("127.") && net.isIPv4(hostname)) || hostname === "0.0.0.0" || hostname === "::" || hostname === "::1") {
    return "device";
  }
  if (
    hostname.endsWith(".local") ||
    /^192\.168\.\d{1,3}\.\d{1,3}$/.test(hostname) ||
    /^10\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(hostname) ||
    /^172\.(1[6-9]|2\d|3[0-1])\.\d{1,3}\.\d{1,3}$/.test(hostname)
  ) {
    return "lan";
  }
  return "other";
}

// Only direct LAN and loopback connections share the dashboard port with Minecraft.
function directJoinHost(host) {
  const { hostname, port } = extractHostnameAndPort(host);
  if (!port || hostname.endsWith(".localhost") || hostname === "0.0.0.0" || hostname === "::") return "";
  return classifyHost(host) === "other" ? "" : host;
}

function normalizeLanAddress(raw, fallbackPort = "") {
  let s = String(raw ?? "").trim();
  if (!s) return "";
  s = s.replace(/^https?:\/\//i, "");
  const slashIdx = s.search(/[/?#]/);
  if (slashIdx !== -1) s = s.slice(0, slashIdx);
  s = s.trim();
  if (!s) return "";
  if (s.length > 120 || /[\s<>"'`\\]/.test(s)) {
    throw new Error("Enter a valid LAN IP or hostname (for example 192.168.1.42:18806).");
  }
  const { hostname, port } = extractHostnameAndPort(s);
  if (!hostname || !/^[a-z0-9._:-]+$/.test(hostname)) {
    throw new Error("Enter a valid LAN IP or hostname (for example 192.168.1.42:18806).");
  }
  if (classifyHost(s) === "device") {
    throw new Error("This address only works on this device. Paste the LAN address from Pockets instead.");
  }
  if (port && (!/^\d{1,5}$/.test(port) || Number(port) < 1 || Number(port) > 65535)) {
    throw new Error("Port must be a number between 1 and 65535.");
  }
  if (!port && fallbackPort && /^\d{1,5}$/.test(String(fallbackPort))) {
    const formattedHost = hostname.includes(":") ? `[${hostname}]` : hostname;
    return `${formattedHost}:${fallbackPort}`;
  }
  return s;
}

function renderAddress(address, isPublic, note = "") {
  const label = isPublic ? "Public address · playit.gg"
    : classifyHost(address) === "device" ? "This device" : "Same network · LAN";
  return `
      <div class="connect-box${isPublic ? " highlight" : ""}">
        <div class="label">${label}</div>
        <div class="address-row">
          <div id="${isPublic ? "playit-address" : "server-address"}" class="addr">${escapeHtml(address)}</div>
          <button id="${isPublic ? "copy-playit-btn" : "copy-btn"}" class="copy-btn${isPublic ? " primary" : ""}" type="button" aria-label="Copy ${isPublic ? "public" : "local"} address">
            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">
              <rect x="8" y="8" width="13" height="13" rx="2"/>
              <path d="M15 5V4a2 2 0 0 0-2-2H4a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h1"/>
            </svg>
            <span aria-live="polite">Copy</span>
          </button>
        </div>
        ${note ? `<p class="addr-note">${note}</p>` : ""}
      </div>`;
}

function renderLanSection(lanAddress, currentHost) {
  const sameAsCurrent = Boolean(
    lanAddress && currentHost && lanAddress.toLowerCase() === String(currentHost).trim().toLowerCase()
  );
  const hostKind = classifyHost(currentHost);
  if (sameAsCurrent || (hostKind === "lan" && !lanAddress)) {
    return "";
  }
  const hasLan = Boolean(lanAddress);
  return `
      <div id="lan-section" class="lan-section">
        <div id="lan-box" class="connect-box"${hasLan ? "" : " hidden"}>
          <div class="connect-box-head">
            <div class="label">Home network · LAN</div>
            <button id="lan-edit-btn" class="link-btn admin-only" type="button">Edit</button>
          </div>
          <div class="address-row">
            <div id="lan-address" class="addr">${escapeHtml(lanAddress)}</div>
            <button id="copy-lan-btn" class="copy-btn" type="button" aria-label="Copy LAN address">
              <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">
                <rect x="8" y="8" width="13" height="13" rx="2"/>
                <path d="M15 5V4a2 2 0 0 0-2-2H4a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h1"/>
              </svg>
              <span aria-live="polite">Copy</span>
            </button>
          </div>
          <p class="addr-note">For phones, consoles and PCs on the same Wi-Fi or home network.</p>
        </div>
        <div class="lan-empty locked-only"${hasLan ? " hidden" : ""}>
          <p class="addr-note">No home Wi-Fi address saved yet. Turn on LAN sharing in Pockets, then paste the address it shows here so friends on your Wi-Fi can join.</p>
          <button id="lan-unlock-hint" class="link-btn" type="button">Unlock to add one</button>
        </div>
        <button id="lan-add-btn" class="link-btn admin-only" type="button" hidden>+ Add LAN address for Wi-Fi play</button>
        <form id="lan-edit-form" class="lan-edit-form admin-only"${hasLan ? " hidden" : ""}>
          <div class="field">
            <label class="label" for="lan-address-input">Home network · LAN address</label>
            <input id="lan-address-input" type="text" value="${escapeHtml(lanAddress)}" placeholder="Paste from Pockets (e.g. 192.168.1.42:18806)" maxlength="120">
            <p class="hint" style="margin:0;">Turn on LAN sharing in Pockets and paste the address here (<code>http://</code> is stripped automatically).</p>
          </div>
          <div id="lan-notice" class="inline-notice" role="status"></div>
          <div class="actions">
            <button id="lan-save-btn" class="primary" type="submit">Save</button>
            <button id="lan-clear-btn" type="button"${hasLan ? "" : " hidden"}>Remove</button>
            <button id="lan-cancel-btn" type="button">Cancel</button>
          </div>
        </form>
      </div>`;
}

function renderPlayitSection(config) {
  if (!config.playitConfigured) {
    return `
      <div class="playit-setup" id="playit-card">
        <strong>Invite friends outside your network with playit.gg</strong>
        <ol class="steps">
          <li>Sign in at <a href="https://playit.gg/account/agents" target="_blank" rel="noopener noreferrer">playit.gg</a>. Under <strong>Agents</strong>, create a <strong>Docker</strong> agent and copy its secret key.</li>
          <li>Add a <strong>Minecraft Java</strong> tunnel to that agent. Set the local address to <code>127.0.0.1:25565</code>.</li>
          <li>In Pockets → <strong>Runtime variables</strong>, paste the key into <code>PLAYIT_SECRET_KEY</code>. To show a copy button here, set <code>PLAYIT_ADDRESS</code> to the tunnel’s public address.</li>
          <li>To limit access, set <code>WHITELIST</code> to your players’ Minecraft usernames, separated by commas.</li>
          <li>Click <strong>Restart</strong> or <strong>Update</strong> in Pockets, then share the public address with friends.</li>
        </ol>
      </div>`;
  }

  const whitelistEnabled = typeof config.whitelistEnabled === "boolean"
    ? config.whitelistEnabled
    : config.whitelistCount > 0;
  const whitelistText = whitelistEnabled
    ? `Whitelist enabled (${config.whitelistCount} player${config.whitelistCount === 1 ? "" : "s"})`
    : "Anyone with the public address can join.";

  return `
      <div id="playit-card">
        <p class="tunnel-paused-note" role="status">Public access is paused. Resume it to let friends join through playit.gg.</p>
        ${config.playitAddress ? renderAddress(config.playitAddress, true, "For players outside your home network, through playit.gg.") : `
        <div class="notice">
          Add <code>PLAYIT_ADDRESS</code> in Pockets <strong>Runtime variables</strong> to show your public join address.
        </div>`}
        <div class="tunnel-footer">
          <p id="tunnel-whitelist-note" class="whitelist-note${whitelistEnabled ? "" : " warn"}">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">
              <path d="M12 2 3.5 5.5V12c0 4 4 8 8.5 10 4.5-2 8.5-6 8.5-10V5.5Z"/>
              <path id="tunnel-whitelist-icon-path" d="${whitelistEnabled ? "m8 12 3 3 5-6" : "M12 7v6m0 2v2"}"/>
            </svg>
            <span id="tunnel-whitelist-text">${whitelistText}</span>
            <button id="tunnel-whitelist-btn" type="button"${whitelistEnabled ? " hidden" : ""}>Turn on whitelist</button>
          </p>
          <details class="tunnel-details">
            <summary>Tunnel details</summary>
            <dl>
              <div><dt>Tunnel route</dt><dd><code>127.0.0.1:25565 → mc:25565</code></dd></div>
              <div><dt>Agent secret</dt><dd>Configured</dd></div>
            </dl>
          </details>
        </div>
      </div>`;
}

function renderDashboardHtml(config, initialHost, auth = {}) {
  const passwordConfigured = Boolean(auth.passwordConfigured);
  const unlocked = passwordConfigured && Boolean(auth.unlocked);
  const bodyClass = [unlocked ? "" : "locked", config.eulaAccepted ? "" : "setup show-lock"].filter(Boolean).join(" ");
  const maxUploadBytes = Number(auth.maxUploadBytes) || DEFAULT_MAX_UPLOAD_BYTES;
  const maxUploadLabel = maxUploadBytes >= 1024 ** 3 ? `${Math.round((maxUploadBytes / 1024 ** 3) * 10) / 10} GB` : `${Math.round(maxUploadBytes / 1024 ** 2)} MB`;
  const defaultLevel = config.level || "world";
  const fallbackOptions = config.versionOptions || [config.version || "LATEST"];
  const versionState = auth.versionState || {
    options: fallbackOptions,
    selected: fallbackOptions[0],
    selectedVersion: fallbackOptions[0],
    selectedLevel: defaultLevel,
    running: null,
    runningLevel: defaultLevel,
    canRestart: false,
  };
  const versionOptions = Array.isArray(versionState.options) && versionState.options.length
    ? versionState.options
    : fallbackOptions;
  const selectedVersion = versionState.selectedVersion || versionState.selected || versionOptions[0];
  const displayNewWorldVersion = auth.effectiveVersion || selectedVersion;
  const noWorld = Boolean(versionState.noWorld);
  const selectedLevel = noWorld ? "None" : versionState.selectedLevel || defaultLevel;
  const noWorldBannerText = noWorld ? `Paused on Minecraft ${displayNewWorldVersion}. Choose a world or create a new one to start.` : "";
  const newWorldVersionOptionsHtml = versionOptions
    .map((ver) => `<option value="${escapeHtml(ver)}"${ver === selectedVersion ? " selected" : ""}>${escapeHtml(ver)}</option>`)
    .join("");
  const versionPickerHtml = versionOptions.length > 1
    ? `<div class="version-picker admin-only">
        <div id="version-chips" class="version-chips" role="group" aria-label="Play on Minecraft version">
          <span class="label">Play on</span>
          <button type="button" class="chip" data-version="" aria-pressed="true">Auto</button>
          ${versionOptions.map((ver) => `<button type="button" class="chip" data-version="${escapeHtml(ver)}" aria-pressed="false">${escapeHtml(ver)}</button>`).join("")}
        </div>
        <p id="version-hint" class="hint" role="status">Auto uses each world's saved version when available.</p>
      </div>`
    : `<p class="hint admin-only">For more versions, set <code>VERSION</code> in Pockets to a list like <code>latest,1.21.5</code>.</p>`;
  const lockIcon = `<span class="lock-icon" aria-hidden="true"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><rect x="4" y="11" width="16" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/></svg></span>`;
  const lockBoxHtml = passwordConfigured
    ? `
        <div id="admin-lock" class="lock-box${unlocked ? " unlocked" : ""}">
          ${lockIcon}
          <form id="admin-unlock-form" class="lock-locked" autocomplete="off">
            <label for="admin-password" class="hint"><strong>Unlock to manage this server.</strong> Find the password in Pockets under <strong>Runtime variables</strong>, <code>DASHBOARD_PASSWORD</code>.</label>
            <div class="lock-controls">
              <input id="admin-password" type="password" placeholder="Dashboard password" aria-label="Dashboard password" autocomplete="current-password" required>
              <button id="admin-unlock-btn" class="primary" type="submit">Unlock</button>
            </div>
          </form>
          <div id="admin-notice" class="inline-notice" role="status"></div>
        </div>`
    : `
        <div id="admin-lock" class="lock-box">
          ${lockIcon}
          <div class="lock-text">
            <div class="label">Changes disabled</div>
            <div class="hint" style="margin:0;">Set <code>DASHBOARD_PASSWORD</code> in Pockets <strong>Runtime variables</strong> and restart to manage this server from here.</div>
          </div>
        </div>`;
  const currentHost = directJoinHost(initialHost);
  const currentHostKind = currentHost ? classifyHost(currentHost) : "";
  const localTabLabel = currentHostKind === "device" ? "This device" : "Same network";
  const localNote = currentHostKind === "device"
    ? "Only works on the computer running Pockets."
    : "For devices on the same network as this server.";
  const lanSectionHtml = renderLanSection(auth.lanAddress || "", currentHost);
  const safeType = escapeHtml(config.type);
  const safeVersion = escapeHtml(config.version || "LATEST");
  const safeMemory = escapeHtml(config.memory);
  const safeMaxPlayers = escapeHtml(config.maxPlayers);
  const modeOptionsHtml = ["survival", "creative", "adventure", "spectator"]
    .map((m) => `<option value="${m}"${String(config.mode).toLowerCase() === m ? " selected" : ""}>${m}</option>`)
    .join("");
  const difficultyOptionsHtml = ["peaceful", "easy", "normal", "hard"]
    .map((d) => `<option value="${d}"${String(config.difficulty).toLowerCase() === d ? " selected" : ""}>${d}</option>`)
    .join("");
  const modeTitleAttr = config.modeOverridden && config.defaultMode
    ? ` title="${escapeHtml(`Changed in-game (resets to ${config.defaultMode} on restart)`)}"`
    : "";
  const difficultyTitleAttr = config.difficultyOverridden && config.defaultDifficulty
    ? ` title="${escapeHtml(`Changed in-game (resets to ${config.defaultDifficulty} on restart)`)}"`
    : "";
  const whitelistEnabled = typeof config.whitelistEnabled === "boolean"
    ? config.whitelistEnabled
    : config.whitelistCount > 0;
  const initialAccess = unlocked && auth.access ? auth.access : null;
  const renderInitialChips = (names, kind, emptyText) => {
    if (!Array.isArray(names) || names.length === 0) {
      return `<span class="player-chips-empty">${escapeHtml(emptyText)}</span>`;
    }
    return names
      .map((name) => `<span class="player-chip"><span>${escapeHtml(name)}</span><button type="button" data-access-remove="${kind}" data-player="${escapeHtml(name)}" aria-label="Remove ${escapeHtml(name)}">×</button></span>`)
      .join("");
  };

  const initialStatus = !config.eulaAccepted || noWorld ? "warn" : "starting";
  const initialStatusText = !config.eulaAccepted ? "Setup needed" : noWorld ? "Select a world" : "Checking...";
  const header = motdFields(config.eulaAccepted ? config.motd : "");
  const initialMotd = !config.eulaAccepted
    ? "Accept the Minecraft EULA in Pockets to start the server."
    : noWorld
      ? `Server paused on Minecraft ${selectedVersion} — select a compatible world or create a new one below to start.`
      : header.subtitle;
  const configuredMotd = typeof config.configuredMotd === "string"
    ? config.configuredMotd
    : String(config.motd || "");
  const motdPendingRestart = Boolean(config.motdPendingRestart);
  const penIcon = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 20h9"/><path d="M16.5 3.5a2.12 2.12 0 1 1 3 3L7 19l-4 1 1-4Z"/></svg>`;

  const setupSectionHtml = renderSetupSection(config);
  const playitPaused = Boolean(auth.playitPaused);
  const tunnelBadge = !config.playitConfigured
    ? '<span class="badge neutral">Local only</span>'
    : config.eulaAccepted
      ? `<div class="tunnel-control">
              <span id="tunnel-status" class="tunnel-status ${playitPaused ? "warn" : "online"}" role="status"><span class="dot"></span><span id="tunnel-status-text">${playitPaused ? "Public access paused" : "Public access on"}</span></span>
              <button id="tunnel-toggle-btn" type="button" data-paused="${playitPaused ? "true" : "false"}" aria-label="${playitPaused ? "Resume" : "Pause"} public access">${playitPaused ? "Resume" : "Pause"}</button>
            </div>`
      : '<span class="badge warn">Waiting for EULA</span>';

  // Keep the header available for live LAN edits and tunnel changes, even when it starts empty.
  const savedLan = String(auth.lanAddress || "");
  const heroChoice = config.playitConfigured && config.playitAddress && !playitPaused
    ? "public"
    : savedLan ? "lan" : currentHost ? "local" : "";
  const heroAddress = heroChoice === "public" ? config.playitAddress : heroChoice === "lan" ? savedLan : currentHost;
  const heroLabels = { public: "Join address · Public", lan: "Join address · Home Wi-Fi", local: `Join address · ${localTabLabel}` };
  const copyIcon = `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><rect x="8" y="8" width="13" height="13" rx="2"/><path d="M15 5V4a2 2 0 0 0-2-2H4a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h1"/></svg>`;
  const heroJoinHtml = `
        <div class="hero-addrs"${heroAddress ? "" : " hidden"}>
        <div class="hero-join" id="hero-join" data-local-label="${escapeHtml(localTabLabel)}" data-local-kind="${currentHostKind}">
          <div class="hero-join-text">
            <div class="label" id="hero-address-label">${escapeHtml(heroLabels[heroChoice] || "")}</div>
            <span class="addr" id="hero-address">${escapeHtml(heroAddress)}</span>
          </div>
          <button id="hero-copy-btn" class="copy-btn" type="button" aria-label="Copy join address">${copyIcon}<span aria-live="polite">Copy</span></button>
        </div>
        <div class="hero-join" id="hero-lan"${heroChoice === "public" && savedLan ? "" : " hidden"}>
          <div class="hero-join-text">
            <div class="label">Home Wi-Fi</div>
            <span class="addr" id="hero-lan-address">${escapeHtml(savedLan)}</span>
          </div>
          <button id="hero-lan-copy-btn" class="copy-btn" type="button" aria-label="Copy home Wi-Fi address">${copyIcon}<span aria-live="polite">Copy</span></button>
        </div>
        </div>`;

  const addrTabs = [{ key: "public", label: "Public", html: renderPlayitSection(config) }];
  if (lanSectionHtml) addrTabs.push({ key: "lan", label: "Home Wi-Fi", html: lanSectionHtml });
  if (currentHost) addrTabs.push({ key: "local", label: localTabLabel, html: renderAddress(currentHost, false, localNote) });
  const selectedAddrTab = heroChoice === "lan" && !lanSectionHtml ? "local"
    : heroChoice || (config.playitConfigured ? "public" : "lan");
  const joinCardHtml = `<section class="card${config.playitConfigured && config.eulaAccepted && playitPaused ? " tunnel-paused" : ""}" id="join-card">
          <div class="card-head">
            <h2 class="card-title">Join server</h2>
            ${tunnelBadge}
          </div>
          <div id="tunnel-notice" class="inline-notice" role="alert"></div>
          <div class="addr-tabs" role="tablist" aria-label="Join addresses">
            ${addrTabs.map((t) => `<button type="button" role="tab" class="addr-tab" id="addr-tab-${t.key}" data-addr-tab="${t.key}" aria-controls="addr-panel-${t.key}" aria-selected="${t.key === selectedAddrTab}" tabindex="${t.key === selectedAddrTab ? 0 : -1}">${escapeHtml(t.label)}</button>`).join("")}
          </div>
          ${addrTabs.map((t) => `<div class="addr-panel" id="addr-panel-${t.key}" role="tabpanel" aria-labelledby="addr-tab-${t.key}"${t.key === selectedAddrTab ? "" : " hidden"}>${t.html}
          </div>`).join("\n          ")}
          <p class="hint join-hint">${config.eulaAccepted
            ? "In Java Edition, go to <strong>Multiplayer → Add Server</strong> and paste an address."
            : "Set <code>EULA=TRUE</code> in Pockets and restart before joining."}</p>
        </section>`;



  const playersSectionHtml = config.eulaAccepted ? `
    <section class="card" id="players-card">
      <div class="card-head">
        <h2 class="card-title">Who&#39;s online</h2>
        <span id="players-count" class="badge neutral">— / ${escapeHtml(config.maxPlayers)}</span>
      </div>
      <div id="players-notice" class="inline-notice" role="status"></div>
      <div id="players-list" class="player-grid"></div>
      <div class="empty-state" id="player-state">
        ${CAMPFIRE_SVG}
        <p id="players-empty" class="hint">Waiting for server status…</p>
        <p id="players-last-seen" class="hint last-seen" hidden></p>
        <button id="players-invite-btn" class="copy-btn invite-btn" type="button" hidden><span aria-live="polite"></span></button>
      </div>
      <form id="player-message-form" class="player-message-form admin-only" autocomplete="off" hidden>
        <div class="player-msg-controls">
          <select id="player-msg-target" class="setting-select" aria-label="Message recipient">
            <option value="">To: Everyone</option>
          </select>
          <div class="msg-style-group" role="group" aria-label="Message style">
            <button type="button" class="msg-style-btn" data-msg-style="chat" aria-pressed="true" title="Send to in-game chat">Chat</button>
            <button type="button" class="msg-style-btn" data-msg-style="banner" aria-pressed="false" title="Show on screen and in chat">Banner</button>
          </div>
        </div>
        <div class="inline-add-form">
          <input id="player-msg-input" type="text" maxlength="${MAX_PLAYER_MESSAGE_LENGTH}" placeholder="Message everyone in chat…" aria-label="Message to send to players" required>
          <button id="player-msg-btn" type="submit">Send</button>
        </div>
      </form>
    </section>` : "";

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Minecraft Server — Pockets Edition</title>
  <link rel="icon" type="image/svg+xml" href="/favicon.svg">
  <style>
    @font-face {
      font-family: "JetBrains Mono";
      src: url("/brand/jetbrains-mono.woff2") format("woff2");
      font-weight: 100 800;
      font-display: swap;
    }
    :root {
      --radius: 10px;
      --radius-sm: 6px;
      color-scheme: dark;
      --bg: #111312;
      --surface: #181a19;
      --surface-2: #121413;
      --border: rgba(255, 255, 255, 0.11);
      --border-strong: rgba(255, 255, 255, 0.18);
      --text: #ECECEC;
      --muted: #A6A6A0;
      --brand: #6BCB8B;
      --brand-dim: rgba(107, 203, 139, 0.14);
      --brand-border: rgba(107, 203, 139, 0.36);
      /* The world being played: the only card with its own colour. */
      --live-bg: linear-gradient(135deg, #1d3157 0%, #18233a 48%, #151a23 100%);
      --live-border: rgba(110, 160, 250, 0.38);
      --live-tint: rgba(110, 160, 250, 0.12);
      --live-muted: #a9b6cf;
      --warn: #e6b450;
      --warn-dim: rgba(230, 180, 80, 0.14);
      --warn-border: rgba(230, 180, 80, 0.36);
      --err: #e06c6c;
      --err-dim: rgba(224, 108, 108, 0.15);
      --mono: "JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
      --sans: -apple-system, BlinkMacSystemFont, "Segoe UI", Inter, Roboto, sans-serif;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      min-height: 100vh;
      font-family: var(--sans);
      background:
        radial-gradient(1200px 440px at 50% -140px, rgba(107, 203, 139, 0.11), transparent 72%),
        var(--bg);
      color: var(--text);
      padding: clamp(14px, 2vw, 24px) clamp(14px, 2.5vw, 28px) 32px;
    }
    a {
      color: var(--brand);
      text-decoration: none;
    }
    a:hover { text-decoration: underline; }
    code {
      font-family: var(--mono);
      font-size: 0.85em;
      background: rgba(255, 255, 255, 0.07);
      border: 1px solid rgba(255, 255, 255, 0.08);
      padding: 1px 6px;
      border-radius: var(--radius-sm);
      color: #f3f5f4;
    }
    .wrap, .dashboard-grid, .connection-column, .server-column {
      display: grid;
      grid-template-columns: minmax(0, 1fr);
      gap: var(--gap);
      align-items: start;
    }
    .wrap {
      --gap: 16px;
      max-width: 1250px;
      margin: 0 auto;
      overflow-wrap: anywhere;
    }
    @media (min-width: 820px) {
      .dashboard-grid { grid-template-columns: minmax(0, 1.26fr) minmax(0, 1fr); }
      /* Locked: joining and players sit side by side at equal height, and Manage opens as a full row below them. */
      body.locked .dashboard-grid { align-items: stretch; }
      body.locked .connection-column, body.locked .server-column { display: contents; }
      body.locked #worlds-card { order: 1; grid-column: 1 / -1; }
      body.locked #player-state { margin-block: auto; }
    }
    @media (max-width: 819px) {
      .connection-column, .server-column { display: contents; }
      body.locked #join-card, body:not(.locked) #worlds-card { order: -2; }
      #players-card { order: -1; }
      #server-settings-card { order: 1; }
      body.locked #worlds-card.needs-world { order: -3; }
    }
    .edition-mark {
      display: inline-flex;
      align-items: center;
      height: 28px;
    }
    .edition-mark img {
      height: 28px;
      width: auto;
      display: block;
    }
    .card {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: var(--radius);
      padding: clamp(14px, 2vw, 20px);
      min-width: 0;
      display: flex;
      flex-direction: column;
    }
    .dashboard-grid .card {
      container-type: inline-size;
    }
    .hero-card { gap: 16px; }
    .hero-top {
      display: flex;
      align-items: center;
      gap: 16px 24px;
      flex-wrap: wrap;
    }
    .hero-top .brand { flex: 1 1 320px; min-width: 0; }
    .brand-text { min-width: 0; }
    .brand-text:has(.motd:empty) { display: flex; align-items: center; gap: 4px; }
    .motd-row:has(.motd:empty) { margin-top: 0; }
    .hero-addrs {
      flex: 0 1 auto;
      min-width: 0;
      max-width: 100%;
      display: flex;
      flex-wrap: wrap;
      gap: 10px;
    }
    .hero-join {
      flex: 0 1 auto;
      min-width: 0;
      max-width: 100%;
      display: flex;
      align-items: stretch;
      border: 1px solid var(--border-strong);
      background: var(--surface-2);
      border-radius: var(--radius);
      overflow: hidden;
    }
    .hero-addrs[hidden], .hero-join[hidden] { display: none; }
    .hero-join-text { padding: 9px 16px; min-width: 0; }
    .hero-join .label { color: var(--muted); }
    .hero-join .addr {
      display: block;
      font-weight: 600;
      font-size: 1rem;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .hero-join .copy-btn { border: 0; border-left: 1px solid var(--border); border-radius: 0; min-width: 100px; padding: 0 16px; }
    .stats-grid {
      display: flex;
      flex-wrap: wrap;
      gap: 12px 56px;
      min-width: 0;
      font-variant-numeric: tabular-nums;
    }
    .stats-grid > div { min-width: 0; max-width: 260px; }
    .stats-grid .value {
      display: block;
      font-size: 1.1rem;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .hero-card.is-starting .stats-grid { display: none; }
    .hero-bottom {
      display: flex;
      align-items: flex-end;
      flex-wrap: wrap;
      gap: 12px 32px;
      padding-top: 16px;
      border-top: 1px solid var(--border);
    }
    .hero-actions { margin-left: auto; display: flex; align-items: center; gap: 16px; }
    #refresh-btn {
      display: inline-flex;
      align-items: center;
      gap: 7px;
      background: transparent;
      border: 0;
      padding: 2px 0;
      color: var(--muted);
      font-size: 0.78rem;
      font-weight: 500;
    }
    #refresh-btn:hover { color: var(--text); background: transparent; }
    #refresh-btn .dot { width: 6px; height: 6px; background: var(--brand); }
    #refresh-btn.stale .dot { background: var(--err); }
    @media (max-width: 600px) {
      .hero-addrs, .hero-join { flex: 1 1 100%; }
      .hero-join-text { flex: 1; padding: 9px 12px; }
      .hero-join .addr { white-space: normal; overflow-wrap: anywhere; font-size: 0.91rem; }
      .hero-join .copy-btn { min-width: 76px; padding: 0 10px; }
      .stats-grid { display: grid; flex: 1 1 100%; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 12px; }
      .stats-grid .stat-ping { display: none; }
      .hero-card .brand { gap: 10px; }
      .hero-card h1 { font-size: 1.06rem; }
    }
    @media (max-width: 420px) {
      .hero-card .brand img { width: 36px; height: 36px; }
    }
    .setup-card {
      border-color: var(--warn-border);
      background: linear-gradient(180deg, rgba(230, 180, 80, 0.07) 0%, var(--surface) 45%);
    }
    .setup-body {
      display: grid;
      grid-template-columns: minmax(0, 1fr);
      gap: 16px;
      align-items: start;
    }
    @media (min-width: 960px) {
      .setup-body {
        grid-template-columns: minmax(0, 1.45fr) minmax(300px, 1fr);
        gap: 20px;
      }
      .setup-body .checklist {
        grid-template-columns: repeat(2, minmax(0, 1fr));
      }
    }
    .server-title {
      display: flex;
      align-items: center;
      gap: 6px 12px;
      flex-wrap: wrap;
    }
    .motd-row {
      display: flex;
      align-items: center;
      gap: 4px;
      margin-top: 4px;
      min-width: 0;
    }
    .motd-edit-btn {
      display: inline-grid;
      place-items: center;
      flex: none;
      background: transparent;
      color: var(--muted);
      border-color: transparent;
      padding: 3px;
      margin: -2px 0;
      min-height: 24px;
      min-width: 24px;
    }
    .motd-edit-btn:hover { color: var(--text); }
    .motd-edit-btn.pending { color: #f5cd79; }
    .motd-edit-btn:disabled { opacity: 0.4; cursor: default; }
    .brand {
      display: flex;
      align-items: center;
      gap: 14px;
    }
    .brand img {
      flex: none;
      width: 42px;
      height: 42px;
      border-radius: 6px;
      image-rendering: pixelated;
    }
    h1 {
      margin: 0;
      font-size: 1.25rem;
      line-height: 1.2;
      letter-spacing: -0.01em;
    }
    a.world-link { color: var(--text); }
    a.world-link:hover { color: var(--brand); text-decoration: none; }
    a.world-link.needs { color: #f5cd79; }
    #worlds-card { scroll-margin-top: 16px; }
    .motd {
      margin: 0;
      color: var(--muted);
      font-size: 0.92rem;
      line-height: 1.35;
    }
    .card-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      flex-wrap: wrap;
      margin-bottom: 12px;
    }
    .card-title {
      margin: 0;
      font-size: 1.04rem;
      line-height: 1.3;
    }
    .lead {
      margin: 0 0 12px;
      color: var(--muted);
      font-size: 0.9rem;
      line-height: 1.5;
    }
    #server-status, .badge {
      display: inline-flex;
      align-items: center;
      gap: 7px;
      font-size: 0.8rem;
      font-weight: 600;
      white-space: nowrap;
    }
    #server-status.online { color: var(--brand); }
    #server-status.starting, #server-status.warn { color: #f5cd79; }
    #server-status.offline { color: #f59b9b; }
    .badge {
      padding: 5px 11px;
      border-radius: 999px;
      border: 1px solid transparent;
    }
    .badge.online { background: var(--brand-dim); color: var(--brand); border-color: var(--brand-border); }
    .badge.warn { background: var(--warn-dim); color: #f5cd79; border-color: var(--warn-border); }
    .badge.neutral { background: rgba(255,255,255,0.06); color: var(--muted); border-color: var(--border); }
    .dot {
      width: 7px;
      height: 7px;
      border-radius: 50%;
      background: currentColor;
    }
    .steps {
      margin: 0;
      padding-left: 20px;
      display: grid;
      gap: 8px;
      font-size: 0.9rem;
      line-height: 1.5;
      color: #dedede;
    }
    .checklist {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(170px, 1fr));
      gap: 10px;
      margin-top: 0;
    }
    .check-item {
      background: var(--surface-2);
      border: 1px solid var(--border);
      border-radius: var(--radius);
      padding: 10px 12px;
      display: grid;
      gap: 4px;
    }
    .check-item.missing { border-color: var(--warn-border); }
    .check-item.ok { border-color: var(--brand-border); }
    .check-val {
      font-size: 0.82rem;
      color: var(--muted);
    }
    .check-item.missing .check-val { color: #f5cd79; }
    .check-item.ok .check-val { color: var(--brand); }
    #join-card { scroll-margin-top: 16px; }
    #join-card .join-hint { display: none; margin: 14px 0 0; }
    #join-card .addr-panel:not([hidden]):has(.connect-box:not([hidden])) ~ .join-hint { display: block; }
    #join-card.tunnel-paused #addr-panel-public:not([hidden]) ~ .join-hint { display: none; }
    .playit-setup { font-size: 0.9rem; line-height: 1.5; overflow-wrap: anywhere; }
    .playit-setup .steps { margin-top: 10px; font-size: 0.84rem; }
    .lan-section { display: grid; gap: 8px; }
    .addr-tabs {
      display: flex;
      gap: 3px;
      padding: 3px;
      margin-bottom: 10px;
      background: var(--surface-2);
      border: 1px solid var(--border);
      border-radius: var(--radius);
    }
    .addr-tab {
      flex: 1;
      min-width: 0;
      background: transparent;
      border: 1px solid transparent;
      color: var(--muted);
      padding: 7px 6px;
      border-radius: var(--radius-sm);
      font-size: 0.82rem;
    }
    .addr-tab:hover { background: rgba(255, 255, 255, 0.05); color: var(--text); }
    .addr-tab[aria-selected="true"] {
      background: rgba(255, 255, 255, 0.09);
      border-color: var(--border);
      color: var(--text);
    }
    .lan-empty { display: grid; gap: 6px; justify-items: start; }
    .lan-empty[hidden] { display: none; }
    .lan-empty .addr-note { margin: 0; }
    body:not(.locked) .locked-only { display: none; }
    .addr-panel[hidden] { display: none; }
    .addr-note { margin: 8px 2px 0; font-size: 0.8rem; line-height: 1.45; color: var(--muted); }
    .lan-section:empty { display: none; }
    .connect-box-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
    }
    button.link-btn {
      background: transparent;
      border: 0;
      padding: 2px 0;
      color: var(--muted);
      font-size: 0.78rem;
      font-weight: 600;
      width: fit-content;
    }
    button.link-btn:hover {
      background: transparent;
      color: var(--brand);
    }
    .lan-edit-form {
      background: var(--surface-2);
      border: 1px solid var(--border);
      border-radius: var(--radius);
      padding: 12px 14px;
      display: grid;
      gap: 10px;
    }
    .lan-edit-form[hidden],
    #lan-box[hidden],
    #lan-add-btn[hidden],
    #lan-clear-btn[hidden] { display: none; }
    .connect-box {
      background: var(--surface-2);
      border: 1px solid var(--border);
      border-radius: var(--radius);
      padding: 12px 14px;
    }
    .connect-box .addr-note { margin: 6px 0 0; }
    .lan-section .addr-note[hidden] { display: none; }
    .address-row {
      display: flex;
      align-items: center;
      gap: 10px;
      margin-top: 4px;
    }
    .addr {
      font: 0.94rem/1.45 var(--mono);
      user-select: all;
    }
    .copy-btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 6px;
      flex: none;
      min-width: 90px;
      padding: 8px;
    }
    @container (max-width: 385px) {
      .connect-box {
        display: grid;
        grid-template-columns: 1fr auto;
        align-items: center;
        gap: 6px;
        padding: 10px 12px;
      }
      .address-row { display: contents; }
      .addr { grid-column: 1 / -1; font-size: 0.875rem; }
      .copy-btn { grid-area: 1 / 2; }
      .connect-box .addr-note { grid-column: 1 / -1; margin: 0; }
    }
    .tunnel-footer {
      display: flex;
      flex-wrap: wrap;
      align-items: baseline;
      justify-content: space-between;
      gap: 10px 16px;
      margin-top: 16px;
    }
    .whitelist-note {
      display: flex;
      align-items: flex-start;
      gap: 7px;
      margin: 0;
      font-size: 0.82rem;
      line-height: 1.45;
      color: var(--brand);
    }
    .whitelist-note svg { flex: none; margin-top: 1px; }
    .whitelist-note.warn {
      color: #f5cd79;
      width: 100%;
      padding: 9px 11px;
      border-radius: var(--radius-sm);
      background: var(--warn-dim);
      border: 1px solid var(--warn-border);
    }
    .tunnel-details { color: var(--muted); font-size: 0.83rem; }
    .tunnel-details summary { cursor: pointer; }
    .tunnel-details summary:hover { color: var(--text); }
    .tunnel-details[open] { width: 100%; }
    .tunnel-details .steps, .tunnel-details dl { margin: 12px 0 0; }
    .tunnel-details dl > div {
      display: flex;
      flex-wrap: wrap;
      gap: 6px 12px;
      margin-top: 8px;
    }
    .tunnel-details dd { margin: 0; color: var(--text); }
    .actions {
      display: flex;
      gap: 8px;
      flex-wrap: wrap;
    }
    button {
      appearance: none;
      border: 1px solid var(--border-strong);
      background: #232625;
      color: var(--text);
      padding: 8px 14px;
      border-radius: var(--radius-sm);
      font-size: 0.86rem;
      font-weight: 600;
      font-family: inherit;
      cursor: pointer;
    }
    button:hover { background: #2c302e; }
    button:not(.chip) { overflow-wrap: normal; }
    :focus-visible { outline: 2px solid var(--brand); outline-offset: 3px; }
    .world-copy {
      display: inline-grid;
      place-items: center;
      background: transparent;
      color: var(--muted);
      border-color: transparent;
      padding: 5px;
      min-height: 30px;
      min-width: 30px;
    }
    .world-copy:hover { color: var(--text); }
    .world-copy span:empty, body.locked .world-row .actions { display: none; }
    .world-copy:has(span:not(:empty)) svg { display: none; }
    .world-copy span { color: var(--brand); font-size: 0.78rem; }
    button.primary {
      background: var(--brand);
      color: #0c1710;
      border-color: transparent;
    }
    button.primary:hover { background: #7dd89b; }
    .tunnel-paused-note { display: none; margin: 0 0 10px; color: #f5cd79; font-size: 0.88rem; line-height: 1.5; }
    .tunnel-paused .tunnel-paused-note { display: block; }
    .tunnel-paused .highlight .addr-note, .tunnel-paused #copy-playit-btn { display: none; }
    #join-card.tunnel-paused .connect-box.highlight {
      border-color: var(--warn-border);
      background: rgba(230, 180, 80, 0.05);
    }
    #join-card.tunnel-paused .highlight .label {
      color: #f5cd79;
    }
    #new-world-version {
      color: var(--text);
      text-transform: none;
      font-family: var(--mono);
    }
    .settings-table {
      width: 100%;
      border-collapse: collapse;
      font-size: 0.88rem;
      font-variant-numeric: tabular-nums;
    }
    .settings-table th, .settings-table td {
      padding: 8px 0;
      border-top: 1px solid var(--border);
      vertical-align: middle;
    }
    .settings-table th {
      color: var(--muted);
      font-weight: 400;
      text-align: left;
      white-space: nowrap;
      padding-right: 14px;
    }
    .settings-table td { text-align: right; font-weight: 600; overflow-wrap: anywhere; }
    .settings-table td.warn { color: #f5cd79; }
    .setting-select {
      background: var(--surface-2);
      color: var(--text);
      border: 1px solid var(--border-strong);
      border-radius: var(--radius-sm);
      padding: 4px 8px;
      font-family: inherit;
      font-size: 0.84rem;
      font-weight: 600;
      cursor: pointer;
    }
    .setting-select:hover:not(:disabled) { border-color: var(--brand-border); }
    .setting-select:focus {
      outline: 2px solid var(--brand);
      outline-offset: 1px;
    }
    .setting-select:disabled { opacity: 0.55; cursor: progress; }
    .access-groups { display: grid; gap: 10px; }
    #settings-notice.visible { margin-top: 12px; }
    .access-group {
      background: var(--surface-2);
      border: 1px solid var(--border);
      border-radius: var(--radius);
      padding: 10px 12px;
      display: grid;
      gap: 8px;
    }
    .access-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
    }
    .toggle-pill {
      background: rgba(255, 255, 255, 0.06);
      border: 1px solid var(--border-strong);
      color: var(--text);
      border-radius: 999px;
      padding: 3px 10px;
      font-size: 0.76rem;
      font-weight: 600;
      cursor: pointer;
    }
    .toggle-pill:hover:not(:disabled) { border-color: var(--brand-border); color: var(--brand); }
    .toggle-pill.active {
      background: var(--brand-dim);
      border-color: var(--brand-border);
      color: var(--brand);
    }
    .toggle-pill:disabled { opacity: 0.55; cursor: wait; }
    .player-chips {
      display: flex;
      flex-wrap: wrap;
      gap: 6px;
      min-height: 22px;
      align-items: center;
    }
    .player-chips-empty { font-size: 0.8rem; color: var(--muted); }
    .player-chip {
      display: inline-flex;
      align-items: center;
      gap: 5px;
      background: rgba(255, 255, 255, 0.06);
      border: 1px solid var(--border);
      border-radius: 999px;
      padding: 2px 6px 2px 9px;
      font-family: var(--mono);
      font-size: 0.78rem;
      color: var(--text);
    }
    .player-chip button {
      background: transparent;
      border: 0;
      color: var(--muted);
      padding: 0 2px;
      font-size: 0.9rem;
      line-height: 1;
      cursor: pointer;
      border-radius: 999px;
    }
    .player-chip button:hover:not(:disabled) { color: #f59b9b; }
    .inline-add-form { display: flex; gap: 6px; }
    .inline-add-form input {
      flex: 1;
      min-width: 0;
      height: 32px;
      background: var(--surface);
      color: var(--text);
      border: 1px solid var(--border-strong);
      border-radius: var(--radius-sm);
      padding: 0 10px;
      font-size: 0.82rem;
    }
    .inline-add-form input:focus {
      outline: 2px solid var(--brand);
      outline-offset: 1px;
    }
    .inline-add-form button {
      height: 32px;
      padding: 0 12px;
      font-size: 0.8rem;
    }
    #server-settings-card .hint { margin: 12px 0 0; }
    .label {
      font-size: 0.72rem;
      text-transform: uppercase;
      letter-spacing: 0.06em;
      color: var(--muted);
    }
    .value {
      margin-top: 4px;
      font-size: 1rem;
      font-weight: 600;
      word-break: break-word;
    }
    .player-grid {
      display: grid;
      grid-template-columns: minmax(0, 1fr);
      gap: 2px 12px;
    }
    @container (min-width: 520px) {
      .player-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
    }
    .player-grid:empty {
      display: none;
    }
    .player {
      display: flex;
      align-items: center;
      gap: 10px;
      min-width: 0;
      padding: 7px 8px;
      border-radius: var(--radius-sm);
    }
    .player:hover { background: rgba(255, 255, 255, 0.04); }
    .player-main { flex: 1; min-width: 0; display: flex; align-items: center; gap: 8px; }
    .player-time {
      flex: none;
      font-family: var(--mono);
      font-size: 0.76rem;
      color: var(--muted);
    }
    .tag.op {
      flex: none;
      background: var(--brand-dim);
      color: var(--brand);
      border-color: var(--brand-border);
      font-family: var(--mono);
    }
    .player-name {
      font-family: var(--mono);
      font-size: 0.88rem;
      font-weight: 600;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .player.more .player-name {
      color: var(--muted);
      font-family: inherit;
      font-weight: 500;
    }
    .avatar {
      --size: 32px;
      flex: 0 0 var(--size);
      width: var(--size);
      height: var(--size);
      border-radius: var(--radius-sm);
      image-rendering: pixelated;
      background-color: #2a2d2b;
      background-image: url("/avatar-default.svg");
      background-size: 100% 100%;
      background-repeat: no-repeat;
      box-shadow: inset 0 0 0 1px rgba(255, 255, 255, 0.06);
    }
    .avatar.skin {
      /* Skin PNG is 64px wide; the face sits at (8,8) and the hat layer at (40,8), each 8x8. */
      background-size: calc(var(--size) * 8) auto;
      background-position: calc(var(--size) * -1) calc(var(--size) * -1);
    }
    .avatar.skin.hat {
      background-position: calc(var(--size) * -5) calc(var(--size) * -1), calc(var(--size) * -1) calc(var(--size) * -1);
    }
    .avatar.more-avatar {
      background-image: none;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      color: var(--muted);
      font-weight: 700;
      font-size: 0.85rem;
    }
    .empty-state { text-align: center; }
    .empty-state.vacant {
      padding: 6px 0 12px;
    }
    ${CAMPFIRE_CSS}    .empty-state:not(.vacant) .campfire, #players-empty:empty { display: none; }
    .empty-state .last-seen { margin-top: 4px; }
    .empty-state .last-seen strong { color: var(--text); }
    .empty-state .invite-btn { margin: 12px auto 0; min-width: 0; padding: 7px 14px; font-size: 0.82rem; }
    .empty-state [hidden] { display: none; }
    .hint {
      margin: 10px 0 0;
      color: var(--muted);
      font-size: 0.84rem;
      line-height: 1.5;
    }
    .notice {
      background: var(--surface-2);
      border: 1px solid var(--border);
      border-radius: var(--radius);
      padding: 12px 14px;
      font-size: 0.88rem;
      line-height: 1.5;
      color: #d6d6d2;
    }
    .error-banner {
      display: none;
      background: var(--err-dim);
      border: 1px solid rgba(224,108,108,0.4);
      color: #f5b3b3;
      border-radius: var(--radius);
      padding: 12px 14px;
      font-size: 0.88rem;
    }
    .error-banner.visible { display: block; }
    .world-tools {
      display: grid;
      grid-template-columns: minmax(0, 1fr);
      gap: 14px;
    }
    .tool-tabs {
      display: inline-flex;
      gap: 4px;
      padding: 4px;
      background: var(--surface-2);
      border: 1px solid var(--border);
      border-radius: var(--radius);
      width: 100%;
    }
    .tool-tab {
      flex: 1;
      min-width: 0;
      background: transparent;
      border: 1px solid transparent;
      color: var(--muted);
      padding: 8px 4px;
      border-radius: var(--radius-sm);
      font-size: 0.84rem;
      font-weight: 600;
    }
    .tool-tab:hover {
      background: rgba(255, 255, 255, 0.05);
      color: var(--text);
    }
    .tool-tab[aria-pressed="true"] {
      background: var(--brand-dim);
      border-color: var(--brand-border);
      color: var(--brand);
    }
    .world-panel[hidden] { display: none; }
    .import-form > .hint { margin: 0; }
    .import-form {
      margin-top: 0;
      display: grid;
      gap: 12px;
      background: var(--surface-2);
      border: 1px solid var(--border);
      border-radius: var(--radius);
      padding: 14px;
    }
    .form-row {
      display: grid;
      grid-template-columns: 1.25fr 1fr;
      gap: 12px;
    }
    @media (max-width: 600px) {
      .form-row { grid-template-columns: 1fr; }
    }
    @container (max-width: 520px) {
      .form-row { grid-template-columns: 1fr; }
    }
    .field {
      min-width: 0;
      display: flex;
      flex-direction: column;
      gap: 6px;
    }
    .field input[type="text"],
    .field input[type="file"],
    .field select {
      width: 100%;
      height: 40px;
      background: #171a18;
      color: var(--text);
      border: 1px solid var(--border-strong);
      border-radius: var(--radius-sm);
      padding: 0 12px;
      font-size: 0.88rem;
      font-family: var(--sans);
      transition: border-color 0.15s ease, box-shadow 0.15s ease;
    }
    .field input[type="text"] {
      font-family: var(--mono);
    }
    .field input[type="file"] {
      height: auto;
      padding: 7px 10px;
      color: var(--muted);
    }
    .field input[type="file"]::file-selector-button {
      appearance: none;
      border: 1px solid var(--border-strong);
      background: #232625;
      color: var(--text);
      padding: 4px 10px;
      margin-right: 10px;
      border-radius: var(--radius-sm);
      font-size: 0.8rem;
      font-weight: 600;
      cursor: pointer;
    }
    .field input[type="file"]::file-selector-button:hover {
      background: #2c302e;
    }
    .field input[type="text"]:focus,
    .field select:focus {
      outline: 2px solid var(--brand);
      outline-offset: 1px;
    }
    .lock-box {
      display: flex;
      align-items: center;
      gap: 10px 12px;
      flex-wrap: wrap;
      margin-bottom: 12px;
      padding: 12px;
      border: 1px solid var(--border);
      border-radius: var(--radius);
      background: var(--surface-2);
    }
    .lock-icon {
      flex: none;
      width: 36px;
      height: 36px;
      display: grid;
      place-items: center;
      border-radius: var(--radius-sm);
      background: rgba(255, 255, 255, 0.06);
      color: var(--muted);
    }
    .lock-box > form, .lock-text { flex: 1 1 260px; min-width: 0; }
    .lock-text .label { color: var(--text); font-weight: 600; }
    .lock-box.unlocked:not(:has(.visible)), .lock-box.unlocked .lock-locked, .lock-box.unlocked .lock-icon { display: none; }
    .lock-box.unlocked { padding: 0; border: 0; background: none; }
    .lock-locked { display: flex; align-items: center; gap: 8px 14px; flex-wrap: wrap; }
    #admin-notice { flex-basis: 100%; }
    #worlds-card .hint, .upgrade-dialog .hint { margin: 0; }
    .lock-controls { min-width: 0; display: flex; gap: 8px; flex: 1 1 280px; }
    .lock-controls button { flex: none; }
    .lock-controls input[type="password"] {
      flex: 1 1 auto;
      min-width: 0;
      height: 38px;
      background: #171a18;
      color: var(--text);
      border: 1px solid var(--border-strong);
      border-radius: var(--radius-sm);
      padding: 0 12px;
      font-size: 0.88rem;
    }
    .lock-controls input[type="password"]:focus {
      outline: 2px solid var(--brand);
      outline-offset: 1px;
    }
    body.locked #world-import-form,
    body.locked button.danger,
    body.locked .admin-only { display: none; }
    .version-picker { display: grid; gap: 7px; }
    .version-chips { display: flex; align-items: center; flex-wrap: wrap; gap: 6px; }
    .version-chips .label { margin-right: 4px; }
    .chip {
      max-width: 100%;
      font-family: var(--mono);
      padding: 7px 11px;
      border-radius: 999px;
      background: transparent;
      font-size: 0.8rem;
      overflow-wrap: anywhere;
    }
    .chip[aria-pressed="true"] {
      border-color: var(--brand-border);
      background: var(--brand-dim);
      color: var(--brand);
    }
    .hero-startup {
      flex: 1 1 420px;
      min-width: 0;
      display: grid;
      gap: 12px;
    }
    .hero-startup[hidden] { display: none; }
    .startup-head {
      display: flex;
      align-items: baseline;
      justify-content: space-between;
      gap: 4px 12px;
      flex-wrap: wrap;
    }
    .startup-title { margin: 0; font-size: 0.98rem; line-height: 1.3; }
    .startup-step { font-family: var(--mono); font-size: 0.76rem; color: #f5cd79; white-space: nowrap; }
    .startup-steps {
      display: grid;
      grid-template-columns: repeat(4, minmax(0, 1fr));
      gap: 8px;
      list-style: none;
      margin: 0;
      padding: 0;
    }
    .startup-steps li {
      display: grid;
      gap: 7px;
      min-width: 0;
      font-size: 0.78rem;
      color: var(--muted);
    }
    .seg-bar {
      display: block;
      height: 5px;
      border-radius: 999px;
      background: rgba(255, 255, 255, 0.08);
      overflow: hidden;
    }
    .seg-fill {
      display: block;
      height: 100%;
      width: 0;
      border-radius: inherit;
      background: var(--brand);
      transition: width 0.6s ease;
    }
    .seg-label { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .startup-steps li.done { color: var(--brand); }
    .startup-steps li.done .seg-fill { width: 100%; }
    .startup-steps li.current { color: var(--text); font-weight: 600; }
    .startup-steps li.current .seg-fill { background: var(--warn); }
    .startup-steps li.current .seg-fill.indeterminate { animation: seg-pulse 1.6s ease-in-out infinite alternate; }
    @keyframes seg-pulse {
      from { width: 15%; opacity: 0.7; }
      to { width: 70%; opacity: 1; }
    }
    @media (max-width: 600px) {
      .seg-label { display: none; }
    }
    .startup-foot {
      display: flex;
      align-items: baseline;
      justify-content: space-between;
      gap: 6px 14px;
      flex-wrap: wrap;
    }
    .startup-foot .hint { margin: 0; flex: 1 1 240px; min-width: 0; }
    #startup-detail.log-line { font-family: var(--mono); font-size: 0.76rem; }
    .startup-log[hidden], #startup-log-toggle[hidden] { display: none; }
    .startup-log {
      margin: 0;
      max-height: 180px;
      overflow: auto;
      background: #101211;
      border: 1px solid var(--border);
      border-radius: var(--radius-sm);
      padding: 10px 12px;
      font-family: var(--mono);
      font-size: 0.74rem;
      line-height: 1.5;
      color: var(--muted);
      white-space: pre-wrap;
      word-break: break-word;
    }
    @media (prefers-reduced-motion: reduce) {
      .startup-steps li.current .seg-fill.indeterminate { animation: none; width: 50%; }
    }
    @keyframes lock-flash {
      0%, 100% { border-color: var(--warn-border); box-shadow: 0 0 0 0 rgba(245, 205, 121, 0); }
      30%, 70% { border-color: #f5cd79; box-shadow: 0 0 0 4px rgba(245, 205, 121, 0.45); }
    }
    .lock-box.flash,
    .lock-controls input.flash { animation: lock-flash 0.55s ease-in-out 3; }
    @media (prefers-reduced-motion: reduce) {
      .lock-box.flash,
      .lock-controls input.flash { animation: none; border-color: #f5cd79; box-shadow: 0 0 0 3px rgba(245, 205, 121, 0.45); }
    }
    #worlds-card.needs-world { border-color: var(--warn-border); }
    #no-world-banner.visible { margin-bottom: 12px; }
    .world-list {
      display: grid;
      grid-template-columns: repeat(auto-fill, minmax(min(100%, 220px), 1fr));
      gap: 10px;
    }
    body:not(.locked) #worlds-list { margin-top: 12px; }
    .world-list > .hint { grid-column: 1 / -1; padding: 4px 0; }
    .world-row .actions { align-items: center; flex-wrap: nowrap; margin-top: auto; }
    .world-row .actions button:not(.danger) { flex: 1; min-width: 0; }
    .world-row .switch-btn { background: var(--brand-dim); border-color: var(--brand-border); color: var(--brand); }
    .world-row .switch-btn:hover { background: rgba(107, 203, 139, 0.24); }
    .world-row button.danger { background: transparent; padding: 9px; color: var(--muted); border-color: transparent; display: grid; }
    .world-row button.danger:hover { color: #f59b9b; background: var(--err-dim); }
    .world-info { color: var(--warn); font-size: 0.82rem; line-height: 1.4; }
    .ready-worlds, .other-worlds { grid-column: 1 / -1; }
    .ready-worlds { font-size: 0.88rem; font-weight: 600; margin: 0; }
    .other-worlds { border-top: 1px solid var(--border); }
    .other-worlds .world-list { padding: 0 0 8px; }
    .other-worlds summary { cursor: pointer; color: var(--muted); font-size: 0.88rem; font-weight: 600; padding: 12px 0 6px; }
    .other-worlds.upgrades summary { color: #f5cd79; }
    .other-worlds summary:hover { color: var(--text); }
    .world-row .actions button { overflow-wrap: anywhere; }
    .world-row {
      display: flex;
      flex-direction: column;
      min-width: 0;
      background: var(--surface-2);
      border: 1px solid var(--border);
      border-radius: var(--radius);
      overflow: hidden;
      transition: border-color 0.15s ease;
    }
    .world-row:hover { border-color: var(--border-strong); }
    .world-row.active, .world-row.active:hover { border-color: var(--live-border); background: var(--live-bg); }
    .world-row.active .world-sub, .world-row.active .world-copy { color: var(--live-muted); }
    .world-row.active .actions { justify-content: flex-end; }
    .world-row.active .tag.version {
      background: var(--live-tint);
      border-color: var(--live-border);
    }
    .world-row.active .actions button.world-download { color: var(--live-muted); }
    .world-row.active .actions button.world-download:hover { color: var(--text); background: var(--live-tint); }
    .world-row.pending { border-style: dashed; }
    .world-thumb {
      height: 40px;
      background-color: #2a2d2b;
      background-size: 100% 100%;
      image-rendering: pixelated;
      border-bottom: 1px solid rgba(0, 0, 0, 0.35);
    }
    .world-row.pending .world-thumb { opacity: 0.45; }
    .world-body {
      flex: 1;
      display: flex;
      flex-direction: column;
      gap: 10px;
      padding: 12px;
      min-width: 0;
    }
    @container (max-width: 440px) {
      .world-row .actions button:first-child:not(.danger) { min-height: 40px; }
      .tool-tab { font-size: 0.8rem; }
      .version-chips { gap: 6px; }
      .version-chips .label { flex-basis: 100%; }
      .version-chips .chip { font-size: 0.76rem; padding: 8px; }
    }
    .world-meta {
      display: flex;
      flex-direction: column;
      gap: 5px;
      min-width: 0;
    }
    .quick-import {
      display: flex;
      align-items: center;
      gap: 12px;
      width: 100%;
      margin-top: 10px;
      padding: 12px 14px;
      border: 1px dashed var(--border-strong);
      border-radius: var(--radius);
      background: transparent;
      color: var(--text);
      text-align: left;
      font-weight: 500;
      transition: border-color 0.15s ease, background 0.15s ease;
    }
    .quick-import:hover, .quick-import.dragover { border-color: var(--brand); background: rgba(107, 203, 139, 0.06); }
    .quick-import svg { flex: none; color: var(--muted); }
    .quick-import strong { color: var(--brand); }
    .quick-import small { display: block; margin-top: 2px; color: var(--muted); font-size: 0.76rem; font-weight: 400; }
    .world-name-line {
      display: flex;
      align-items: center;
      gap: 8px;
      flex-wrap: wrap;
    }
    .world-name {
      font-family: var(--mono);
      font-weight: 600;
      font-size: 0.94rem;
    }
    .world-sub {
      line-height: 1.5;
      color: var(--muted);
      font-size: 0.8rem;
    }
    .tag {
      max-width: 100%;
      display: inline-flex;
      align-items: center;
      padding: 2px 8px;
      border-radius: 999px;
      font-size: 0.72rem;
      font-weight: 600;
      background: rgba(255, 255, 255, 0.06);
      border: 1px solid var(--border);
      color: var(--muted);
    }
    .tag.active {
      background: var(--brand-dim);
      color: var(--brand);
      border-color: var(--brand-border);
    }
    .tag.pending,
    .tag.warn {
      background: var(--warn-dim);
      color: var(--warn);
      border-color: var(--warn-border);
    }
    .tag.version {
      color: var(--text);
      font-family: var(--mono);
    }
    button.danger {
      background: rgba(224, 108, 108, 0.12);
      border-color: rgba(224, 108, 108, 0.35);
      color: #f59b9b;
    }
    button.danger:hover { background: rgba(224, 108, 108, 0.22); }
    button:disabled {
      opacity: 0.55;
      cursor: not-allowed;
    }
    .drop-zone {
      border: 1px dashed var(--border-strong);
      border-radius: var(--radius);
      padding: 12px;
      background: rgba(255, 255, 255, 0.02);
      transition: border-color 0.15s ease, background 0.15s ease;
    }
    .drop-zone.dragover {
      border-color: var(--brand);
      background: rgba(107, 203, 139, 0.08);
    }
    .progress-wrap {
      display: none;
      flex-direction: column;
      gap: 6px;
    }
    .progress-wrap.visible { display: flex; }
    #upload-progress-wrap.visible ~ #world-import-form { display: none; }
    .import-progress-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
    }
    #upload-progress-label { overflow-wrap: anywhere; }
    #world-import-cancel { flex: none; }
    .progress-track {
      width: 100%;
      height: 8px;
      border-radius: 999px;
      background: #0c0e0d;
      overflow: hidden;
      border: 1px solid var(--border);
    }
    .progress-fill {
      height: 100%;
      width: 0%;
      background: var(--brand);
      transition: width 0.15s ease;
    }
    .inline-notice {
      display: none;
      border-radius: var(--radius);
      padding: 10px 12px;
      font-size: 0.85rem;
      line-height: 1.45;
    }
    .inline-notice.visible { display: block; }
    .inline-notice.ok {
      background: var(--brand-dim);
      border: 1px solid var(--brand-border);
      color: #c7f5d6;
    }
    .inline-notice.warn {
      background: var(--warn-dim);
      border: 1px solid var(--warn-border);
      color: #f5cd79;
    }
    .inline-notice.err {
      background: var(--err-dim);
      border: 1px solid rgba(224, 108, 108, 0.4);
      color: #f5b3b3;
    }
    dialog.upgrade-dialog {
      max-width: 480px;
      width: calc(100% - 28px);
      background: var(--surface);
      color: var(--text);
      border: 1px solid var(--border-strong);
      border-radius: var(--radius);
      padding: 20px;
      box-shadow: 0 24px 64px rgba(0, 0, 0, 0.65);
    }
    dialog.upgrade-dialog::backdrop {
      background: rgba(0, 0, 0, 0.72);
      backdrop-filter: blur(2px);
    }
    .upgrade-dialog { overflow-wrap: anywhere; }
    .upgrade-dialog [hidden] { display: none; }
    .switch-route { display: grid; gap: 10px; }
    .switch-route > div { display: grid; grid-template-columns: 78px 1fr; align-items: baseline; font-size: 0.93rem; }
    #switch-to { color: var(--brand); }
    .upgrade-dialog-stack {
      display: grid;
      gap: 14px;
    }
    .upgrade-dialog h3 {
      margin: 0;
      font-size: 1.08rem;
      font-weight: 700;
    }
    .upgrade-warning {
      background: var(--warn-dim);
      border: 1px solid var(--warn-border);
      color: #f5cd79;
      border-radius: var(--radius);
      padding: 12px 14px;
      font-size: 0.86rem;
      line-height: 1.5;
    }
    .upgrade-warning strong { color: #ffe29e; }
    .upgrade-option-box {
      background: var(--surface-2);
      border: 1px solid var(--border);
      border-radius: var(--radius);
      padding: 12px 14px;
      display: grid;
      gap: 10px;
    }
    .checkbox-row {
      display: flex;
      align-items: center;
      gap: 10px;
      font-size: 0.88rem;
      font-weight: 600;
      cursor: pointer;
    }
    .checkbox-row input[type="checkbox"] {
      width: 16px;
      height: 16px;
      accent-color: var(--brand);
      margin: 0;
      cursor: pointer;
    }
    .upgrade-dialog .actions {
      justify-content: flex-end;
    }
    button.warn-btn {
      background: rgba(230, 180, 80, 0.16);
      border-color: var(--warn-border);
      color: #f7d382;
    }
    button.warn-btn:hover { background: rgba(230, 180, 80, 0.26); }
    .divider {
      height: 1px;
      background: var(--border);
      margin: 16px 0;
    }
    .footer {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      flex-wrap: wrap;
      padding: 4px 2px;
      color: var(--muted);
      font-size: 0.8rem;
    }

    /* Text links need more than color to stand out. */
    .hint a, .steps a, .footer a:not(.edition-mark) { text-decoration: underline; text-underline-offset: 2px; }
    .tunnel-control { display: flex; align-items: center; flex-wrap: wrap; gap: 8px 12px; }
    .tunnel-status { display: inline-flex; align-items: center; gap: 7px; font-size: 0.8rem; font-weight: 600; }
    .tunnel-status.online { color: var(--brand); }
    .tunnel-status.warn { color: #f5cd79; }
    #tunnel-notice.visible { margin-bottom: 10px; }
    .whitelist-note { flex-wrap: wrap; align-items: center; }
    .whitelist-note > span { flex: 1; min-width: 160px; }
    #tunnel-whitelist-btn[hidden] { display: none; }
    .inline-notice button { margin-left: 10px; padding: 3px 10px; font-size: 0.8rem; }
    .inline-notice a { color: inherit; font-weight: 600; text-decoration: underline; }
    #startup-error p { margin: 0; }
    #startup-error code { display: block; margin-top: 8px; padding: 6px 8px; white-space: pre-wrap; overflow-wrap: anywhere; }
    .hero-card.is-failed .startup-step { color: #f59b9b; }
    .hero-card.is-failed .startup-steps li.current .seg-fill { background: var(--err); animation: none; width: 100%; }
    .hero-card.is-stale .stats-grid { opacity: 0.45; }
    .setup-options { margin-top: 14px; }
    .setup-options .checklist { margin-top: 12px; }
    /* Visitors get status, how to join and who's online. Everything else waits behind Manage. */
    body.locked #server-settings-card, body.locked:not(.show-lock) #worlds-card:not(.needs-world) { display: none; }
    body.locked #worlds-card .lock-box { margin-bottom: 0; }
    body.locked .tunnel-footer, body.locked #join-card .tunnel-details,
    body.locked #tunnel-toggle-btn[data-paused="false"] { display: none; }
    #confirm-alt[hidden] { display: none; }
    h1 { overflow: hidden; display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2; }
    .is-down .hero-join .addr, .is-down .connect-box .addr { color: var(--muted); font-weight: 400; }
    .player-add { flex: none; padding: 4px 10px; font-size: 0.78rem; }
    #players-notice.visible { margin-bottom: 10px; }
    .player-message-form {
      display: grid;
      gap: 8px;
      margin-top: 12px;
      padding-top: 12px;
      border-top: 1px solid var(--border);
    }
    .player-message-form[hidden] { display: none; }
    .player-msg-controls {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      flex-wrap: wrap;
    }
    .player-msg-controls .setting-select {
      flex: 0 1 auto;
      min-width: 0;
      max-width: 100%;
      font-size: 0.78rem;
      padding: 4px 8px;
    }
    .msg-style-group {
      display: inline-flex;
      gap: 2px;
      padding: 2px;
      background: var(--surface-2);
      border: 1px solid var(--border);
      border-radius: var(--radius-sm);
    }
    .msg-style-btn {
      background: transparent;
      border: 1px solid transparent;
      color: var(--muted);
      padding: 3px 9px;
      border-radius: calc(var(--radius-sm) - 2px);
      font-size: 0.76rem;
      font-weight: 600;
      min-height: 24px;
    }
    .msg-style-btn:hover:not(:disabled) {
      color: var(--text);
      background: rgba(255, 255, 255, 0.05);
    }
    .msg-style-btn[aria-pressed="true"] {
      background: var(--brand-dim);
      border-color: var(--brand-border);
      color: var(--brand);
    }
    .world-row .actions button.world-download,
    .world-row .actions button.world-datapacks { flex: none; display: inline-flex; align-items: center; justify-content: center; gap: 5px; padding: 9px; background: transparent; border-color: transparent; color: var(--muted); }
    .world-row .actions button.world-download:hover,
    .world-row .actions button.world-datapacks:hover { color: var(--text); background: rgba(255, 255, 255, 0.06); }
    .world-row.active .actions button.world-datapacks { color: var(--live-muted); }
    .world-row.active .actions button.world-datapacks:hover { color: var(--text); background: var(--live-tint); }
    .dp-count {
      font-family: var(--mono);
      font-size: 0.72rem;
      font-weight: 700;
      padding: 1px 6px;
      border-radius: 999px;
      background: var(--brand-dim);
      border: 1px solid var(--brand-border);
      color: var(--brand);
    }
    dialog.datapacks-dialog {
      max-width: 600px;
      max-height: min(86vh, 760px);
      overflow: auto;
    }
    .dp-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      flex-wrap: wrap;
    }
    .dp-title-group {
      display: flex;
      align-items: center;
      gap: 8px;
      flex-wrap: wrap;
      min-width: 0;
    }
    .dp-head .actions {
      gap: 8px;
    }
    .dp-drop-zone {
      margin-top: 0;
    }
    .dp-list {
      display: grid;
      gap: 10px;
    }
    .dp-row {
      display: grid;
      gap: 8px;
      padding: 12px;
      background: var(--surface-2);
      border: 1px solid var(--border);
      border-radius: var(--radius);
    }
    .dp-row.is-disabled {
      opacity: 0.76;
    }
    .dp-row-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 8px;
      flex-wrap: wrap;
    }
    .dp-name-line {
      display: flex;
      align-items: center;
      gap: 8px;
      flex-wrap: wrap;
      min-width: 0;
    }
    .dp-name {
      font-family: var(--mono);
      font-weight: 600;
      font-size: 0.88rem;
      word-break: break-word;
    }
    .dp-desc {
      font-size: 0.84rem;
      color: var(--text);
      line-height: 1.4;
    }
    .dp-meta {
      font-size: 0.76rem;
      color: var(--muted);
    }
    .dp-warnings {
      display: grid;
      gap: 4px;
    }
    .dp-warning-item {
      font-size: 0.78rem;
      line-height: 1.4;
      color: #f5cd79;
      background: var(--warn-dim);
      border: 1px solid var(--warn-border);
      border-radius: var(--radius-sm);
      padding: 6px 9px;
    }
    .dp-warning-item.err {
      color: #f5b3b3;
      background: var(--err-dim);
      border-color: rgba(224, 108, 108, 0.4);
    }
    .dp-row-actions {
      display: flex;
      align-items: center;
      gap: 6px;
      flex-wrap: wrap;
    }
    .dp-row-actions .dp-spacer { flex: 1; }
    .dp-icon-btn {
      flex: none;
      display: inline-grid;
      place-items: center;
      padding: 7px 9px;
      background: transparent;
      border-color: transparent;
      color: var(--muted);
    }
    .dp-icon-btn:hover { color: var(--text); background: rgba(255, 255, 255, 0.06); }
    .dp-icon-btn.danger:hover { color: #f59b9b; background: var(--err-dim); }
    .dp-copy-form {
      display: flex;
      align-items: center;
      gap: 6px;
      flex-wrap: wrap;
      padding-top: 6px;
      border-top: 1px solid var(--border);
    }
    .dp-copy-form select {
      flex: 1 1 150px;
      height: 34px;
      background: #171a18;
      color: var(--text);
      border: 1px solid var(--border-strong);
      border-radius: var(--radius-sm);
      padding: 0 10px;
      font-size: 0.82rem;
    }
    .dp-log-box {
      display: grid;
      gap: 6px;
    }
    .dp-log-box .label { color: #f5cd79; }
        body.setup #join-card, body.setup #server-settings-card, body.setup #access-card { display: none; }
    body.setup .dashboard-grid { grid-template-columns: minmax(0, 1fr); }
    .worlds-expand { display: none; width: 100%; margin-top: 10px; }
    .world-row button.danger, .player-chip button { min-width: 24px; min-height: 24px; }
    .toggle-pill, button.link-btn, #refresh-btn, .tunnel-details summary { min-height: 24px; }
    @media (max-width: 819px) {
      .worlds-expand:not([hidden]) { display: block; }
      #worlds-list.collapsed > :not(.is-current) { display: none; }
    }
    @media (pointer: coarse) {
      button, .setting-select, .inline-add-form input, .inline-add-form button { min-height: 40px; }
      .toggle-pill, .msg-style-btn, button.link-btn, #refresh-btn { min-height: 40px; }
      .world-copy, .motd-edit-btn, .player-chip button, .world-row button.danger, .world-row .actions button.world-download { min-width: 40px; min-height: 40px; place-items: center; }
      .player-chip { padding: 0 0 0 12px; }
      .tunnel-details summary, .other-worlds summary { padding: 12px 0; }
      a.world-link { min-height: 40px; }
    }
  </style>
</head>
<body class="${bodyClass}">
  <main class="wrap">
    <header class="card hero-card" id="live-status-card">
      <div class="hero-top">
        <div class="brand">
          <img id="server-icon" src="/favicon.svg" alt="">
          <div class="brand-text">
            <div class="server-title">
              <h1 id="server-name">${escapeHtml(header.title)}</h1>
              <span id="server-status" class="${initialStatus}" role="status">
                <span class="dot"></span>
                <span id="status-text">${escapeHtml(initialStatusText)}</span>
              </span>
            </div>
            <div class="motd-row">
              <p id="motd" class="motd">${escapeHtml(initialMotd)}</p>
              ${config.eulaAccepted ? `<button id="motd-edit-btn" class="motd-edit-btn admin-only${motdPendingRestart ? " pending" : ""}" type="button" title="${motdPendingRestart ? "Message of the day saved — applies on next restart" : "Edit message of the day"}" aria-label="Edit message of the day">${penIcon}</button>` : ""}
            </div>
          </div>
        </div>
        ${config.eulaAccepted ? heroJoinHtml : ""}
      </div>
      ${config.eulaAccepted ? `
      <div class="hero-bottom">
      <div class="stats-grid" id="hero-stats">
        <div>
          <div class="label">Players</div>
          <div id="stat-players" class="value">—</div>
        </div>
        <div>
          <div class="label">World</div>
          <a href="#worlds-card" class="value world-link${noWorld ? " needs" : ""}" title="Manage worlds"><span id="world-link-text">${noWorld ? "Choose a world" : escapeHtml(versionState.runningLevel || selectedLevel)}</span></a>
        </div>
        <div>
          <div class="label">Version</div>
          <div id="stat-version" class="value">${safeVersion}</div>
        </div>
        <div class="stat-ping">
          <div class="label">Ping</div>
          <div id="stat-latency" class="value">—</div>
        </div>
      </div>
      <div class="hero-startup" id="startup-card" hidden>
        <div class="startup-head">
          <h2 id="startup-title" class="startup-title">Starting Minecraft server…</h2>
          <span id="startup-step" class="startup-step"></span>
        </div>
        <ol class="startup-steps" id="startup-steps" aria-label="Startup progress">
          <li data-phase="preparing"><span class="seg-bar"><span class="seg-fill"></span></span><span class="seg-label">Preparing</span></li>
          <li data-phase="downloading"><span class="seg-bar"><span class="seg-fill"></span></span><span class="seg-label">Downloading</span></li>
          <li data-phase="starting"><span class="seg-bar"><span class="seg-fill"></span></span><span class="seg-label">Starting</span></li>
          <li data-phase="world"><span class="seg-bar"><span class="seg-fill"></span></span><span class="seg-label">Loading world</span></li>
        </ol>
        <div class="startup-foot">
          <p id="startup-detail" class="hint"></p>
          <button id="startup-log-toggle" class="link-btn" type="button" aria-expanded="false" aria-controls="startup-log" hidden>View log</button>
        </div>
        <div id="startup-error" class="inline-notice err"></div>
        <pre id="startup-log" class="startup-log" hidden></pre>
      </div>
        <div class="hero-actions">
        <button id="refresh-btn" type="button" title="Refresh now">
          <span class="dot"></span>
          <span id="stat-checked">Checking…</span>
        </button>
        <button id="hero-manage-btn" class="locked-only" type="button" aria-expanded="${noWorld ? "true" : "false"}" aria-controls="worlds-card">Manage</button>
        </div>
      </div>` : ""}
    </header>

    <div id="error-banner" class="error-banner" role="alert"></div>

    ${setupSectionHtml}

    <div class="dashboard-grid">
      <div class="connection-column">
        ${unlocked ? "" : joinCardHtml}
        <section class="card${noWorld ? " needs-world" : ""}" id="worlds-card">
          <div class="card-head">
            <h2 class="card-title"><span class="locked-only">Manage server</span><span class="admin-only">Worlds &amp; versions</span></h2>
            <div class="actions">
              ${passwordConfigured ? '<button id="admin-lock-btn" class="admin-only" type="button">Lock</button>' : ""}
            </div>
          </div>
          <div id="no-world-banner" class="inline-notice warn${noWorld ? " visible" : ""}" role="alert">${escapeHtml(noWorldBannerText)}</div>
          ${lockBoxHtml}
          <div id="world-tools" class="world-tools admin-only">
            <div class="tool-tabs admin-only" role="group" aria-label="World tools">
              <button type="button" class="tool-tab" data-world-tab="saved" aria-pressed="true" aria-controls="world-saved">Saved worlds</button>
              <button type="button" class="tool-tab" data-world-tab="create" aria-pressed="false" aria-controls="world-create-form">New world</button>
              <button type="button" class="tool-tab" data-world-tab="import" aria-pressed="false" aria-controls="world-import-form">Import .zip</button>
            </div>
            <div id="world-notice" class="inline-notice" role="status"></div>
            <div id="upload-progress-wrap" class="progress-wrap">
              <div class="import-progress-head">
                <div id="upload-progress-label" class="world-sub" role="status"></div>
                <button id="world-import-cancel" type="button">Cancel import</button>
              </div>
              <div class="progress-track"><div id="upload-progress-fill" class="progress-fill"></div></div>
            </div>
            <div id="world-saved" class="world-panel">
              ${versionPickerHtml}
              <div id="worlds-list" class="world-list">
                <div class="hint">Loading worlds…</div>
              </div>
              <button id="worlds-expand-btn" class="worlds-expand" type="button" aria-controls="worlds-list" aria-expanded="false" hidden>Show all worlds</button>
              <button id="quick-import-btn" class="quick-import admin-only" type="button">
                <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 15V3m-5 5 5-5 5 5M4 15v4a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-4"/></svg>
                <span>Drop a world <code>.zip</code> here or <strong>browse</strong><small>Java Edition saves · convert Bedrock worlds at chunker.app first</small></span>
              </button>
            </div>
            <form id="world-create-form" class="import-form world-panel admin-only" hidden>
              <div class="label">Create new world on <span id="new-world-version">${escapeHtml(displayNewWorldVersion)}</span></div>
              <p class="hint">Generates a fresh world on the next restart. Existing worlds stay saved so you can switch back anytime.</p>
              <div class="form-row">
                <div class="field">
                  <label class="label" for="new-world-name">World name</label>
                  <input id="new-world-name" type="text" placeholder="e.g. survival-2" maxlength="64" pattern="[A-Za-z0-9][A-Za-z0-9_\\-]{0,63}" aria-describedby="new-world-name-hint" required>
                  <p class="hint" id="new-world-name-hint">Letters, numbers, hyphens and underscores. Spaces become hyphens.</p>
                </div>
                <div class="field">
                  <label class="label" for="new-world-type">World type</label>
                  <select id="new-world-type">
                    <option value="DEFAULT">Default</option>
                    <option value="FLAT">Superflat</option>
                    <option value="LARGEBIOMES">Large Biomes</option>
                    <option value="AMPLIFIED">Amplified</option>
                  </select>
                </div>
              </div>
              ${
                versionOptions.length > 1
                  ? `<div class="form-row">
                <div class="field">
                  <label class="label" for="new-world-version-select">Minecraft version</label>
                  <select id="new-world-version-select">${newWorldVersionOptionsHtml}</select>
                </div>
                <div class="field">
                  <label class="label" for="new-world-seed">Seed (optional)</label>
                  <input id="new-world-seed" type="text" placeholder="Leave blank for a random seed" maxlength="128">
                </div>
              </div>`
                  : `<div class="field">
                <label class="label" for="new-world-seed">Seed (optional)</label>
                <input id="new-world-seed" type="text" placeholder="Leave blank for a random seed" maxlength="128">
              </div>`
              }
              <div class="actions">
                <button id="world-create-btn" class="primary" type="submit">${versionState.canRestart ? "Create &amp; restart" : "Create world"}</button>
              </div>
            </form>

            <form id="world-import-form" class="import-form world-panel admin-only" hidden>
              <div class="label">Import existing world (.zip)</div>
              <p class="hint">Importing adds a saved world without restarting your server. Maximum ${maxUploadLabel}.</p>
              <div id="world-drop-zone" class="drop-zone">
                <div class="form-row">
                  <div class="field">
                    <label class="label" for="world-file">World .zip file</label>
                    <input id="world-file" type="file" accept=".zip,application/zip" required>
                  </div>
                  <div class="field">
                    <label class="label" for="world-name">World name</label>
                    <input id="world-name" type="text" placeholder="e.g. castle-world" maxlength="64" pattern="[A-Za-z0-9][A-Za-z0-9_\\-]{0,63}" aria-describedby="world-name-hint" required>
                    <p class="hint" id="world-name-hint">Letters, numbers, hyphens and underscores. Spaces become hyphens.</p>
                  </div>
                </div>
                <p class="hint" style="margin-top:8px;">
                  On Windows, zip your world folder from <code>%appdata%\\.minecraft\\saves</code> and drop or choose the <code>.zip</code> here.
                  Bedrock worlds must be converted to Java at <a href="https://chunker.app" target="_blank" rel="noopener noreferrer">chunker.app</a> first.
                </p>
              </div>

              <div class="actions">
                <button id="world-import-btn" class="primary" type="submit">Import world</button>
                <button id="world-import-dismiss" type="button">Cancel</button>
              </div>
            </form>
          </div>
        </section>
        <section class="card" id="server-settings-card">
          <div class="card-head">
            <h2 class="card-title" id="server-settings-title">Server settings</h2>
          </div>
          <table class="settings-table" aria-labelledby="server-settings-title">
            <tbody>
              <tr><th scope="row">Server type</th><td>${safeType}</td></tr>
              <tr><th scope="row">Game mode</th><td id="settings-mode"${modeTitleAttr}><select id="settings-mode-select" class="setting-select" aria-label="Game mode">${modeOptionsHtml}</select></td></tr>
              <tr><th scope="row">Difficulty</th><td id="settings-difficulty"${difficultyTitleAttr}><select id="settings-difficulty-select" class="setting-select" aria-label="Difficulty">${difficultyOptionsHtml}</select></td></tr>
              <tr><th scope="row">Memory</th><td>${safeMemory}</td></tr>
              <tr><th scope="row">Max players</th><td id="settings-max-players">${safeMaxPlayers}</td></tr>
            </tbody>
          </table>
          <div id="settings-notice" class="inline-notice" role="status"></div>
          <p class="hint">Change type, memory or max players in Pockets <strong>Runtime variables</strong>.</p>
        </section>
      </div>
      <div class="server-column">
        ${playersSectionHtml}
        ${unlocked ? joinCardHtml : ""}
        <section class="card admin-only" id="access-card">
          <div class="card-head">
            <h2 class="card-title">Player access</h2>
          </div>
          <div class="access-groups">
            <div id="access-notice" class="inline-notice" role="status"></div>
            <div class="access-group">
              <div class="access-head">
                <span class="label">Whitelist</span>
                <button id="whitelist-toggle-btn" type="button" class="toggle-pill${whitelistEnabled ? " active" : ""}" data-enabled="${whitelistEnabled ? "true" : "false"}" aria-pressed="${whitelistEnabled ? "true" : "false"}">${whitelistEnabled ? "On · Turn off" : "Off · Turn on"}</button>
              </div>
              <div id="whitelist-chips" class="player-chips">${renderInitialChips(initialAccess && initialAccess.whitelist, "whitelist", "No whitelisted players yet.")}</div>
              <form id="whitelist-add-form" class="inline-add-form" autocomplete="off">
                <input id="whitelist-add-input" type="text" placeholder="Add Minecraft username" maxlength="16" aria-label="Add player to whitelist">
                <button type="submit">Add</button>
              </form>
            </div>
            <div class="access-group">
              <div class="access-head">
                <span class="label">Operators</span>
              </div>
              <div id="ops-chips" class="player-chips">${renderInitialChips(initialAccess && initialAccess.ops, "op", "No operators yet.")}</div>
              <form id="ops-add-form" class="inline-add-form" autocomplete="off">
                <input id="ops-add-input" type="text" placeholder="Add Minecraft username" maxlength="16" aria-label="Add server operator">
                <button type="submit">Add</button>
              </form>
            </div>
          </div>
        </section>
      </div>
    </div>

    <footer class="footer">
      <span>Powered by <a href="https://github.com/itzg/docker-minecraft-server" target="_blank" rel="noopener noreferrer">itzg/docker-minecraft-server</a></span>
      <a class="edition-mark" href="https://github.com/runpockets/pockets" target="_blank" rel="noopener noreferrer" title="Powered by Pockets">
        <img src="/brand/pockets-edition-dark.svg" alt="Pockets Edition" width="156" height="28">
      </a>
    </footer>
  </main>

  <dialog id="switch-dialog" class="upgrade-dialog" aria-labelledby="switch-title" aria-describedby="switch-impact">
    <form id="switch-form" class="upgrade-dialog-stack">
      <h3 id="switch-title">Switch world?</h3>
      <div class="switch-route">
        <div><span class="label">Current</span><strong id="switch-from"></strong></div>
        <div><span class="label">Next</span><strong id="switch-to"></strong></div>
      </div>
      <p class="hint" id="switch-impact"></p>
      <div id="switch-warning" class="upgrade-warning" hidden></div>
      <div class="upgrade-option-box" id="upgrade-options" hidden>
        <label class="checkbox-row" for="upgrade-backup-check">
          <input id="upgrade-backup-check" type="checkbox" checked>
          <span>Back up this world before upgrading</span>
        </label>
        <div id="upgrade-backup-name-wrap" class="field">
          <label class="label" for="upgrade-backup-name">Backup world name</label>
          <input id="upgrade-backup-name" type="text" maxlength="64" pattern="[A-Za-z0-9][A-Za-z0-9_\\-]{0,63}">
          <p class="hint">The copy stays playable on the original version.</p>
        </div>
      </div>
      <div id="switch-error" class="inline-notice err" role="alert"></div>
      <div class="actions">
        <button id="switch-cancel" type="button" autofocus>Cancel</button>
        <button id="switch-confirm" class="primary" type="submit">Switch &amp; restart</button>
      </div>
    </form>
  </dialog>

  <dialog id="confirm-dialog" class="upgrade-dialog" aria-labelledby="confirm-title" aria-describedby="confirm-text">
    <form method="dialog" class="upgrade-dialog-stack">
      <h3 id="confirm-title"></h3>
      <p class="hint" id="confirm-text"></p>
      <div class="actions">
        <button value="cancel" autofocus>Cancel</button>
        <button id="confirm-alt" value="alt" hidden></button>
        <button id="confirm-ok" value="ok"></button>
      </div>
    </form>
  </dialog>

  <dialog id="motd-dialog" class="upgrade-dialog" aria-labelledby="motd-dialog-title">
    <form id="motd-form" class="upgrade-dialog-stack">
      <h3 id="motd-dialog-title">Message of the day</h3>
      <div class="field">
        <label class="label" for="motd-line1">Server title</label>
        <input id="motd-line1" type="text" maxlength="120" placeholder="${motdFields("").title}" autocomplete="off">
      </div>
      <div class="field">
        <label class="label" for="motd-line2">Subtitle (optional)</label>
        <input id="motd-line2" type="text" maxlength="120" placeholder="Add a welcome message" autocomplete="off">
      </div>
      <p class="hint">Edits update the dashboard header and the message in Minecraft’s server list. Clear both fields to restore the default message.</p>
      <div id="motd-pending-note" class="inline-notice" role="status"></div>
      <div id="motd-warning" class="upgrade-warning" hidden></div>
      <p id="motd-restart-hint" class="hint"></p>
      <div id="motd-error" class="inline-notice err" role="alert"></div>
      <div class="actions">
        <button id="motd-cancel" type="button">Cancel</button>
        <button id="motd-save-later" type="button" hidden>Save for later</button>
        <button id="motd-save-btn" class="primary" type="submit">Save &amp; restart</button>
      </div>
    </form>
  </dialog>

  <dialog id="datapacks-dialog" class="upgrade-dialog datapacks-dialog" aria-labelledby="dp-dialog-title">
    <div class="upgrade-dialog-stack">
      <div class="dp-head">
        <div class="dp-title-group">
          <h3 id="dp-dialog-title">Datapacks</h3>
          <span id="dp-world-tag" class="tag version"></span>
          <span id="dp-active-tag" class="tag active" hidden>Active</span>
        </div>
        <div class="actions">
          <button id="dp-reload-btn" type="button" hidden>Reload</button>
          <button id="dp-close-btn" type="button">Close</button>
        </div>
      </div>

      <input id="dp-file-input" type="file" accept=".zip,application/zip" multiple hidden>
      <button id="dp-drop-btn" class="quick-import dp-drop-zone" type="button">
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 15V3m-5 5 5-5 5 5M4 15v4a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-4"/></svg>
        <span>Drop a datapack <code>.zip</code> here or <strong>browse</strong><small id="dp-drop-hint">Installs into this world's datapacks folder · nested folders are unwrapped automatically</small></span>
      </button>

      <div id="dp-progress-wrap" class="progress-wrap">
        <div id="dp-progress-label" class="world-sub">Uploading…</div>
        <div class="progress-track"><div id="dp-progress-fill" class="progress-fill"></div></div>
      </div>

      <div id="dp-notice" class="inline-notice" role="status"></div>

      <div id="dp-log-box" class="dp-log-box" hidden>
        <div class="label">Recent reload warnings / errors</div>
        <pre id="dp-log-pre" class="startup-log"></pre>
      </div>

      <p id="dp-mode-hint" class="hint" hidden></p>
      <div id="dp-list" class="dp-list"></div>
    </div>
  </dialog>

  <script>
    (function () {
      var EULA_ACCEPTED = ${config.eulaAccepted ? "true" : "false"};
      var banner = document.getElementById("error-banner");
      var addrEl = document.getElementById("server-address");
      var refreshBtn = document.getElementById("refresh-btn");
      var serverStatus = document.getElementById("server-status");
      var statusText = document.getElementById("status-text");
      var motdEl = document.getElementById("motd");
      var iconEl = document.getElementById("server-icon");
      var playersStat = document.getElementById("stat-players");
      var versionStat = document.getElementById("stat-version");
      var latencyStat = document.getElementById("stat-latency");
      var checkedStat = document.getElementById("stat-checked");
      var playersList = document.getElementById("players-list");
      var playerState = document.getElementById("player-state");
      var playersEmpty = document.getElementById("players-empty");
      var playersCount = document.getElementById("players-count");
      var playersLastSeen = document.getElementById("players-last-seen");
      var playersInvite = document.getElementById("players-invite-btn");
      var playersNotice = document.getElementById("players-notice");
      var playerMsgForm = document.getElementById("player-message-form");
      var playerMsgTarget = document.getElementById("player-msg-target");
      var playerMsgInput = document.getElementById("player-msg-input");
      var playerMsgBtn = document.getElementById("player-msg-btn");
      var playerMsgStyleBtns = document.querySelectorAll("[data-msg-style]");
      var heroCard = document.getElementById("live-status-card");
      var heroJoin = document.getElementById("hero-join");
      var heroAddrEl = document.getElementById("hero-address");
      var heroAddrLabel = document.getElementById("hero-address-label");
      var skinStates = {};
      var lastPresence = null;
      var lastCheckedAt = 0;
      var lastAccess = null;
      var MAX_UPLOAD_BYTES = ${maxUploadBytes};
      var MAX_UPLOAD_LABEL = "${maxUploadLabel}";

      ${motdFields.toString()}
      var defaultServerTitle = motdFields("").title;
      var serverNameEl = document.getElementById("server-name");
      var configuredMotd = ${JSON.stringify(configuredMotd).replace(/</g, "\\u003c")};
      var motdPendingRestart = ${motdPendingRestart ? "true" : "false"};
      var lastOnlinePlayers = 0;
      var motdEditBtn = document.getElementById("motd-edit-btn");
      var motdDialog = document.getElementById("motd-dialog");
      var motdForm = document.getElementById("motd-form");
      var motdLine1 = document.getElementById("motd-line1");
      var motdLine2 = document.getElementById("motd-line2");
      var motdPendingNote = document.getElementById("motd-pending-note");
      var motdWarning = document.getElementById("motd-warning");
      var motdRestartHint = document.getElementById("motd-restart-hint");
      var motdError = document.getElementById("motd-error");
      var motdCancel = document.getElementById("motd-cancel");
      var motdSaveLater = document.getElementById("motd-save-later");
      var motdSaveBtn = document.getElementById("motd-save-btn");

      function syncMotdEditBtn() {
        if (!motdEditBtn) return;
        motdEditBtn.classList.toggle("pending", Boolean(motdPendingRestart));
        motdEditBtn.title = motdPendingRestart
          ? "Message of the day saved — applies on next restart"
          : "Edit message of the day";
        motdEditBtn.disabled = Boolean(typeof pendingSwitch !== "undefined" && pendingSwitch);
      }

      function applyServerName(motd) {
        var fields = motdFields(motd);
        serverNameEl.textContent = fields.title;
        return fields.subtitle;
      }

      function setPageTitle(text) {
        var name = serverNameEl.textContent;
        document.title = text ? text + " · " + (name === defaultServerTitle ? "Minecraft" : name.slice(0, 40)) : "Minecraft Server — Pockets Edition";
      }

      // Resolves true only when the person confirms; Escape and Cancel both count as no.
      // With altAction there are two ways to go ahead, and the result is "ok" or "alt".
      function askConfirm(title, text, action, kind, altAction) {
        var alt = document.getElementById("confirm-alt");
        alt.hidden = !altAction;
        alt.textContent = altAction || "";
        var dialog = document.getElementById("confirm-dialog");
        var ok = document.getElementById("confirm-ok");
        document.getElementById("confirm-title").textContent = title;
        document.getElementById("confirm-text").textContent = text;
        ok.textContent = action;
        ok.className = kind || "primary";
        dialog.returnValue = "";
        dialog.showModal();
        return new Promise(function (resolve) {
          dialog.addEventListener("close", function () { resolve(dialog.returnValue === "ok" || dialog.returnValue === "alt" ? dialog.returnValue : false); }, { once: true });
        });
      }

      // Spaces become hyphens as you type; anything else that isn't allowed gets a specific message.
      function bindWorldName(input) {
        if (!input) return;
        input.addEventListener("input", function () {
          if (/\\s/.test(input.value)) {
            var at = input.selectionStart;
            input.value = input.value.replace(/\\s/g, "-");
            input.setSelectionRange(at, at);
          }
          var v = input.value;
          input.setCustomValidity(!v || /^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(v) ? ""
            : /^[^A-Za-z0-9]/.test(v) ? "Start the name with a letter or number."
            : "Use only letters, numbers, hyphens and underscores.");
        });
      }
      ["new-world-name", "world-name", "upgrade-backup-name"].forEach(function (id) {
        bindWorldName(document.getElementById(id));
      });

      function setServerStatus(kind, text) {
        serverStatus.className = kind;
        if (statusText.textContent !== text) statusText.textContent = text;
      }

      function formatDuration(ms) {
        var m = Math.max(0, Math.floor(ms / 60000));
        if (m < 1) return "<1m";
        if (m < 60) return m + "m";
        var h = Math.floor(m / 60);
        if (h < 24) return h + "h " + (m % 60) + "m";
        return Math.floor(h / 24) + "d " + (h % 24) + "h";
      }

      function formatAgo(iso) {
        var ms = Date.now() - Date.parse(iso);
        if (!(ms >= 0)) return "recently";
        if (ms < 60000) return "just now";
        return formatDuration(ms) + " ago";
      }

      var addingPlayer = "";
      if (playersList) playersList.addEventListener("click", function (e) {
        var btn = e.target.closest("[data-whitelist-add]");
        if (!btn || btn.disabled) return;
        addingPlayer = btn.dataset.whitelistAdd;
        sendAccessUpdate({ action: "whitelist-add", player: addingPlayer }, [btn], function () {
          addingPlayer = "";
          (playersList.querySelector("[data-whitelist-add]") || refreshBtn).focus({ preventScroll: true });
        }, playersNotice, function () { addingPlayer = ""; });
      });

      var playerMsgStyle = "chat";
      var lastMessageTargetsKey = "";
      var sendingPlayerMsg = false;
      var missingRecipient = false;

      function syncPlayerMsgPlaceholder() {
        if (!playerMsgInput) return;
        var target = playerMsgTarget ? playerMsgTarget.value : "";
        if (playerMsgStyle === "banner") {
          playerMsgInput.placeholder = target ? "Show banner to " + target + "…" : "Announce on screen to everyone…";
        } else {
          playerMsgInput.placeholder = target ? "Whisper to " + target + "…" : "Message everyone in chat…";
        }
      }

      function syncPlayerMsgTargets(players, total) {
        if (!playerMsgForm) return;
        var hasPlayers = total > 0;
        playerMsgForm.hidden = !hasPlayers;
        if (!playerMsgTarget) return;
        var names = [];
        var seen = new Set();
        (players || []).forEach(function (p) {
          if (!p || typeof p.name !== "string" || !/^[A-Za-z0-9_]{1,16}$/.test(p.name)) return;
          var key = p.name.toLowerCase();
          if (seen.has(key)) return;
          seen.add(key);
          names.push(p.name);
        });
        var nextKey = names.join("\\n");
        if (nextKey !== lastMessageTargetsKey) {
          var prevTarget = playerMsgTarget.value;
          lastMessageTargetsKey = nextKey;
          playerMsgTarget.textContent = "";
          var allOpt = document.createElement("option");
          allOpt.value = "";
          allOpt.textContent = "To: Everyone";
          playerMsgTarget.appendChild(allOpt);
          names.forEach(function (name) {
            var opt = document.createElement("option");
            opt.value = name;
            opt.textContent = "To: " + name;
            playerMsgTarget.appendChild(opt);
          });
          // A status sample can omit an online player. Never widen a private draft's audience.
          missingRecipient = Boolean(prevTarget && !names.includes(prevTarget));
          if (missingRecipient) {
            var missing = document.createElement("option");
            missing.value = prevTarget;
            missing.textContent = "To: " + prevTarget + " (unavailable)";
            missing.disabled = true;
            playerMsgTarget.appendChild(missing);
          }
          playerMsgTarget.value = prevTarget;
          playerMsgBtn.disabled = sendingPlayerMsg || missingRecipient;
          syncPlayerMsgPlaceholder();
        }
      }

      playerMsgStyleBtns.forEach(function (btn) {
        btn.addEventListener("click", function () {
          var nextStyle = btn.dataset.msgStyle === "banner" ? "banner" : "chat";
          playerMsgStyle = nextStyle;
          playerMsgStyleBtns.forEach(function (b) {
            b.setAttribute("aria-pressed", b.dataset.msgStyle === nextStyle ? "true" : "false");
          });
          syncPlayerMsgPlaceholder();
          if (playerMsgInput) playerMsgInput.focus({ preventScroll: true });
        });
      });

      if (playerMsgTarget) {
        playerMsgTarget.addEventListener("change", function () {
          missingRecipient = false;
          playerMsgBtn.disabled = sendingPlayerMsg;
          syncPlayerMsgPlaceholder();
        });
      }

      if (playerMsgForm) {
        playerMsgForm.addEventListener("submit", function (e) {
          e.preventDefault();
          if (sendingPlayerMsg || missingRecipient || !playerMsgInput || !playerMsgTarget || playerMsgForm.hidden) return;
          var text = playerMsgInput.value.replace(/[\\r\\n\\t]+/g, " ").trim();
          if (!text) {
            playerMsgInput.focus();
            return;
          }
          var target = playerMsgTarget.value;
          sendingPlayerMsg = true;
          var controls = [playerMsgInput, playerMsgTarget, playerMsgBtn].concat(Array.prototype.slice.call(playerMsgStyleBtns));
          controls.forEach(function (el) { if (el) el.disabled = true; });
          if (playerMsgBtn) playerMsgBtn.textContent = "Sending…";
          setInlineNotice(playersNotice, "", "");
          fetch("/api/message", {
            method: "POST",
            headers: { "Content-Type": "application/json", Accept: "application/json" },
            body: JSON.stringify({ message: text, target: target, style: playerMsgStyle }),
          })
            .then(function (res) {
              return res.json().then(function (body) {
                if (!res.ok) {
                  handleLockedResponse(res.status);
                  throw new Error((body && body.error) || "HTTP " + res.status);
                }
                return body;
              });
            })
            .then(function (body) {
              playerMsgInput.value = "";
              if (body && body.message) {
                var partial = body.style === "banner" && !body.bannerSent;
                setInlineNotice(playersNotice, partial ? "warn" : "ok", body.message);
              }
            })
            .catch(function (err) {
              setInlineNotice(playersNotice, "err", err && err.message ? err.message : "Could not send message.");
            })
            .finally(function () {
              sendingPlayerMsg = false;
              controls.forEach(function (el) { if (el) el.disabled = false; });
              playerMsgBtn.disabled = missingRecipient;
              playerMsgBtn.textContent = "Send";
              if (playerMsgForm && !playerMsgForm.hidden && playerMsgInput) playerMsgInput.focus({ preventScroll: true });
            });
        });
      }

      var inviteAddress = "";
      var inviteLabel = playersInvite && playersInvite.querySelector("span");
      var publicAddr = document.getElementById("playit-address");

      // Only fall back to a device or LAN address supplied by the server.
      function syncHeroAddress() {
        if (!heroAddrEl || !heroJoin) return;
        var paused = Boolean(tunnelToggleBtn && tunnelToggleBtn.getAttribute("data-paused") === "true");
        var choice = publicAddr && !paused ? "public" : savedLanAddress ? "lan" : addrEl ? "local" : "";
        heroAddrEl.textContent = choice === "public" ? publicAddr.textContent.trim()
          : choice === "lan" ? savedLanAddress
          : addrEl ? addrEl.textContent.trim() : "";
        heroJoin.parentElement.hidden = !heroAddrEl.textContent;
        var label = choice === "public" ? "Public" : choice === "lan" ? "Home Wi-Fi" : heroJoin.dataset.localLabel;
        heroAddrLabel.textContent = choice
          ? (document.body.classList.contains("is-down") ? "Not joinable right now · " : "Join address · ") + label
          : "";
        // Alongside a public address, also surface a saved LAN address for friends on the same Wi-Fi.
        var heroLan = document.getElementById("hero-lan");
        var heroLanAddr = document.getElementById("hero-lan-address");
        var showLan = choice === "public" && Boolean(savedLanAddress);
        if (heroLan) heroLan.hidden = !showLan;
        if (heroLanAddr) heroLanAddr.textContent = showLan ? savedLanAddress : "";

        // The dashboard host may be a loopback address or an HTTPS proxy, neither is an invite.
        var nextInvite = choice === "local" && heroJoin.dataset.localKind !== "lan" ? "" : heroAddrEl.textContent.trim();
        if (inviteLabel && (inviteAddress !== nextInvite || !inviteLabel.textContent)) {
          inviteAddress = nextInvite;
          inviteLabel.textContent = inviteAddress ? "Copy invite address" : "Set up sharing";
        }
      }

      bindCopyButton(document.getElementById("hero-copy-btn"), heroAddrEl);
      if (playersInvite) playersInvite.addEventListener("click", function () {
        if (inviteAddress) {
          copyTextValue(inviteAddress, inviteLabel, "Copy invite address");
          return;
        }
        var resume = tunnelToggleBtn && tunnelToggleBtn.dataset.paused === "true";
        selectAddrTab(resume ? "public" : "lan", true);
        joinCard.scrollIntoView({ block: "center" });
        if (resume) tunnelToggleBtn.focus({ preventScroll: true });
        else if (!document.body.classList.contains("locked")) openLanEditor();
      });
      bindCopyButton(document.getElementById("hero-lan-copy-btn"), document.getElementById("hero-lan-address"));

      var addrTabs = Array.prototype.slice.call(document.querySelectorAll("[data-addr-tab]"));
      function selectAddrTab(key, focus) {
        addrTabs.forEach(function (tab) {
          var on = tab.getAttribute("data-addr-tab") === key;
          tab.setAttribute("aria-selected", String(on));
          tab.tabIndex = on ? 0 : -1;
          var panel = document.getElementById(tab.getAttribute("aria-controls"));
          if (panel) panel.hidden = !on;
          if (on && focus) tab.focus();
        });
      }
      addrTabs.forEach(function (tab) {
        tab.addEventListener("click", function () {
          selectAddrTab(tab.getAttribute("data-addr-tab"));
        });
        tab.addEventListener("keydown", function (e) {
          if (e.key !== "ArrowRight" && e.key !== "ArrowLeft") return;
          e.preventDefault();
          var visible = addrTabs.filter(function (t) { return t.offsetParent !== null; });
          var idx = visible.indexOf(tab);
          var next = visible[(idx + (e.key === "ArrowRight" ? 1 : visible.length - 1)) % visible.length];
          if (next) selectAddrTab(next.getAttribute("data-addr-tab"), true);
        });
      });

      function showError(msg) {
        if (!msg) {
          banner.textContent = "";
          banner.classList.remove("visible");
          return;
        }
        banner.textContent = msg;
        banner.classList.add("visible");
      }

      window.addEventListener("error", function (e) {
        showError("Dashboard error: " + (e && e.message ? e.message : "unexpected failure"));
      });

      function fallbackCopy(text) {
        var ta = document.createElement("textarea");
        ta.value = text;
        ta.setAttribute("readonly", "");
        ta.style.position = "fixed";
        ta.style.top = "-1000px";
        document.body.appendChild(ta);
        ta.select();
        var ok = false;
        try {
          ok = document.execCommand("copy");
        } catch (_err) {
          ok = false;
        }
        document.body.removeChild(ta);
        return ok;
      }

      function bindCopyButton(btn, targetEl) {
        if (!btn || !targetEl) return;
        var label = btn.querySelector("span");
        btn.addEventListener("click", function () {
          copyTextValue(targetEl.textContent, label, "Copy");
        });
      }

      bindCopyButton(document.getElementById("copy-btn"), addrEl);
      bindCopyButton(document.getElementById("copy-lan-btn"), document.getElementById("lan-address"));
      bindCopyButton(document.getElementById("copy-playit-btn"), document.getElementById("playit-address"));

      var lanBox = document.getElementById("lan-box");
      var lanAddrEl = document.getElementById("lan-address");
      var lanAddBtn = document.getElementById("lan-add-btn");
      var lanEditBtn = document.getElementById("lan-edit-btn");
      var lanEditForm = document.getElementById("lan-edit-form");
      var lanInput = document.getElementById("lan-address-input");
      var lanSaveBtn = document.getElementById("lan-save-btn");
      var lanClearBtn = document.getElementById("lan-clear-btn");
      var lanCancelBtn = document.getElementById("lan-cancel-btn");
      var lanNotice = document.getElementById("lan-notice");
      var savedLanAddress = lanAddrEl ? lanAddrEl.textContent.trim()
        : document.getElementById("hero-lan-address")?.textContent.trim() || "";

      function applyLanAddressUi(addr) {
        savedLanAddress = String(addr || "").trim();
        var has = Boolean(savedLanAddress);
        if (lanAddrEl) lanAddrEl.textContent = savedLanAddress;
        if (lanInput && (!lanEditForm || lanEditForm.hidden)) lanInput.value = savedLanAddress;
        if (lanBox) lanBox.hidden = !has;
        if (lanAddBtn) lanAddBtn.hidden = has || Boolean(lanEditForm && !lanEditForm.hidden);
        if (lanClearBtn) lanClearBtn.hidden = !has;
        var lanEmptyNote = document.querySelector(".lan-empty");
        if (lanEmptyNote) lanEmptyNote.hidden = has;
        syncHeroAddress();
      }

      function openLanEditor(keepDraft) {
        if (!lanEditForm) return;
        setInlineNotice(lanNotice, "", "");
        if (lanInput && keepDraft !== true) lanInput.value = savedLanAddress;
        lanEditForm.hidden = false;
        if (lanAddBtn) lanAddBtn.hidden = true;
        if (lanInput) lanInput.focus();
      }

      function closeLanEditor() {
        if (!lanEditForm) return;
        lanEditForm.hidden = true;
        setInlineNotice(lanNotice, "", "");
        applyLanAddressUi(savedLanAddress);
      }

      function saveLanAddress(nextValue) {
        if (lanSaveBtn) lanSaveBtn.disabled = true;
        if (lanClearBtn) lanClearBtn.disabled = true;
        setInlineNotice(lanNotice, "", "");
        fetch("/api/lan", {
          method: "POST",
          headers: { "Content-Type": "application/json", Accept: "application/json" },
          body: JSON.stringify({ address: nextValue }),
        })
          .then(function (res) {
            handleLockedResponse(res.status, "lan");
            return res.json().then(function (body) {
              if (!res.ok) throw new Error((body && body.error) || "HTTP " + res.status);
              return body;
            });
          })
          .then(function (body) {
            savedLanAddress = (body && body.lanAddress) || "";
            closeLanEditor();
          })
          .catch(function (err) {
            setInlineNotice(lanNotice, "err", err && err.message ? err.message : "Could not save LAN address.");
          })
          .then(function () {
            if (lanSaveBtn) lanSaveBtn.disabled = false;
            if (lanClearBtn) lanClearBtn.disabled = false;
          });
      }

      if (lanAddBtn) lanAddBtn.addEventListener("click", openLanEditor);
      var lanUnlockHint = document.getElementById("lan-unlock-hint");
      if (lanUnlockHint) {
        lanUnlockHint.addEventListener("click", function () {
          flashLock("Enter the dashboard password to save a LAN address.", "lan");
        });
      }
      if (lanEditBtn) lanEditBtn.addEventListener("click", openLanEditor);
      if (lanCancelBtn) lanCancelBtn.addEventListener("click", closeLanEditor);
      if (lanClearBtn) {
        lanClearBtn.addEventListener("click", function () {
          saveLanAddress("");
        });
      }
      if (lanEditForm) {
        lanEditForm.addEventListener("submit", function (e) {
          e.preventDefault();
          saveLanAddress(lanInput ? lanInput.value.trim() : "");
        });
      }

      function applySkin(avatar, id) {
        var state = skinStates[id];
        if (state && state.ready) {
          var url = 'url("/api/avatar/' + id + '")';
          avatar.classList.add("skin");
          if (state.hat) {
            avatar.classList.add("hat");
            avatar.style.backgroundImage = url + ", " + url;
          } else {
            avatar.style.backgroundImage = url;
          }
          return;
        }
        if (state) return;
        state = skinStates[id] = { ready: false, hat: false };
        var img = new Image();
        img.onload = function () {
          state.ready = true;
          state.hat = img.naturalHeight === 64;
          var nodes = document.querySelectorAll('.avatar[data-player-id="' + id + '"]');
          for (var i = 0; i < nodes.length; i++) applySkin(nodes[i], id);
        };
        img.onerror = function () {
          // Keep the default face; retry on a later refresh in case Mojang was briefly unreachable.
          setTimeout(function () { delete skinStates[id]; }, 5 * 60 * 1000);
        };
        img.src = "/api/avatar/" + id;
      }

      function renderPlayers(sample, online, max, presence) {
        if (!playersList) return;
        var players = (Array.isArray(sample) ? sample : []).map(function (p) {
          return typeof p === "string" ? { name: p, id: null } : p;
        }).filter(function (p) {
          return p && typeof p.name === "string";
        });
        var total = typeof online === "number" ? online : players.length;
        var sessions = {};
        ((presence && presence.online) || []).forEach(function (s) {
          if (s && typeof s.name === "string") sessions[s.id ? "id:" + s.id : "name:" + s.name.toLowerCase()] = s;
        });

        if (playersCount) {
          playersCount.textContent = String(total) + " / " + String(max || "—");
          playersCount.className = total > 0 ? "badge online" : "badge neutral";
        }

        // The list is rebuilt on every poll; put keyboard focus back where it was.
        var focusedAdd = playersList.contains(document.activeElement) ? document.activeElement.dataset.whitelistAdd : "";
        playersList.textContent = "";
        players.forEach(function (p) {
          var session = sessions[p.id ? "id:" + p.id : "name:" + p.name.toLowerCase()];
          var row = document.createElement("div");
          row.className = "player";
          row.title = p.name;
          var avatar = document.createElement("span");
          avatar.className = "avatar";
          avatar.setAttribute("role", "img");
          avatar.setAttribute("aria-label", p.name + "'s avatar");
          if (p.id && /^[0-9a-f]{32}$/.test(p.id)) {
            avatar.setAttribute("data-player-id", p.id);
            applySkin(avatar, p.id);
          }
          var main = document.createElement("span");
          main.className = "player-main";
          var name = document.createElement("span");
          name.className = "player-name";
          name.textContent = p.name;
          main.appendChild(name);
          if (session && session.op) {
            var opTag = document.createElement("span");
            opTag.className = "tag op";
            opTag.textContent = "OP";
            opTag.title = "Server operator";
            main.appendChild(opTag);
          }
          row.appendChild(avatar);
          row.appendChild(main);
          if (/^[A-Za-z0-9_]{1,16}$/.test(p.name) && lastAccess && Array.isArray(lastAccess.whitelist) &&
              !lastAccess.whitelist.some(function (n) { return n.toLowerCase() === p.name.toLowerCase(); })) {
            var addBtn = document.createElement("button");
            addBtn.type = "button";
            addBtn.className = "player-add admin-only";
            addBtn.textContent = "Add to whitelist";
            addBtn.setAttribute("aria-label", "Add to whitelist: " + p.name);
            addBtn.dataset.whitelistAdd = p.name;
            addBtn.disabled = addingPlayer === p.name;
            row.appendChild(addBtn);
          }
          if (session && session.since) {
            var since = new Date(session.since);
            var time = document.createElement("span");
            time.className = "player-time";
            time.textContent = formatDuration(Date.now() - since.getTime());
            time.title = "Online since " + since.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
            row.appendChild(time);
          }
          playersList.appendChild(row);
        });

        if (focusedAdd) {
          var refocus = Array.from(playersList.querySelectorAll("[data-whitelist-add]"));
          var same = refocus.find(function (b) { return b.dataset.whitelistAdd === focusedAdd; }) || refocus[0];
          if (same) same.focus({ preventScroll: true });
        }

        var hidden = total - players.length;
        if (hidden > 0 && players.length > 0) {
          var more = document.createElement("div");
          more.className = "player more";
          var moreAvatar = document.createElement("span");
          moreAvatar.className = "avatar more-avatar";
          moreAvatar.textContent = "+" + hidden;
          var moreLabel = document.createElement("span");
          moreLabel.className = "player-name";
          moreLabel.textContent = hidden === 1 ? "1 more player" : hidden + " more players";
          more.appendChild(moreAvatar);
          more.appendChild(moreLabel);
          playersList.appendChild(more);
        }

        if (playersEmpty) {
          playerState.classList.toggle("vacant", total === 0);
          if (total === 0) {
            playersEmpty.textContent = "No players online yet.";
          } else if (players.length === 0) {
            playersEmpty.textContent = total + (total === 1 ? " player is" : " players are") + " online, but the server is hiding their names.";
          } else {
            playersEmpty.textContent = "";
          }
        }
        var lastSeen = total === 0 && presence && presence.lastSeen;
        if (playersLastSeen) {
          playersLastSeen.hidden = !lastSeen;
          playersLastSeen.textContent = "";
          if (lastSeen) {
            var who = document.createElement("strong");
            who.textContent = lastSeen.name;
            playersLastSeen.appendChild(document.createTextNode("Last seen: "));
            playersLastSeen.appendChild(who);
            playersLastSeen.appendChild(document.createTextNode(" · " + formatAgo(lastSeen.at)));
          }
        }
        if (playersInvite) playersInvite.hidden = total !== 0;
        syncPlayerMsgTargets(players, total);
      }

      function renderPlayersOffline(message, max) {
        if (playersList) playersList.textContent = "";
        if (playersLastSeen) playersLastSeen.hidden = true;
        if (playersInvite) playersInvite.hidden = true;
        if (playerMsgForm) playerMsgForm.hidden = true;
        if (playersCount) {
          playersCount.textContent = "— / " + String(max || "—");
          playersCount.className = "badge neutral";
        }
        if (playerState) playerState.classList.remove("vacant");
        if (playersEmpty) playersEmpty.textContent = message;
      }

      function copyTextValue(text, btn, defaultLabel) {
        var mark = function () {
          btn.textContent = "Copied!";
          setTimeout(function () {
            if (btn.textContent === "Copied!") btn.textContent = defaultLabel;
          }, 1600);
        };
        if (window.isSecureContext && navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
          navigator.clipboard.writeText(text).then(mark, function () {
            if (fallbackCopy(text)) mark();
          });
        } else if (fallbackCopy(text)) {
          mark();
        }
      }

      var worldsListEl = document.getElementById("worlds-list");
      var worldToolTabs = document.querySelectorAll("[data-world-tab]");
      var createForm = document.getElementById("world-create-form");
      var newWorldNameInput = document.getElementById("new-world-name");
      var newWorldTypeSelect = document.getElementById("new-world-type");
      var newWorldSeedInput = document.getElementById("new-world-seed");
      var createBtn = document.getElementById("world-create-btn");
      var importForm = document.getElementById("world-import-form");
      var dropZone = document.getElementById("world-drop-zone");
      var fileInput = document.getElementById("world-file");
      var nameInput = document.getElementById("world-name");
      var importBtn = document.getElementById("world-import-btn");
      var cancelImportBtn = document.getElementById("world-import-cancel");
      var dismissImportBtn = document.getElementById("world-import-dismiss");
      var progressWrap = document.getElementById("upload-progress-wrap");
      var progressLabel = document.getElementById("upload-progress-label");
      var progressFill = document.getElementById("upload-progress-fill");
      var worldNotice = document.getElementById("world-notice");

      var nameAutoFilled = true;
      var activeImport = null;
      var noticeTimers = new Map();
      // Messages about something still running, or a problem that hasn't gone away, must stay up.
      function noticeIsNeeded(el) {
        return el === worldNotice && Boolean(pendingSwitch || preparingDownload || activeImport || (worldData && !worldData.canImport));
      }
      // Success messages clear themselves; longer ones stay longer. Errors, and anything with a button, stay until dealt with.
      function expireNotice(el, delay) {
        noticeTimers.set(el, setTimeout(function () {
          if (el.querySelector("button")) return;
          if (noticeIsNeeded(el) || el.matches(":hover")) expireNotice(el, 2000);
          else setInlineNotice(el, "", "");
        }, delay));
      }
      function setInlineNotice(el, kind, message) {
        if (!el) return;
        delete el.dataset.startupWarn;
        clearTimeout(noticeTimers.get(el));
        noticeTimers.delete(el);
        if (!message) {
          el.textContent = "";
          el.className = "inline-notice";
          return;
        }
        el.textContent = message;
        el.className = "inline-notice visible " + (kind === "ok" ? "ok" : kind === "warn" ? "warn" : "err");
        if (kind === "ok") expireNotice(el, Math.max(6000, message.length * 90));
      }

      var worldsCard = document.getElementById("worlds-card");
      var noWorldBanner = document.getElementById("no-world-banner");
      var joinCard = document.getElementById("join-card");
      var tunnelToggleBtn = document.getElementById("tunnel-toggle-btn");
      var newWorldVersionEl = document.getElementById("new-world-version");
      var newWorldVersionSelect = document.getElementById("new-world-version-select");
      var versionChips = document.getElementById("version-chips");
      var versionHint = document.getElementById("version-hint");
      var settingsMode = document.getElementById("settings-mode");
      var settingsModeSelect = document.getElementById("settings-mode-select");
      var settingsDifficulty = document.getElementById("settings-difficulty");
      var settingsDifficultySelect = document.getElementById("settings-difficulty-select");
      var settingsMaxPlayers = document.getElementById("settings-max-players");
      var settingsNotice = document.getElementById("settings-notice");
      var accessNotice = document.getElementById("access-notice");
      var whitelistToggleBtn = document.getElementById("whitelist-toggle-btn");
      var whitelistChips = document.getElementById("whitelist-chips");
      var whitelistAddForm = document.getElementById("whitelist-add-form");
      var whitelistAddInput = document.getElementById("whitelist-add-input");
      var opsChips = document.getElementById("ops-chips");
      var opsAddForm = document.getElementById("ops-add-form");
      var opsAddInput = document.getElementById("ops-add-input");
      var tunnelWhitelistNote = document.getElementById("tunnel-whitelist-note");
      var tunnelWhitelistIconPath = document.getElementById("tunnel-whitelist-icon-path");
      var tunnelWhitelistBtn = document.getElementById("tunnel-whitelist-btn");
      var tunnelWhitelistText = document.getElementById("tunnel-whitelist-text");
      var lastModeVal = settingsModeSelect ? settingsModeSelect.value : "";
      var lastDifficultyVal = settingsDifficultySelect ? settingsDifficultySelect.value : "";
      var lastStatusMc = null;
      var worldLink = document.getElementById("world-link-text");
      var savedPanel = document.getElementById("world-saved");
      var versionChoice = "";
      var worldData = null;
      var pendingSwitch = null;
      var selectionRevision = 0;
      var currentNoWorld = ${noWorld ? "true" : "false"};
      var selectedId = ${JSON.stringify(String(selectedVersion)).replace(/</g, "\\u003c")};

      function showWorldPanel(mode) {
        worldToolTabs.forEach(function (tab) {
          tab.setAttribute("aria-pressed", String(tab.dataset.worldTab === mode));
        });
        savedPanel.hidden = mode !== "saved";
        createForm.hidden = mode !== "create";
        importForm.hidden = mode !== "import";
      }

      if (worldLink) worldLink.parentElement.addEventListener("click", function (e) {
        showWorldPanel("saved");
        if (!document.body.classList.contains("locked")) return;
        e.preventDefault();
        flashLock("", "");
      });
      worldToolTabs.forEach(function (tab) {
        tab.addEventListener("click", function () {
          if (!noticeIsNeeded(worldNotice)) setInlineNotice(worldNotice, "", "");
          showWorldPanel(tab.dataset.worldTab);
        });
      });

      function resolvedVersion(id) {
        return worldData && worldData.resolvedVersions[id] || id;
      }

      function versionLabel(id) {
        var resolved = resolvedVersion(id);
        return resolved === id ? id : resolved + " (" + id + ")";
      }

      function syncNewWorldVersionLabel() {
        var version = newWorldVersionSelect ? newWorldVersionSelect.value : selectedId;
        newWorldVersionEl.textContent = resolvedVersion(version);
        createBtn.textContent = currentNoWorld && EULA_ACCEPTED ? "Create & start"
          : worldData && worldData.canRestart ? "Create & restart" : "Create world";
      }

      createBtn.disabled = true;
      if (newWorldVersionSelect) newWorldVersionSelect.addEventListener("change", syncNewWorldVersionLabel);

      function updateVersionChips() {
        if (versionChips) {
          versionChips.querySelectorAll(".chip").forEach(function (chip) {
            var value = chip.dataset.version;
            chip.setAttribute("aria-pressed", String(value === versionChoice));
            chip.textContent = value ? versionLabel(value) : "Auto";
          });
        }
      }

      function chooseVersion(id) {
        versionChoice = id;
        updateVersionChips();
        if (newWorldVersionSelect) newWorldVersionSelect.value = id || selectedId;
        syncNewWorldVersionLabel();
        if (worldData) renderWorlds(worldData);
      }

      if (versionChips) {
        versionChips.addEventListener("click", function (e) {
          var chip = e.target.closest(".chip");
          if (!chip) return;
          worldsExpanded = true;
          chooseVersion(chip.dataset.version);
        });
      }

      function syncServerSelection(v) {
        var changed = selectedId !== v.selected || currentNoWorld !== v.noWorld;
        selectedId = v.selected;
        currentNoWorld = v.noWorld;
        if (worldLink) {
          worldLink.textContent = currentNoWorld ? "Choose a world" : v.runningLevel;
          worldLink.parentElement.classList.toggle("needs", currentNoWorld);
        }
        worldsCard.classList.toggle("needs-world", currentNoWorld);
        var msg = "";
        if (currentNoWorld) {
          var previous = v.noWorldReason && v.noWorldReason.previousWorld;
          msg = v.runningLevel
            ? "Waiting for " + v.runningLevel + " to stop. If it stays online, restart in Pockets."
            : "Paused on " + versionLabel(selectedId) + ". " +
              (previous && v.noWorldReason.mismatchKind === "older"
                ? "Open Requires upgrade and choose " + previous + " to review backup options, or start another world."
                : "Choose a compatible world or create a new one to start.");
        }
        if (noWorldBanner.textContent !== msg) setInlineNotice(noWorldBanner, "warn", msg);
        if (changed) chooseVersion(currentNoWorld ? selectedId : "");
      }

      var tunnelNotice = document.getElementById("tunnel-notice");
      var tunnelStatus = document.getElementById("tunnel-status");
      var tunnelStatusText = document.getElementById("tunnel-status-text");
      function setTunnelPaused(paused) {
        if (!tunnelToggleBtn) return;
        var isPaused = Boolean(paused);
        tunnelToggleBtn.setAttribute("data-paused", isPaused ? "true" : "false");
        tunnelToggleBtn.textContent = isPaused ? "Resume" : "Pause";
        tunnelToggleBtn.setAttribute("aria-label", (isPaused ? "Resume" : "Pause") + " public access");
        tunnelStatus.className = "tunnel-status " + (isPaused ? "warn" : "online");
        var text = isPaused ? "Public access paused" : "Public access on";
        if (tunnelStatusText.textContent !== text) tunnelStatusText.textContent = text;
        if (joinCard) joinCard.classList.toggle("tunnel-paused", isPaused);
        syncHeroAddress();
      }

      if (tunnelToggleBtn) {
        tunnelToggleBtn.addEventListener("click", async function () {
          if (document.body.classList.contains("locked")) {
            flashLock("Enter the dashboard password to pause or resume public access.", "tunnel");
            return;
          }
          var nextPaused = tunnelToggleBtn.getAttribute("data-paused") !== "true";
          var online = lastStatusMc && lastStatusMc.online ? lastStatusMc.playersOnline : 0;
          if (nextPaused && online > 0 && !(await askConfirm("Pause public access?",
            (online === 1 ? "1 player is" : online + " players are") + " online. Anyone who joined through the public address will be disconnected.",
            "Pause public access", "warn-btn"))) return;
          tunnelToggleBtn.disabled = true;
          setInlineNotice(tunnelNotice, "", "");
          fetch("/api/playit", {
            method: "POST",
            headers: { "Content-Type": "application/json", Accept: "application/json" },
            body: JSON.stringify({ paused: nextPaused }),
          })
            .then(function (res) {
              handleLockedResponse(res.status, "tunnel");
              return res.json().then(function (body) {
                if (!res.ok) throw new Error((body && body.error) || "HTTP " + res.status);
                return body;
              });
            })
            .then(function (body) {
              setTunnelPaused(body.paused);
            })
            .catch(function (err) {
              setInlineNotice(tunnelNotice, "err", "Could not " + (nextPaused ? "pause" : "resume") + " public access: " + (err && err.message ? err.message : "network error"));
            })
            .then(function () {
              tunnelToggleBtn.disabled = false;
              if (!document.body.classList.contains("locked")) tunnelToggleBtn.focus({ preventScroll: true });
            });
        });
      }

      var adminLock = document.getElementById("admin-lock");
      var adminUnlockForm = document.getElementById("admin-unlock-form");
      var adminPassword = document.getElementById("admin-password");
      var adminUnlockBtn = document.getElementById("admin-unlock-btn");
      var adminLockBtn = document.getElementById("admin-lock-btn");
      var adminNotice = document.getElementById("admin-notice");

      var unlockDestination = "";
      function showLock(open) {
        document.body.classList.toggle("show-lock", open);
        if (heroManageBtn) heroManageBtn.setAttribute("aria-expanded", String(open));
      }
      function flashLock(message, destination) {
        showLock(true);
        unlockDestination = destination;
        if (!adminLock) return;
        var targets = [adminLock];
        if (adminPassword) targets.push(adminPassword);
        targets.forEach(function (el) {
          el.classList.remove("flash");
          void el.offsetWidth;
          el.classList.add("flash");
        });
        if (adminPassword) adminPassword.focus({ preventScroll: true });
        adminLock.scrollIntoView({ block: "center" });
        if (message) setInlineNotice(adminNotice, "warn", message);
        setTimeout(function () {
          targets.forEach(function (el) {
            el.classList.remove("flash");
          });
        }, 1800);
      }

      function setUnlocked(unlocked) {
        showLock(!EULA_ACCEPTED);
        document.body.classList.toggle("locked", !unlocked);
        if (adminLock) adminLock.classList.toggle("unlocked", !!unlocked);
        if (unlocked) document.getElementById("access-card").before(joinCard);
        else worldsCard.before(joinCard);
        if (unlocked && worldData) renderWorlds(worldData);
        if (!unlocked) {
          unlockDestination = "";
          showWorldPanel("saved");
          chooseVersion(currentNoWorld ? selectedId : "");
          setInlineNotice(settingsNotice, "", "");
          setInlineNotice(accessNotice, "", "");
          if (motdDialog && motdDialog.open) motdDialog.close();
          lastAccess = null;
          renderChipList(whitelistChips, [], "whitelist", "No whitelisted players yet.");
          renderChipList(opsChips, [], "op", "No operators yet.");
        }
      }

      function handleLockedResponse(status, destination) {
        if (status === 401) {
          setUnlocked(false);
          flashLock("Your session expired. Enter the dashboard password again.", destination || "");
        }
      }

      function showSignInBlocked() {
        var framed = window.self !== window.top;
        setInlineNotice(adminNotice, "warn", framed
          ? "Your password is correct, but your browser blocked sign-in inside this frame. "
          : "Your password is correct, but your browser blocked the sign-in cookie. Allow cookies for this page, then try again.");
        if (!framed) return;
        var link = document.createElement("a");
        link.href = window.location.href;
        link.target = "_blank";
        link.rel = "noopener";
        link.textContent = "Open in a new tab";
        adminNotice.appendChild(link);
      }

      var heroManageBtn = document.getElementById("hero-manage-btn");
      if (heroManageBtn) heroManageBtn.addEventListener("click", function () {
        if (document.body.classList.contains("show-lock") && !currentNoWorld) showLock(false);
        else flashLock("", "");
      });

      if (adminUnlockForm) {
        adminUnlockForm.addEventListener("submit", function (e) {
          e.preventDefault();
          var pw = adminPassword ? adminPassword.value : "";
          if (!pw) return;
          if (adminUnlockBtn) adminUnlockBtn.disabled = true;
          setInlineNotice(adminNotice, "", "");
          fetch("/api/session", {
            method: "POST",
            headers: { "Content-Type": "application/json", Accept: "application/json" },
            body: JSON.stringify({ password: pw }),
          })
            .then(function (res) {
              return res.json().then(function (body) {
                if (!res.ok) throw new Error((body && body.error) || "HTTP " + res.status);
                return body;
              });
            })
            .then(function () {
              // The browser can silently drop the cookie (for example inside a frame on another site).
              return fetch("/api/session", { headers: { Accept: "application/json" }, cache: "no-store" })
                .then(function (res) { return res.json(); });
            })
            .then(function (session) {
              if (!session || !session.unlocked) {
                showSignInBlocked();
                return;
              }
              if (adminPassword) adminPassword.value = "";
              setUnlocked(true);
              loadWorlds();
              refreshStatus();
              if (unlockDestination === "lan") {
                selectAddrTab("lan");
                openLanEditor(true);
                lanInput.scrollIntoView({ block: "center" });
              } else if (unlockDestination === "tunnel") {
                selectAddrTab("public");
                tunnelToggleBtn.focus();
                joinCard.scrollIntoView({ block: "center" });
              } else if (unlockDestination === "whitelist") {
                whitelistToggleBtn.focus({ preventScroll: true });
                whitelistToggleBtn.scrollIntoView({ block: "center" });
              } else {
                worldToolTabs[0].focus({ preventScroll: true });
                worldsCard.scrollIntoView({ block: "start" });
              }
              unlockDestination = "";
            })
            .catch(function (err) {
              setInlineNotice(adminNotice, "err", err && err.message ? err.message : "Unlock failed.");
            })
            .then(function () {
              if (adminUnlockBtn) adminUnlockBtn.disabled = false;
            });
        });
      }

      if (adminLockBtn) {
        adminLockBtn.addEventListener("click", function () {
          fetch("/api/session", { method: "DELETE" }).then(
            function () {
              setUnlocked(false);
              setInlineNotice(adminNotice, "", "");
              heroCard.scrollIntoView({ block: "start" });
              refreshBtn?.focus({ preventScroll: true });
            },
            function () {
              setInlineNotice(adminNotice, "err", "Could not lock. Check your connection.");
            }
          );
        });
      }

      function slugifyFilename(filename) {
        var base = String(filename || "").replace(/\\.zip$/i, "");
        var slug = base
          .toLowerCase()
          .replace(/[^a-z0-9_-]+/g, "-")
          .replace(/^[^a-z0-9]+/, "")
          .replace(/-+/g, "-")
          .replace(/-+$/, "")
          .slice(0, 48);
        return slug || "imported-world";
      }

      function formatBytes(bytes) {
        if (!bytes || bytes < 1024) return String(bytes || 0) + " B";
        if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + " KB";
        if (bytes < 1024 * 1024 * 1024) return (bytes / (1024 * 1024)).toFixed(1) + " MB";
        return (bytes / (1024 * 1024 * 1024)).toFixed(2) + " GB";
      }

      var switchDialog = document.getElementById("switch-dialog");
      var switchForm = document.getElementById("switch-form");
      var switchConfirm = document.getElementById("switch-confirm");
      var switchCancel = document.getElementById("switch-cancel");
      var switchError = document.getElementById("switch-error");
      var backupCheck = document.getElementById("upgrade-backup-check");
      var backupName = document.getElementById("upgrade-backup-name");
      var switchPlan = null;

      function syncBackup() {
        var backup = switchPlan.upgrade && backupCheck.checked;
        document.getElementById("upgrade-options").hidden = !switchPlan.upgrade;
        document.getElementById("upgrade-backup-name-wrap").hidden = !backup;
        backupName.disabled = !backup;
        backupName.required = backup;
        switchConfirm.textContent = switchPlan.upgrade
          ? backup ? "Back up & upgrade" : "Upgrade without backup"
          : switchPlan.action;
      }

      function reviewSwitch(data, payload, relation, creating) {
        var paused = data.noWorld;
        var id = payload.version;
        var pause = Boolean(payload.pauseForUpgrade);
        var upgrade = !pause && relation === "older";
        var unknown = relation === "unknown";
        var start = paused && EULA_ACCEPTED;
        var action = pause ? "Pause server" : start ? "Start server" : data.canRestart
          ? creating ? "Create & restart" : "Switch & restart"
          : "Save for next start";
        switchPlan = {
          url: pause ? "/api/version" : creating ? "/api/worlds" : "/api/worlds/select",
          payload: payload, action: action, upgrade: upgrade, creating: creating, pause: pause, start: start
        };
        document.getElementById("switch-title").textContent = pause ? "Pause before upgrading?"
          : upgrade ? "Upgrade this world?" : creating ? "Create world?" : start ? "Start server?"
          : data.activeLevel === payload.name ? "Switch version?" : "Switch world?";
        document.getElementById("switch-from").textContent = paused ? "Paused"
          : data.activeLevel + " · " + versionLabel(data.runningVersion || data.selectedVersionId);
        document.getElementById("switch-to").textContent = (pause ? "Paused" : payload.name) + " · " + versionLabel(id);
        document.getElementById("switch-impact").textContent = pause
          ? "Players will disconnect while the server saves and stops. Then choose Upgrade to review backup options."
          : start ? "The server will start with this world."
          : data.canRestart ? "The server will save the current world and disconnect players while it restarts."
          : "The change takes effect the next time you start the server in Pockets.";
        var warning = document.getElementById("switch-warning");
        warning.hidden = !upgrade && !unknown;
        warning.textContent = upgrade
          ? "This is a one-way upgrade from " + payload.preview.saved + ". The upgraded world will no longer work on that version." +
            (data.versionOptions.some(function (v) { return resolvedVersion(v) === payload.preview.saved; })
              ? " Choose Auto to play without upgrading." : "")
          : unknown ? "Compatibility is unknown. Check the saved version first. Loading an incompatible world can permanently change or damage it." : "";
        backupCheck.checked = true;
        if (upgrade) {
          var suffix = "-backup-" + payload.preview.saved.toLowerCase().replace(/[^a-z0-9]+/g, "-").slice(0, 40);
          backupName.value = payload.name.slice(0, 64 - suffix.length) + suffix;
        }
        syncBackup();
        switchConfirm.className = upgrade || pause || unknown ? "warn-btn" : "primary";
        setInlineNotice(switchError, "", "");
        switchDialog.showModal();
      }

      backupCheck.addEventListener("change", syncBackup);
      switchCancel.addEventListener("click", function () { switchDialog.close(); });
      switchDialog.addEventListener("cancel", function (e) {
        if (switchConfirm.disabled) e.preventDefault();
      });

      switchForm.addEventListener("submit", async function (e) {
        e.preventDefault();
        if (switchConfirm.disabled || !switchPlan) return;
        var plan = switchPlan;
        var payload = Object.assign({}, plan.payload);
        if (plan.upgrade && backupCheck.checked) payload.backupName = backupName.value.trim();
        switchConfirm.disabled = switchCancel.disabled = backupCheck.disabled = true;
        switchConfirm.textContent = payload.backupName ? "Backing up…" : "Applying…";
        setInlineNotice(switchError, "", "");
        try {
          var res = await fetch(plan.url, {
            method: "POST",
            headers: { "Content-Type": "application/json", Accept: "application/json" },
            body: JSON.stringify(payload)
          });
          var body = await res.json();
          if (res.status === 401) {
            switchDialog.close();
            handleLockedResponse(res.status);
            return;
          }
          if (!res.ok) throw new Error(body.error || "Could not save this selection.");
          switchDialog.close();
          if (plan.creating) createForm.reset();
          // Ignore status polls started before this switch was accepted.
          selectionRevision++;
          showWorldPanel("saved");
          var v = plan.pause ? body : body.version;
          syncServerSelection(v);
          chooseVersion(v.noWorld ? v.selected : "");
          createBtn.disabled = true;
          worldsListEl.textContent = "Refreshing worlds…";
          setInlineNotice(worldNotice, body.restarting ? "ok" : "warn", plan.pause && body.restarting ? "" : body.message);
          if (body.restarting && !v.noWorld) {
            pendingSwitch = { id: v.selected, level: v.selectedLevel, sawOffline: false };
            startFastPolling(900, plan.start);
          } else if (v.noWorld) {
            tick();
          }
          loadWorlds();
        } catch (err) {
          setInlineNotice(switchError, "err", err.message || "Could not save this selection.");
        } finally {
          switchConfirm.disabled = switchCancel.disabled = backupCheck.disabled = false;
          syncBackup();
        }
      });

      // On phones, start with just the current world so players and settings aren't pushed far down.
      var worldsExpandBtn = document.getElementById("worlds-expand-btn");
      var worldsExpanded = false;
      function syncWorldsExpand(count, hasCurrent) {
        var canCollapse = hasCurrent && count > 1;
        worldsExpandBtn.hidden = !canCollapse;
        worldsExpandBtn.textContent = worldsExpanded ? "Show only the current world" : "Show all " + count + " worlds";
        worldsExpandBtn.setAttribute("aria-expanded", String(worldsExpanded));
        worldsListEl.classList.toggle("collapsed", canCollapse && !worldsExpanded);
      }
      function expandWorlds() {
        worldsExpanded = true;
        if (worldData) renderWorlds(worldData);
      }
      worldsExpandBtn.addEventListener("click", function () {
        worldsExpanded = !worldsExpanded;
        if (worldData) renderWorlds(worldData);
      });

      var preparingDownload = false;
      var dpDialog = document.getElementById("datapacks-dialog");
      var dpWorldTag = document.getElementById("dp-world-tag");
      var dpActiveTag = document.getElementById("dp-active-tag");
      var dpReloadBtn = document.getElementById("dp-reload-btn");
      var dpCloseBtn = document.getElementById("dp-close-btn");
      var dpFileInput = document.getElementById("dp-file-input");
      var dpDropBtn = document.getElementById("dp-drop-btn");
      var dpDropHint = document.getElementById("dp-drop-hint");
      var dpProgressWrap = document.getElementById("dp-progress-wrap");
      var dpProgressLabel = document.getElementById("dp-progress-label");
      var dpProgressFill = document.getElementById("dp-progress-fill");
      var dpNotice = document.getElementById("dp-notice");
      var dpLogBox = document.getElementById("dp-log-box");
      var dpLogPre = document.getElementById("dp-log-pre");
      var dpModeHint = document.getElementById("dp-mode-hint");
      var dpListEl = document.getElementById("dp-list");
      var dpState = { worldName: "", data: null, uploading: false, busy: false, maxUploadBytes: 64 * 1024 * 1024 };

      function showDpLogErrors(lines) {
        if (Array.isArray(lines) && lines.length) {
          dpLogPre.textContent = lines.join("\\n");
          dpLogBox.hidden = false;
        } else {
          dpLogPre.textContent = "";
          dpLogBox.hidden = true;
        }
      }

      function setDpBusy(busy) {
        dpState.busy = Boolean(busy);
        dpDropBtn.disabled = dpState.busy || dpState.uploading;
        dpReloadBtn.disabled = dpState.busy || dpState.uploading;
        dpListEl.querySelectorAll("button, select").forEach(function (el) {
          el.disabled = dpState.busy || dpState.uploading;
        });
      }

      function renderDatapacksList(data) {
        dpState.data = data;
        if (data && data.maxUploadBytes) dpState.maxUploadBytes = data.maxUploadBytes;
        dpWorldTag.textContent = data.worldName + (data.mcVersion ? " · " + data.mcVersion : "");
        dpActiveTag.hidden = !data.active;
        dpReloadBtn.hidden = !(data.active && data.rconAvailable);
        dpDropHint.textContent =
          "Up to " + formatBytes(dpState.maxUploadBytes) + " per .zip · nested folders are unwrapped automatically";

        if (!data.active) {
          dpModeHint.textContent = "This world isn't currently running. You can install, copy, download, or delete packs here; switch to this world to toggle them live.";
          dpModeHint.hidden = false;
        } else if (!data.rconAvailable) {
          dpModeHint.textContent = "Server is offline or still starting. New packs will load when the server is running.";
          dpModeHint.hidden = false;
        } else {
          dpModeHint.textContent = "Changes apply live via /reload (worldgen and dimension packs still require a server restart).";
          dpModeHint.hidden = false;
        }

        dpListEl.textContent = "";
        var packs = Array.isArray(data.datapacks) ? data.datapacks : [];
        if (!packs.length) {
          var empty = document.createElement("div");
          empty.className = "hint";
          empty.textContent = "No datapacks installed in this world yet. Drop a datapack .zip above to install one.";
          dpListEl.appendChild(empty);
          return;
        }

        var otherWorlds = (worldData && Array.isArray(worldData.worlds) ? worldData.worlds : []).filter(function (w) {
          return w.name !== data.worldName;
        });

        packs.forEach(function (p) {
          var row = document.createElement("div");
          row.className = "dp-row" + (!p.enabled && p.stateSource !== "pending" ? " is-disabled" : "");

          var head = document.createElement("div");
          head.className = "dp-row-head";
          var nameLine = document.createElement("div");
          nameLine.className = "dp-name-line";

          var nameEl = document.createElement("span");
          nameEl.className = "dp-name";
          nameEl.textContent = p.name;
          nameLine.appendChild(nameEl);

          if (p.kind === "dir") {
            var dirTag = document.createElement("span");
            dirTag.className = "tag";
            dirTag.textContent = "Folder";
            nameLine.appendChild(dirTag);
          }

          var statusTag = document.createElement("span");
          if (p.stateSource === "pending") {
            statusTag.className = "tag pending";
            statusTag.textContent = "Loads on start";
          } else if (p.stateSource === "unloaded") {
            statusTag.className = "tag warn";
            statusTag.textContent = "Not loaded";
          } else if (p.enabled) {
            statusTag.className = "tag active";
            statusTag.textContent = "Enabled";
          } else {
            statusTag.className = "tag";
            statusTag.textContent = "Disabled";
          }
          nameLine.appendChild(statusTag);
          head.appendChild(nameLine);
          row.appendChild(head);

          if (p.description) {
            var descEl = document.createElement("div");
            descEl.className = "dp-desc";
            descEl.textContent = p.description;
            row.appendChild(descEl);
          }

          var metaParts = [];
          if (p.sizeBytes) metaParts.push(formatBytes(p.sizeBytes));
          if (p.minFormat !== null && p.maxFormat !== null) {
            metaParts.push("format " + (p.minFormat === p.maxFormat ? p.minFormat : p.minFormat + "–" + p.maxFormat));
          } else if (p.packFormat !== null) {
            metaParts.push("format " + p.packFormat);
          }
          if (metaParts.length) {
            var metaEl = document.createElement("div");
            metaEl.className = "dp-meta";
            metaEl.textContent = metaParts.join(" • ");
            row.appendChild(metaEl);
          }

          if (p.parseError || (Array.isArray(p.warnings) && p.warnings.length)) {
            var warnWrap = document.createElement("div");
            warnWrap.className = "dp-warnings";
            if (p.parseError) {
              var errItem = document.createElement("div");
              errItem.className = "dp-warning-item err";
              errItem.textContent = p.parseError;
              warnWrap.appendChild(errItem);
            }
            (p.warnings || []).forEach(function (wText) {
              var wItem = document.createElement("div");
              wItem.className = "dp-warning-item";
              wItem.textContent = wText;
              warnWrap.appendChild(wItem);
            });
            row.appendChild(warnWrap);
          }

          var actions = document.createElement("div");
          actions.className = "dp-row-actions";

          if (data.active && data.rconAvailable && p.canRconToggle) {
            var toggleBtn = document.createElement("button");
            toggleBtn.type = "button";
            toggleBtn.className = "toggle-pill" + (p.enabled ? " active" : "");
            toggleBtn.setAttribute("aria-pressed", String(Boolean(p.enabled)));
            toggleBtn.textContent = p.enabled ? "Enabled · Disable" : "Disabled · Enable";
            toggleBtn.addEventListener("click", async function () {
              setDpBusy(true);
              setInlineNotice(dpNotice, "ok", (p.enabled ? "Disabling " : "Enabling ") + p.name + "…");
              try {
                var res = await fetch(
                  "/api/worlds/" + encodeURIComponent(data.worldName) + "/datapacks/" + encodeURIComponent(p.name) + "/toggle",
                  {
                    method: "POST",
                    headers: { "Content-Type": "application/json", Accept: "application/json" },
                    body: JSON.stringify({ enabled: !p.enabled })
                  }
                );
                var body = await res.json();
                if (!res.ok) {
                  handleLockedResponse(res.status);
                  throw new Error((body && body.error) || "HTTP " + res.status);
                }
                showDpLogErrors(body.reloadErrors);
                setInlineNotice(dpNotice, body.reloadErrors && body.reloadErrors.length ? "warn" : "ok", body.message);
                await refreshDatapacks(data.worldName, true);
              } catch (err) {
                setInlineNotice(dpNotice, "err", err && err.message ? err.message : "Could not toggle datapack.");
              } finally {
                setDpBusy(false);
              }
            });
            actions.appendChild(toggleBtn);
          }

          var copyForm = null;
          if (otherWorlds.length > 0) {
            var copyToggleBtn = document.createElement("button");
            copyToggleBtn.type = "button";
            copyToggleBtn.textContent = "Copy to…";
            copyToggleBtn.addEventListener("click", function () {
              if (copyForm) copyForm.hidden = !copyForm.hidden;
            });
            actions.appendChild(copyToggleBtn);
          }

          var spacer = document.createElement("span");
          spacer.className = "dp-spacer";
          actions.appendChild(spacer);

          var dlBtn = document.createElement("button");
          dlBtn.type = "button";
          dlBtn.className = "dp-icon-btn";
          dlBtn.title = "Download " + p.name;
          dlBtn.setAttribute("aria-label", dlBtn.title);
          dlBtn.innerHTML = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3v12m-5-5 5 5 5-5M4 17v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2"/></svg>';
          dlBtn.addEventListener("click", function () {
            var link = document.createElement("a");
            link.href = "/api/worlds/" + encodeURIComponent(data.worldName) + "/datapacks/" + encodeURIComponent(p.name) + "/download";
            link.download = "";
            document.body.appendChild(link);
            link.click();
            link.remove();
          });
          actions.appendChild(dlBtn);

          var delBtn = document.createElement("button");
          delBtn.type = "button";
          delBtn.className = "dp-icon-btn danger";
          delBtn.title = "Delete " + p.name;
          delBtn.setAttribute("aria-label", delBtn.title);
          delBtn.innerHTML = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 6h18M9 6V3h6v3m-10 0 1 15h12l1-15M10 10v7m4-7v7"/></svg>';
          delBtn.addEventListener("click", async function () {
            var warnText = p.hasWorldgen
              ? 'This datapack contains worldgen or dimension data. Removing it can break world loading—download a backup of "' + data.worldName + '" first if you might need it.'
              : 'Remove "' + p.name + '" from "' + data.worldName + '"?' + (data.active && data.rconAvailable ? " The running server will reload datapacks automatically." : "");
            if (!(await askConfirm('Delete "' + p.name + '"?', warnText, "Delete datapack", "danger"))) return;
            setDpBusy(true);
            try {
              var res = await fetch(
                "/api/worlds/" + encodeURIComponent(data.worldName) + "/datapacks/" + encodeURIComponent(p.name),
                { method: "DELETE", headers: { Accept: "application/json" } }
              );
              var body = await res.json();
              if (!res.ok) {
                handleLockedResponse(res.status);
                throw new Error((body && body.error) || "HTTP " + res.status);
              }
              showDpLogErrors(body.reloadErrors);
              setInlineNotice(dpNotice, p.hasWorldgen || (body.reloadErrors && body.reloadErrors.length) ? "warn" : "ok", body.message);
              await refreshDatapacks(data.worldName, true);
              loadWorlds();
            } catch (err) {
              setInlineNotice(dpNotice, "err", err && err.message ? err.message : "Could not delete datapack.");
            } finally {
              setDpBusy(false);
            }
          });
          actions.appendChild(delBtn);
          row.appendChild(actions);

          if (otherWorlds.length > 0) {
            copyForm = document.createElement("form");
            copyForm.className = "dp-copy-form";
            copyForm.hidden = true;
            var select = document.createElement("select");
            select.setAttribute("aria-label", "Target world for copying " + p.name);
            otherWorlds.forEach(function (ow) {
              var opt = document.createElement("option");
              opt.value = ow.name;
              opt.textContent = ow.name + (ow.mcVersion ? " (" + ow.mcVersion + ")" : "");
              select.appendChild(opt);
            });
            var submitCopy = document.createElement("button");
            submitCopy.type = "submit";
            submitCopy.className = "primary";
            submitCopy.textContent = "Copy";
            copyForm.append(select, submitCopy);
            copyForm.addEventListener("submit", async function (ev) {
              ev.preventDefault();
              var targetWorld = select.value;
              if (!targetWorld) return;
              async function sendCopy(overwrite) {
                setDpBusy(true);
                try {
                  var res = await fetch(
                    "/api/worlds/" + encodeURIComponent(data.worldName) + "/datapacks/" + encodeURIComponent(p.name) + "/copy",
                    {
                      method: "POST",
                      headers: { "Content-Type": "application/json", Accept: "application/json" },
                      body: JSON.stringify({ targetWorld: targetWorld, overwrite: Boolean(overwrite) })
                    }
                  );
                  var body = await res.json();
                  if (res.status === 409 && body && body.exists && !overwrite) {
                    setDpBusy(false);
                    if (await askConfirm('Replace "' + p.name + '" in "' + targetWorld + '"?', "A datapack with this name is already installed in that world.", "Replace", "warn")) {
                      return sendCopy(true);
                    }
                    return;
                  }
                  if (!res.ok) {
                    handleLockedResponse(res.status);
                    throw new Error((body && body.error) || "HTTP " + res.status);
                  }
                  copyForm.hidden = true;
                  showDpLogErrors(body.reloadErrors);
                  setInlineNotice(dpNotice, body.reloadErrors && body.reloadErrors.length ? "warn" : "ok", body.message);
                  loadWorlds();
                } catch (err) {
                  setInlineNotice(dpNotice, "err", err && err.message ? err.message : "Could not copy datapack.");
                } finally {
                  setDpBusy(false);
                }
              }
              await sendCopy(false);
            });
            row.appendChild(copyForm);
          }

          dpListEl.appendChild(row);
        });
      }

      async function refreshDatapacks(worldName, keepNotice) {
        if (!keepNotice) {
          setInlineNotice(dpNotice, "", "");
          showDpLogErrors([]);
        }
        try {
          var res = await fetch("/api/worlds/" + encodeURIComponent(worldName) + "/datapacks", {
            headers: { Accept: "application/json" }
          });
          var body = await res.json();
          if (!res.ok) {
            handleLockedResponse(res.status);
            throw new Error((body && body.error) || "HTTP " + res.status);
          }
          if (dpState.worldName === worldName) renderDatapacksList(body);
          return body;
        } catch (err) {
          if (dpState.worldName === worldName) {
            dpListEl.textContent = "";
            setInlineNotice(dpNotice, "err", "Could not load datapacks: " + (err && err.message ? err.message : "network error"));
          }
          return null;
        }
      }

      async function openDatapacksDialog(w) {
        dpState.worldName = w.name;
        dpWorldTag.textContent = w.name + (w.mcVersion ? " · " + w.mcVersion : "");
        dpActiveTag.hidden = !w.active;
        dpReloadBtn.hidden = true;
        dpModeHint.hidden = true;
        dpProgressWrap.classList.remove("visible");
        setInlineNotice(dpNotice, "", "");
        showDpLogErrors([]);
        dpListEl.innerHTML = '<div class="hint">Loading datapacks…</div>';
        dpDialog.showModal();
        await refreshDatapacks(w.name, false);
      }

      async function checkDatapackFile(file) {
        if (file.size > dpState.maxUploadBytes) {
          return '"' + file.name + '" is ' + formatBytes(file.size) + ". The maximum is " + formatBytes(dpState.maxUploadBytes) + ".";
        }
        try {
          var head = new Uint8Array(await file.slice(0, 2).arrayBuffer());
          if (head[0] === 0x50 && head[1] === 0x4b) return "";
        } catch (_err) {
          return "Could not read " + file.name + ". Choose it again.";
        }
        return '"' + file.name + '" is not a .zip file. Datapacks must be uploaded as .zip archives.';
      }

      function uploadSingleDatapack(worldName, file, overwrite) {
        return new Promise(function (resolve) {
          dpProgressWrap.classList.add("visible");
          dpProgressFill.style.width = "0%";
          dpProgressLabel.textContent = "Uploading " + file.name + " (" + formatBytes(file.size) + ")…";
          var xhr = new XMLHttpRequest();
          var qs = "?filename=" + encodeURIComponent(file.name) + (overwrite ? "&overwrite=true" : "");
          xhr.open("POST", "/api/worlds/" + encodeURIComponent(worldName) + "/datapacks" + qs, true);
          xhr.setRequestHeader("Content-Type", "application/zip");
          xhr.upload.onprogress = function (ev) {
            if (ev.lengthComputable && ev.total > 0) {
              var pct = Math.min(100, Math.round((ev.loaded / ev.total) * 100));
              dpProgressFill.style.width = pct + "%";
              dpProgressLabel.textContent = pct >= 100 ? "Validating and installing…" : "Uploading… " + pct + "%";
            }
          };
          xhr.onload = function () {
            dpProgressWrap.classList.remove("visible");
            var body = null;
            try { body = JSON.parse(xhr.responseText || "{}"); } catch (_e) { body = null; }
            resolve({ status: xhr.status, body: body || {} });
          };
          xhr.onerror = function () {
            dpProgressWrap.classList.remove("visible");
            resolve({ status: 0, body: { error: "Network error while uploading datapack." } });
          };
          xhr.send(file);
        });
      }

      async function handleDatapackFiles(fileList) {
        if (!dpState.worldName || dpState.uploading || dpState.busy) return;
        var files = Array.from(fileList || []);
        if (!files.length) return;
        dpState.uploading = true;
        setDpBusy(true);
        var lastMessage = "";
        var lastKind = "ok";
        var anyInstalled = false;
        var collectedErrors = [];
        try {
          for (var i = 0; i < files.length; i++) {
            var f = files[i];
            var problem = await checkDatapackFile(f);
            if (problem) {
              setInlineNotice(dpNotice, "err", problem);
              lastMessage = "";
              break;
            }
            var result = await uploadSingleDatapack(dpState.worldName, f, false);
            if (result.status === 409 && result.body && result.body.exists) {
              dpState.uploading = false;
              setDpBusy(false);
              var replaceOk = await askConfirm(
                'Replace "' + result.body.name + '"?',
                'A datapack named "' + result.body.name + '" is already installed in "' + dpState.worldName + '". Replace it with the new upload?',
                "Replace datapack",
                "warn"
              );
              if (!replaceOk) continue;
              dpState.uploading = true;
              setDpBusy(true);
              result = await uploadSingleDatapack(dpState.worldName, f, true);
            }
            if (result.status >= 200 && result.status < 300 && result.body && result.body.ok) {
              anyInstalled = true;
              lastMessage = result.body.message || 'Installed "' + (result.body.datapack && result.body.datapack.name) + '".';
              var dp = result.body.datapack || {};
              if (Array.isArray(result.body.reloadErrors) && result.body.reloadErrors.length) {
                collectedErrors = collectedErrors.concat(result.body.reloadErrors);
              }
              if (dp.requiresRestart || (Array.isArray(dp.warnings) && dp.warnings.length) || collectedErrors.length) {
                lastKind = "warn";
              }
            } else {
              handleLockedResponse(result.status);
              setInlineNotice(dpNotice, "err", (result.body && result.body.error) || "Upload failed (HTTP " + result.status + ").");
              lastMessage = "";
              break;
            }
          }
          if (anyInstalled) {
            showDpLogErrors(collectedErrors);
            if (lastMessage) setInlineNotice(dpNotice, lastKind, lastMessage);
            await refreshDatapacks(dpState.worldName, true);
            loadWorlds();
          }
        } finally {
          dpState.uploading = false;
          dpFileInput.value = "";
          setDpBusy(false);
        }
      }

      if (dpCloseBtn && dpDialog) {
        dpCloseBtn.addEventListener("click", function () { dpDialog.close(); });
        dpDialog.addEventListener("cancel", function (e) {
          if (dpState.uploading || dpState.busy) e.preventDefault();
        });
      }
      if (dpDropBtn && dpFileInput) {
        dpDropBtn.addEventListener("click", function () { dpFileInput.click(); });
        dpFileInput.addEventListener("change", function () { handleDatapackFiles(dpFileInput.files); });
        ["dragenter", "dragover"].forEach(function (evName) {
          dpDropBtn.addEventListener(evName, function (e) {
            e.preventDefault();
            dpDropBtn.classList.add("dragover");
          });
        });
        ["dragleave", "drop"].forEach(function (evName) {
          dpDropBtn.addEventListener(evName, function (e) {
            e.preventDefault();
            dpDropBtn.classList.remove("dragover");
          });
        });
        dpDropBtn.addEventListener("drop", function (e) {
          var files = e.dataTransfer && e.dataTransfer.files;
          if (files && files.length) handleDatapackFiles(files);
        });
      }
      if (dpReloadBtn) {
        dpReloadBtn.addEventListener("click", async function () {
          if (!dpState.worldName || dpState.busy || dpState.uploading) return;
          setDpBusy(true);
          setInlineNotice(dpNotice, "ok", "Reloading datapacks…");
          try {
            var res = await fetch("/api/worlds/" + encodeURIComponent(dpState.worldName) + "/datapacks/reload", {
              method: "POST",
              headers: { Accept: "application/json" }
            });
            var body = await res.json();
            if (!res.ok) {
              handleLockedResponse(res.status);
              throw new Error((body && body.error) || "HTTP " + res.status);
            }
            showDpLogErrors(body.reloadErrors);
            setInlineNotice(dpNotice, body.reloadErrors && body.reloadErrors.length ? "warn" : "ok", body.message);
            if (dpState.data && Array.isArray(body.datapacks)) {
              renderDatapacksList(Object.assign({}, dpState.data, { datapacks: body.datapacks, rconAvailable: body.rconAvailable }));
            }
          } catch (err) {
            setInlineNotice(dpNotice, "err", err && err.message ? err.message : "Could not reload datapacks.");
          } finally {
            setDpBusy(false);
          }
        });
      }
      async function downloadWorld(w) {
        preparingDownload = true;
        worldsListEl.querySelectorAll(".world-download").forEach(function (b) { b.disabled = true; });
        setInlineNotice(worldNotice, "ok", w.active ? "Saving and copying " + w.name + ". The download starts when it's ready, and you can keep playing." : "Preparing " + w.name + "…");
        try {
          var res = await fetch("/api/worlds/" + encodeURIComponent(w.name) + "/export", { method: "POST", headers: { Accept: "application/json" } });
          var body = await res.json();
          if (!res.ok) {
            handleLockedResponse(res.status);
            throw new Error(body.error || "HTTP " + res.status);
          }
          var link = document.createElement("a");
          link.href = body.url;
          link.download = "";
          document.body.appendChild(link);
          link.click();
          link.remove();
          setInlineNotice(worldNotice, "ok", "Downloading " + w.name + ". Check your browser's downloads for progress." +
            (w.sizeBytes > MAX_UPLOAD_BYTES ? " This world may be too large to import back through the dashboard, which accepts up to " + MAX_UPLOAD_LABEL + "." : ""));
        } catch (err) {
          setInlineNotice(worldNotice, "err", "Could not download " + w.name + ": " + (err && err.message ? err.message : "network error"));
        } finally {
          preparingDownload = false;
          var btn = Array.from(worldsListEl.querySelectorAll(".world-download"));
          btn.forEach(function (b) { b.disabled = Boolean(pendingSwitch); });
          var own = btn.find(function (b) { return b.dataset.world === w.name; });
          if (own) own.focus({ preventScroll: true });
        }
      }

      function renderWorlds(data) {
        var worlds = data.worlds;
        var activeLevel = data.activeLevel;
        var selectedLevel = data.selectedLevel;
        var selectedVersionId = data.selectedVersionId;
        var waiting = data.noWorld && activeLevel;
        var hasPendingNewWorld = !data.noWorld && selectedLevel && selectedLevel !== activeLevel &&
          !worlds.some(function (w) { return w.name === selectedLevel; });

        var managing = !document.body.classList.contains("locked");
        var activeRow = null;
        var activeMatches = false;
        var groups = { match: [], older: [], unknown: [], newer: [] };
        // Preserve expanded sections on refresh, but reset them for a different version.
        var sameView = worldsListEl.dataset.version === versionChoice && worldsListEl.dataset.paused === String(data.noWorld);
        var openGroups = new Set();
        if (sameView) {
          worldsListEl.querySelectorAll("details[open]").forEach(function (el) { openGroups.add(el.dataset.relation); });
        } else if (data.noWorld && data.noWorldReason && data.noWorldReason.mismatchKind === "older" &&
                   (!versionChoice || versionChoice === selectedVersionId)) {
          // A deliberate pause is the second step of upgrading the running world.
          openGroups.add("older");
        }
        worldsListEl.dataset.version = versionChoice;
        worldsListEl.dataset.paused = String(data.noWorld);
        worldsListEl.textContent = "";
        if (versionHint) versionHint.textContent = versionChoice
          ? "Choose a saved world or create a new one on " + versionLabel(versionChoice) + "."
          : "Auto uses each world's saved version when available.";
        if (!worlds.length && !hasPendingNewWorld) {
          var empty = document.createElement("div");
          empty.className = "hint";
          empty.textContent = document.body.classList.contains("locked") ? "No saved worlds yet." : "Create a new world or import a .zip to get started.";
          worldsListEl.appendChild(empty);
          syncWorldsExpand(0, false);
          return;
        }

        if (hasPendingNewWorld) {
          var pendingRow = document.createElement("div");
          pendingRow.className = "world-row pending is-current";
          var pendingBody = document.createElement("div");
          pendingBody.className = "world-body";
          var pendingMeta = document.createElement("div");
          pendingMeta.className = "world-meta";
          var pendingLine = document.createElement("div");
          pendingLine.className = "world-name-line";
          var pendingName = document.createElement("span");
          pendingName.className = "world-name";
          pendingName.textContent = selectedLevel;
          pendingLine.appendChild(pendingName);
          var pendingTag = document.createElement("span");
          pendingTag.className = "tag pending";
          pendingTag.textContent = "Creating…";
          pendingLine.appendChild(pendingTag);
          var pendingSub = document.createElement("div");
          pendingSub.className = "world-sub";
          pendingSub.textContent = "Queued for next server start — Minecraft will generate this world on boot.";
          pendingMeta.appendChild(pendingLine);
          pendingMeta.appendChild(pendingSub);
          pendingBody.appendChild(pendingMeta);
          pendingRow.appendChild(worldThumb(selectedLevel));
          pendingRow.appendChild(pendingBody);
          worldsListEl.appendChild(pendingRow);
        }

        worlds.forEach(function (w) {
          var row = document.createElement("div");
          row.className = "world-row" + (w.active ? " active" : "");
          var body = document.createElement("div");
          body.className = "world-body";
          row.appendChild(worldThumb(w.name));
          row.appendChild(body);

          var meta = document.createElement("div");
          meta.className = "world-meta";

          var nameLine = document.createElement("div");
          nameLine.className = "world-name-line";

          var nameSpan = document.createElement("span");
          nameSpan.className = "world-name";
          nameSpan.textContent = w.name;
          nameLine.appendChild(nameSpan);

          if (w.active) {
            var activeTag = document.createElement("span");
            activeTag.className = "tag active";
            activeTag.textContent = waiting ? "Stopping" : "Active";
            nameLine.appendChild(activeTag);
          } else if (w.selected) {
            var nextTag = document.createElement("span");
            nextTag.className = "tag pending";
            nextTag.textContent = "Next";
            nameLine.appendChild(nextTag);
          }
          var verTag = document.createElement("span");
          verTag.className = "tag version";
          verTag.textContent = w.mcVersion || "Unknown version";
          nameLine.appendChild(verTag);

          var sub = document.createElement("div");
          sub.className = "world-sub";
          var parts = [];
          if (w.sizeBytes) parts.push(formatBytes(w.sizeBytes));
          if (w.hasNether) parts.push("Nether");
          if (w.hasEnd) parts.push("End");
          if (w.datapackCount > 0) parts.push(w.datapackCount + (w.datapackCount === 1 ? " datapack" : " datapacks"));
          sub.textContent = parts.join(" • ");
          if (w.updatedAt) {
            var updated = new Date(w.updatedAt);
            var dateLine = document.createElement("div");
            dateLine.textContent = "Updated " + updated.toLocaleDateString(undefined, { dateStyle: "medium" });
            dateLine.title = updated.toLocaleString();
            sub.appendChild(dateLine);
          }

          meta.appendChild(nameLine);
          meta.appendChild(sub);
          body.appendChild(meta);

          var rowActions = document.createElement("div");
          rowActions.className = "actions";

          var copyLevelBtn = document.createElement("button");
          copyLevelBtn.type = "button";
          copyLevelBtn.title = "Copy world name";
          copyLevelBtn.setAttribute("aria-label", "Copy world name " + w.name);
          copyLevelBtn.className = "icon-btn world-copy";
          copyLevelBtn.innerHTML = '${copyIcon}';
          var feedback = document.createElement("span");
          feedback.setAttribute("aria-live", "polite");
          copyLevelBtn.appendChild(feedback);
          copyLevelBtn.addEventListener("click", function () {
            copyTextValue(w.name, feedback, "");
          });
          nameSpan.after(copyLevelBtn);

          var target = versionChoice || w.matchingVersionId || selectedVersionId;
          var relation = w.relations[target];
          var selected = w.selected && target === selectedVersionId;
          var active = w.active && target === (data.runningVersion || selectedVersionId);
          var pause = w.active && relation === "older";
          var busy = waiting || pendingSwitch;

          if (!selected && !active && !waiting) {
            var info = document.createElement("div");
            info.className = "world-info admin-only";
            if (relation === "newer") {
              info.textContent = w.matchingVersionId ? "Choose " + versionLabel(w.matchingVersionId) + " to avoid a downgrade."
                : "Needs Minecraft " + w.mcVersion + " or newer. Add it to VERSION in Pockets.";
            } else if (pause && (!data.canRestart || !w.selected)) {
              info.textContent = "Stop this world before upgrading it.";
            } else {
              var switchBtn = document.createElement("button");
              switchBtn.type = "button";
              switchBtn.className = (relation === "older" || relation === "unknown" ? "warn-btn" : "switch-btn") + " admin-only";
              var verb = pause ? "Pause to upgrade" : relation === "older" ? "Upgrade" : relation === "unknown" ? "Review"
                : data.noWorld ? "Start" : data.canRestart ? "Switch" : "Select";
              // Only name the version when choosing this world would change it.
              var nowOn = resolvedVersion(data.runningVersion || selectedVersionId);
              var changesVersion = resolvedVersion(target) !== nowOn || relation === "older";
              switchBtn.textContent = !pause && changesVersion ? verb + " · " + resolvedVersion(target) : verb;
              switchBtn.setAttribute("aria-label", switchBtn.textContent + ": " + w.name);
              
              switchBtn.disabled = Boolean(busy);
              switchBtn.addEventListener("click", function () {
                var payload = pause ? { version: target, pauseForUpgrade: w.name } : {
                  name: w.name, version: target,
                  preview: { target: resolvedVersion(target), saved: w.mcVersion, activeLevel: activeLevel, paused: data.noWorld }
                };
                reviewSwitch(data, payload, relation, false);
              });
              rowActions.appendChild(switchBtn);
              if (relation === "unknown") info.textContent = "Compatibility unknown";
            }
            if (info.textContent) meta.appendChild(info);
          }

          if (!waiting) {
            var dpBtn = document.createElement("button");
            dpBtn.type = "button";
            dpBtn.className = "world-datapacks admin-only";
            dpBtn.title = "Manage datapacks for " + w.name;
            dpBtn.setAttribute("aria-label", dpBtn.title);
            dpBtn.dataset.world = w.name;
            dpBtn.innerHTML = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3 4 7.5v9L12 21l8-4.5v-9L12 3Z"/><path d="M12 12 4 7.5M12 12l8-4.5M12 12v9"/></svg>';
            if (w.datapackCount > 0) {
              var dpCount = document.createElement("span");
              dpCount.className = "dp-count";
              dpCount.textContent = String(w.datapackCount);
              dpBtn.appendChild(dpCount);
            }
            dpBtn.disabled = Boolean(busy);
            dpBtn.addEventListener("click", function () { openDatapacksDialog(w); });
            rowActions.appendChild(dpBtn);

            var dlBtn = document.createElement("button");
            dlBtn.type = "button";
            dlBtn.className = "world-download admin-only";
            dlBtn.title = "Download .zip of " + w.name;
            dlBtn.setAttribute("aria-label", dlBtn.title);
            dlBtn.dataset.world = w.name;
            dlBtn.innerHTML = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3v12m-5-5 5 5 5-5M4 17v2a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-2"/></svg>';
            dlBtn.disabled = Boolean(preparingDownload || busy);
            dlBtn.addEventListener("click", function () { downloadWorld(w); });
            rowActions.appendChild(dlBtn);
          }

          if (!w.active && !w.selected) {
            var delBtn = document.createElement("button");
            delBtn.type = "button";
            delBtn.className = "danger admin-only";
            delBtn.title = "Delete " + w.name;
            delBtn.setAttribute("aria-label", delBtn.title);
            delBtn.innerHTML = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 6h18M9 6V3h6v3m-10 0 1 15h12l1-15M10 10v7m4-7v7"/></svg>';
            delBtn.disabled = Boolean(busy);
            delBtn.addEventListener("click", async function () {
              var folders = w.splitFolders || [];
              var linked = folders.length ? " This includes " + folders.join(" and ") + "." : "";
              if (!(await askConfirm('Delete "' + w.name + '"?', "This permanently deletes the saved world and cannot be undone." + linked + " Download a copy first if you might want it back.", "Delete world", "danger"))) {
                return;
              }
              delBtn.disabled = true;
              var query = folders.map(function (f) { return "dimension=" + encodeURIComponent(f); }).join("&");
              fetch("/api/worlds/" + encodeURIComponent(w.name) + (query ? "?" + query : ""), { method: "DELETE" })
                .then(function (res) {
                  handleLockedResponse(res.status);
                  return res.json().then(function (body) {
                    if (!res.ok) throw new Error((body && body.error) || "HTTP " + res.status);
                    return body;
                  });
                })
                .then(function () {
                  setInlineNotice(worldNotice, "ok", 'Deleted world "' + w.name + '".');
                  loadWorlds();
                })
                .catch(function (err) {
                  delBtn.disabled = false;
                  setInlineNotice(worldNotice, "err", "Failed to delete world: " + (err && err.message ? err.message : "unknown error"));
                });
            });
            rowActions.appendChild(delBtn);
          }

          if (rowActions.childElementCount) body.appendChild(rowActions);
          if (managing && w.active) {
            activeRow = row;
            activeMatches = relation === "match";
          } else if (managing) groups[relation].push(row);
          else worldsListEl.appendChild(row);
          if (w.active) row.classList.add("is-current");
        });
        syncWorldsExpand(worlds.length, worlds.some(function (w) { return w.active; }));

        if (!managing) return;
        // The current world leads the ready list, or gets its own heading when it doesn't match the picked version.
        if (activeRow && activeMatches) groups.match.unshift(activeRow);
        else if (activeRow) {
          var currentHeading = document.createElement("h3");
          currentHeading.className = "ready-worlds is-current";
          currentHeading.textContent = "Current world";
          worldsListEl.append(currentHeading, activeRow);
        }
        if (groups.match.length) {
          var heading = document.createElement("h3");
          heading.className = "ready-worlds";
          heading.textContent = "Ready to play (" + groups.match.length + ")";
          worldsListEl.appendChild(heading);
          groups.match.forEach(function (row) { worldsListEl.appendChild(row); });
        } else if (worlds.length && versionHint && versionChoice && !activeMatches) {
          versionHint.textContent = "No exact matches. Use New world to start fresh on " + versionLabel(versionChoice) + ".";
        }
        function addGroup(relation, label) {
          var rows = groups[relation];
          if (!rows.length) return;
          var section = document.createElement("details");
          section.className = "other-worlds" + (relation === "older" ? " upgrades" : "");
          section.dataset.relation = relation;
          section.open = openGroups.has(relation);
          var summary = document.createElement("summary");
          summary.textContent = label + " (" + rows.length + ")";
          var grid = document.createElement("div");
          grid.className = "world-list";
          rows.forEach(function (row) { grid.appendChild(row); });
          section.append(summary, grid);
          worldsListEl.appendChild(section);
        }
        addGroup("older", "Requires upgrade");
        addGroup("unknown", "Check compatibility");
        addGroup("newer", "Requires a newer version");
      }

      var worldRequest = 0;
      var THUMB_PALETTES = [
        ["#5aa54a", "#4c8f3e", "#6fbf5a", "#3b7bc4", "#7a5432"],
        ["#e3d59a", "#d4c27e", "#c2ad66", "#6fbf5a", "#3b7bc4"],
        ["#e8eef2", "#cfd9df", "#b8c7d0", "#4b6b7c", "#6b8fa3"],
        ["#3d7a3a", "#2f6530", "#4c8f3e", "#5a3d22", "#7a5432"],
        ["#3b7bc4", "#3570b3", "#4a8ad4", "#e3d59a", "#5aa54a"]
      ];
      // Decorative pixel strip seeded from the world name, so each save is easy to recognise.
      function worldThumb(name) {
        var h = 2166136261;
        for (var i = 0; i < name.length; i++) {
          h ^= name.charCodeAt(i);
          h = Math.imul(h, 16777619) >>> 0;
        }
        var pal = THUMB_PALETTES[h % THUMB_PALETTES.length];
        var rects = "";
        for (var y = 0; y < 4; y++) {
          for (var x = 0; x < 24; x++) {
            h = (Math.imul(h, 1103515245) + 12345) >>> 0;
            rects += "<rect x='" + x + "' y='" + y + "' width='1' height='1' fill='" + pal[(h >>> 16) % pal.length] + "'/>";
          }
        }
        var svg = "<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 4' preserveAspectRatio='none' shape-rendering='crispEdges'>" + rects + "</svg>";
        var el = document.createElement("div");
        el.className = "world-thumb";
        el.setAttribute("aria-hidden", "true");
        el.style.backgroundImage = 'url("data:image/svg+xml,' + encodeURIComponent(svg) + '")';
        return el;
      }
      function loadWorlds() {
        var request = ++worldRequest;
        return fetch("/api/worlds", { headers: { Accept: "application/json" } })
          .then(function (res) {
            if (!res.ok) throw new Error("HTTP " + res.status);
            return res.json();
          })
          .then(function (data) {
            if (request !== worldRequest) return;
            var firstLoad = !worldData;
            worldData = data;
            syncServerSelection({ selected: data.selectedVersionId, selectedLevel: data.selectedLevel,
              noWorld: data.noWorld, noWorldReason: data.noWorldReason, runningLevel: data.activeLevel });
            if (newWorldVersionSelect) {
              Array.from(newWorldVersionSelect.options).forEach(function (opt) { opt.textContent = versionLabel(opt.value); });
            }
            if (firstLoad && data.noWorld) chooseVersion(selectedId);
            else {
              updateVersionChips();
              syncNewWorldVersionLabel();
              renderWorlds(data);
            }
            createBtn.disabled = !data.canImport || Boolean(pendingSwitch || (data.noWorld && data.activeLevel));
            importBtn.disabled = Boolean(activeImport) || !data.canImport;
            if (!data.canImport) {
              setInlineNotice(worldNotice, "err", "World data directory is not writable from the web container.");
            }
          })
          .catch(function (err) {
            if (request === worldRequest) {
              worldData = null;
              createBtn.disabled = true;
              worldsListEl.textContent = "Unable to list worlds: " + (err && err.message ? err.message : "network error");
            }
          });
      }

      createForm.addEventListener("submit", function (e) {
        e.preventDefault();
        if (!worldData || createBtn.disabled) return;
        reviewSwitch(worldData, {
          name: newWorldNameInput.value.trim(),
          levelType: newWorldTypeSelect.value,
          seed: newWorldSeedInput.value.trim(),
          version: newWorldVersionSelect ? newWorldVersionSelect.value : selectedId
        }, null, true);
      });

      if (nameInput) {
        nameInput.addEventListener("input", function () {
          nameAutoFilled = nameInput.value.trim() === "";
        });
      }

      // Catch the wrong file before a long upload. Every .zip starts with the bytes "PK".
      async function checkWorldFile(file) {
        if (file.size > MAX_UPLOAD_BYTES) {
          return "This file is " + formatBytes(file.size) + ". The maximum is " + MAX_UPLOAD_LABEL + ".";
        }
        try {
          var head = new Uint8Array(await file.slice(0, 2).arrayBuffer());
          if (head[0] === 0x50 && head[1] === 0x4b) return "";
        } catch (_err) {
          return "This file could not be read. Choose it again.";
        }
        return "This isn't a .zip file. Zip your world folder first, then choose the .zip.";
      }
      async function reportWorldFile() {
        var f = fileInput.files && fileInput.files[0];
        if (!f) return;
        var problem = await checkWorldFile(f);
        if (fileInput.files[0] === f) setInlineNotice(worldNotice, "err", problem);
      }

      if (fileInput) {
        fileInput.addEventListener("change", function () {
          reportWorldFile();
          var f = fileInput.files && fileInput.files[0];
          if (f && nameInput && (nameAutoFilled || !nameInput.value.trim())) {
            nameInput.value = slugifyFilename(f.name);
            nameAutoFilled = true;
          }
        });
      }

      if (dropZone && fileInput) {
        ["dragenter", "dragover"].forEach(function (evName) {
          dropZone.addEventListener(evName, function (e) {
            e.preventDefault();
            dropZone.classList.add("dragover");
          });
        });
        ["dragleave", "drop"].forEach(function (evName) {
          dropZone.addEventListener(evName, function (e) {
            e.preventDefault();
            dropZone.classList.remove("dragover");
          });
        });
        dropZone.addEventListener("drop", function (e) {
          if (activeImport) return;
          var files = e.dataTransfer && e.dataTransfer.files;
          if (!files || !files.length) return;
          try {
            fileInput.files = files;
            reportWorldFile();
          } catch (_ignore) {
            // Some browsers disallow assigning fileInput.files
          }
          if (nameInput && (nameAutoFilled || !nameInput.value.trim())) {
            nameInput.value = slugifyFilename(files[0].name);
            nameAutoFilled = true;
          }
        });
      }

      // Shortcut under Saved worlds: drop a .zip (or click to browse) to jump straight into Import.
      var quickImportBtn = document.getElementById("quick-import-btn");
      if (quickImportBtn && fileInput) {
        quickImportBtn.addEventListener("click", function () {
          showWorldPanel("import");
          fileInput.click();
        });
        ["dragenter", "dragover"].forEach(function (evName) {
          quickImportBtn.addEventListener(evName, function (e) {
            e.preventDefault();
            quickImportBtn.classList.add("dragover");
          });
        });
        ["dragleave", "drop"].forEach(function (evName) {
          quickImportBtn.addEventListener(evName, function (e) {
            e.preventDefault();
            quickImportBtn.classList.remove("dragover");
          });
        });
        quickImportBtn.addEventListener("drop", function (e) {
          if (activeImport) return;
          var files = e.dataTransfer && e.dataTransfer.files;
          if (!files || !files.length) return;
          showWorldPanel("import");
          try {
            fileInput.files = files;
            reportWorldFile();
          } catch (_ignore) {
            // Some browsers disallow assigning fileInput.files
          }
          if (nameInput && (nameAutoFilled || !nameInput.value.trim())) {
            nameInput.value = slugifyFilename(files[0].name);
            nameAutoFilled = true;
          }
          if (nameInput) nameInput.focus();
        });
      }

      function setImportJob(job) {
        activeImport = job;
        progressWrap.classList.toggle("visible", Boolean(job));
        progressFill.style.width = "0%";
        importBtn.disabled = Boolean(job) || Boolean(worldData && !worldData.canImport);
        quickImportBtn.disabled = Boolean(job);
        cancelImportBtn.disabled = false;
      }

      function dismissImport(message) {
        setImportJob(null);
        importForm.reset();
        nameAutoFilled = true;
        if (!importForm.hidden) showWorldPanel("saved");
        setInlineNotice(worldNotice, "ok", message);
      }

      dismissImportBtn.addEventListener("click", function () {
        dismissImport("");
      });
      cancelImportBtn.addEventListener("click", async function () {
        var job = activeImport;
        if (!job || cancelImportBtn.disabled) return;
        if (!job.xhr) {
          dismissImport("Import cancelled.");
          return;
        }
        if (!job.uploaded) {
          job.xhr.abort();
          return;
        }
        // Keep listening for the final outcome if the server is already publishing the world.
        cancelImportBtn.disabled = true;
        progressLabel.textContent = "Cancelling import…";
        try {
          var res = await fetch("/api/worlds/import/cancel?name=" + encodeURIComponent(job.name), {
            method: "POST", headers: { "X-Import-Id": job.id }
          });
          if (job !== activeImport || res.ok) return;
          handleLockedResponse(res.status);
        } catch (_err) {
          if (job !== activeImport) return;
        }
        progressLabel.textContent = "Could not confirm cancellation. Try again or wait for the import to finish.";
        cancelImportBtn.disabled = false;
      });

      if (importForm) {
        importForm.addEventListener("submit", async function (e) {
          e.preventDefault();
          if (activeImport) return;
          var file = fileInput && fileInput.files && fileInput.files[0];
          var worldName = nameInput ? nameInput.value.trim() : "";

          if (!file) {
            setInlineNotice(worldNotice, "err", "Choose a .zip world archive first.");
            return;
          }
          if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(worldName)) {
            setInlineNotice(worldNotice, "err", "World name must start with a letter or number and use only letters, numbers, hyphens, or underscores.");
            return;
          }

          var job = { name: worldName, uploaded: false, xhr: null };
          setImportJob(job);
          setInlineNotice(worldNotice, "", "");
          progressLabel.textContent = "Checking " + file.name + "…";
          var problem = await checkWorldFile(file);
          if (job !== activeImport) return;
          if (problem) {
            setImportJob(null);
            setInlineNotice(worldNotice, "err", problem);
            return;
          }
          progressLabel.textContent = "Uploading " + file.name + " (" + formatBytes(file.size) + ")…";

          var xhr = new XMLHttpRequest();
          job.xhr = xhr;
          job.id = Array.from(crypto.getRandomValues(new Uint8Array(16)), function (b) {
            return b.toString(16).padStart(2, "0");
          }).join("");
          xhr.open("POST", "/api/worlds/import?name=" + encodeURIComponent(worldName), true);
          xhr.setRequestHeader("Content-Type", "application/zip");
          xhr.setRequestHeader("X-Import-Id", job.id);

          xhr.upload.onprogress = function (ev) {
            if (job === activeImport && ev.lengthComputable && ev.total > 0) {
              var pct = Math.floor((ev.loaded / ev.total) * 100);
              progressFill.style.width = pct + "%";
              progressLabel.textContent = "Uploading " + worldName + "… " + pct + "% (" + formatBytes(ev.loaded) + " / " + formatBytes(ev.total) + ")";
            }
          };
          xhr.upload.onload = function () {
            if (job !== activeImport) return;
            job.uploaded = true;
            progressFill.style.width = "100%";
            progressLabel.textContent = "Extracting and verifying " + worldName + "…";
          };

          xhr.onload = function () {
            if (job !== activeImport) return;

            var body = null;
            try {
              body = JSON.parse(xhr.responseText || "{}");
            } catch (_err) {
              body = null;
            }

            if (body && body.cancelled) {
              dismissImport("Import cancelled.");
              return;
            }
            setImportJob(null);
            if (xhr.status >= 200 && xhr.status < 300 && body && body.ok) {
              importForm.reset();
              nameAutoFilled = true;
              var iw = body.world || {};
              var details =
                (iw.mcVersion ? "Minecraft " + iw.mcVersion + ", " : "") +
                iw.filesExtracted +
                " files, " +
                formatBytes(iw.extractedBytes);
              showWorldPanel("saved");
              expandWorlds();
              chooseVersion("");
              setInlineNotice(worldNotice, "ok", 'Imported "' + iw.name + '" (' + details + ").");
              loadWorlds();
            } else {
              handleLockedResponse(xhr.status);
              setInlineNotice(worldNotice, "err", (body && body.error) || "Import failed (HTTP " + xhr.status + ").");
            }
          };

          xhr.onabort = function () {
            if (job === activeImport) dismissImport("Import cancelled.");
          };
          xhr.onerror = function () {
            if (job !== activeImport) return;
            setImportJob(null);
            setInlineNotice(worldNotice, "err", "Network error while uploading the world archive.");
          };

          xhr.send(file);
        });
      }

      syncHeroAddress();
      loadWorlds();

      if (!EULA_ACCEPTED) {
        setPageTitle("Setup needed");
        // Accepting the EULA restarts this Pocket; load the full dashboard once it is back.
        setInterval(function () {
          fetch("/api/status", { headers: { Accept: "application/json" } })
            .then(function (res) { return res.json(); })
            .then(function (data) { if (data.setupRequired === false) window.location.reload(); })
            .catch(function () {});
        }, 5000);
        return;
      }

      var pollTimer = null;
      var inFlight = false;
      var startupCard = document.getElementById("startup-card");
      var startupTitle = document.getElementById("startup-title");
      var startupStep = document.getElementById("startup-step");
      var startupSteps = document.getElementById("startup-steps");
      var startupDetail = document.getElementById("startup-detail");
      var startupError = document.getElementById("startup-error");
      var startupLog = document.getElementById("startup-log");
      var startupLogToggle = document.getElementById("startup-log-toggle");
      var logOpen = false;
      var logAutoOpened = false;
      var lastOnline = null;
      var fastUntil = 0;
      var PHASES = ["preparing", "downloading", "starting", "world"];
      var PHASE_TITLES = {
        unknown: "Waiting for the server to start…",
        stopping: "Saving the world and stopping…",
        preparing: "Preparing server",
        downloading: "Downloading Minecraft",
        starting: "Starting Minecraft server",
        world: "Loading world",
        online: "Almost ready…"
      };

      function setLogOpen(open) {
        logOpen = open;
        if (startupLogToggle) {
          startupLogToggle.setAttribute("aria-expanded", String(open));
          startupLogToggle.textContent = open ? "Hide log" : "View log";
        }
        if (startupLog) {
          startupLog.hidden = !open || !startupLog.textContent;
          startupLog.scrollTop = startupLog.scrollHeight;
        }
      }
      if (startupLogToggle) {
        startupLogToggle.addEventListener("click", function () { setLogOpen(!logOpen); });
      }

      var startFailed = false;
      function setDown(down) {
        document.body.classList.toggle("is-down", down);
        syncHeroAddress();
      }

      function setStartingStatus() {
        setDown(startFailed);
        setServerStatus(startFailed ? "offline" : "starting", startFailed ? "Couldn't start" : "Starting");
        setPageTitle(startFailed ? "Couldn't start" : "Starting");
        if (startFailed) motdEl.textContent = "The server isn't running.";
      }

      function renderStartupError(s) {
        var key = s.error ? s.error + "|" + Boolean(s.previousAttempt) : "";
        if (startupError.dataset.key === key) return;
        startupError.dataset.key = key;
        startupError.textContent = "";
        startupError.className = "inline-notice" + (s.error ? " visible " + (s.previousAttempt ? "warn" : "err") : "");
        if (!s.error) return;
        var hint = document.createElement("p");
        hint.textContent = (s.previousAttempt ? "Trying again. The last start failed: " : "") + (s.errorHint || "");
        var raw = document.createElement("code");
        raw.textContent = s.error;
        startupError.append(hint, raw);
      }

      function renderStartup(s, online) {
        if (!startupCard) return;
        startupCard.hidden = Boolean(online);
        if (heroCard) heroCard.classList.toggle("is-starting", !online);
        startFailed = Boolean(!online && s && s.failed);
        if (heroCard) heroCard.classList.toggle("is-failed", startFailed);
        if (online) return;
        s = s || {};
        var phase = s.phase ? s.phase : "unknown";
        var idx = PHASES.indexOf(phase);
        var title = PHASE_TITLES[phase] || PHASE_TITLES.unknown;
        if (s.version && (phase === "downloading" || phase === "preparing" || phase === "starting")) {
          title += " " + s.version;
        }
        if (startFailed) {
          title = "The server couldn't start";
          setStartingStatus();
        }
        if (startupTitle) startupTitle.textContent = title;
        if (startupStep) startupStep.textContent = startFailed ? "Stopped" : idx >= 0 ? "Step " + (idx + 1) + " of " + PHASES.length : phase === "stopping" ? "Restarting" : "Waiting";

        if (startupSteps) {
          var items = startupSteps.querySelectorAll("li");
          for (var i = 0; i < items.length; i++) {
            var current = idx === i;
            items[i].classList.toggle("done", idx > i || phase === "online");
            items[i].classList.toggle("current", current);
            if (current) items[i].setAttribute("aria-current", "step");
            else items[i].removeAttribute("aria-current");
            var fill = items[i].querySelector(".seg-fill");
            if (!fill) continue;
            var pct = current && typeof s.percent === "number" && (phase === "downloading" || phase === "world")
              ? Math.max(4, Math.min(100, s.percent)) : null;
            fill.classList.toggle("indeterminate", current && pct === null && !startFailed);
            fill.style.width = pct === null ? "" : pct + "%";
          }
        }

        var lines = s.lines || [];
        var detail = "";
        if (phase === "downloading") {
          detail = s.detail || "Fetching the server files. The first time you use a version this can take a few minutes.";
          if (typeof s.percent === "number") detail = s.percent + "% · " + detail;
        } else if (phase === "world" && typeof s.percent === "number") {
          detail = "Preparing spawn area: " + s.percent + "%";
        } else if (phase === "stopping") {
          detail = "Players are disconnected while the server restarts.";
        } else if (phase === "unknown") {
          detail = "No startup output yet. If this stays here for a few minutes, click Restart in Pockets.";
        }
        // Unlocked viewers get the raw console tail, so show its latest line when there's no friendlier summary.
        var usingLine = !detail && lines.length > 0;
        if (usingLine) detail = lines[lines.length - 1];
        if (startFailed) {
          detail = "";
          usingLine = false;
        }
        if (!usingLine && !startFailed && s.updatedAt) {
          var ago = Math.max(0, Math.round((Date.now() - new Date(s.updatedAt).getTime()) / 1000));
          detail += (detail ? " · " : "") + "last update " + (ago < 5 ? "just now" : ago + "s ago");
        }
        if (startupDetail) {
          startupDetail.textContent = detail;
          startupDetail.classList.toggle("log-line", usingLine);
        }
        renderStartupError(s);

        if (startupLog) {
          startupLog.textContent = lines.join(String.fromCharCode(10));
          if (startupLogToggle) startupLogToggle.hidden = lines.length === 0;
          if (s.error && lines.length && !logAutoOpened) {
            logAutoOpened = true;
            logOpen = true;
          }
          setLogOpen(logOpen);
        }
      }

      function refreshStartup() {
        if (!startupCard) return;
        var revision = selectionRevision;
        fetch("/api/startup", { headers: { Accept: "application/json" } })
          .then(function (res) {
            if (!res.ok) throw new Error("HTTP " + res.status);
            return res.json();
          })
          .then(function (s) {
            if (lastOnline === null || revision !== selectionRevision) return;
            if (pendingSwitch && (s.error || Date.now() >= fastUntil)) {
              if (pendingSwitch.motd === undefined) {
                setInlineNotice(worldNotice, "warn", "Startup has not finished. Check the startup progress at the top for details.");
                if (worldNotice) worldNotice.dataset.startupWarn = "1";
              }
              pendingSwitch = null;
              syncMotdEditBtn();
              loadWorlds();
            }
            if (s.noWorld || s.phase === "paused") {
              fastUntil = 0;
              renderStartup(s, true);
              return;
            }
            if (!pendingSwitch && (s.phase === "online" || s.phase === "unknown") && lastOnline === true) fastUntil = 0;
            renderStartup(s, lastOnline === true && !pendingSwitch && s.phase !== "stopping" && Date.now() >= fastUntil);
          })
          .catch(function () {});
      }

      function startFastPolling(seconds, starting) {
        fastUntil = Date.now() + (seconds || 600) * 1000;
        lastOnline = false;
        renderStartup({ phase: starting ? "preparing" : "stopping" }, false);
        tick();
      }

      function tick() {
        refreshStatus();
        refreshStartup();
        if (pollTimer) clearTimeout(pollTimer);
        var fast = lastOnline !== true || Date.now() < fastUntil;
        pollTimer = setTimeout(tick, fast ? 2500 : 10000);
      }

      function renderChipList(container, names, kind, emptyText) {
        if (!container) return;
        // Rebuilding on every poll would drop keyboard focus, so only do it when the names change.
        var signature = JSON.stringify(names || []);
        if (container.dataset.names === signature) return;
        container.dataset.names = signature;
        container.textContent = "";
        if (!Array.isArray(names) || names.length === 0) {
          var empty = document.createElement("span");
          empty.className = "player-chips-empty";
          empty.textContent = emptyText;
          container.appendChild(empty);
          return;
        }
        names.forEach(function (name) {
          var chip = document.createElement("span");
          chip.className = "player-chip";
          var label = document.createElement("span");
          label.textContent = name;
          var btn = document.createElement("button");
          btn.type = "button";
          btn.textContent = "×";
          btn.setAttribute("data-access-remove", kind);
          btn.setAttribute("data-player", name);
          btn.setAttribute("aria-label", "Remove " + name);
          chip.appendChild(label);
          chip.appendChild(btn);
          container.appendChild(chip);
        });
      }

      function syncAccessLists(access) {
        if (!access) return;
        lastAccess = access;
        if (Array.isArray(access.whitelist)) {
          renderChipList(whitelistChips, access.whitelist, "whitelist", "No whitelisted players yet.");
        }
        if (Array.isArray(access.ops)) {
          renderChipList(opsChips, access.ops, "op", "No operators yet.");
        }
      }

      function syncServerSettings(cfg) {
        if (!cfg) return;
        if (cfg.mode) {
          lastModeVal = cfg.mode;
          if (settingsModeSelect && !settingsModeSelect.disabled) settingsModeSelect.value = cfg.mode;
          if (settingsMode) {
            if (cfg.modeOverridden && cfg.defaultMode) {
              settingsMode.title = "Changed in-game (resets to " + cfg.defaultMode + " on restart)";
            } else {
              settingsMode.removeAttribute("title");
            }
          }
        }
        if (cfg.difficulty) {
          lastDifficultyVal = cfg.difficulty;
          if (settingsDifficultySelect && !settingsDifficultySelect.disabled) settingsDifficultySelect.value = cfg.difficulty;
          if (settingsDifficulty) {
            if (cfg.difficultyOverridden && cfg.defaultDifficulty) {
              settingsDifficulty.title = "Changed in-game (resets to " + cfg.defaultDifficulty + " on restart)";
            } else {
              settingsDifficulty.removeAttribute("title");
            }
          }
        }
        if (settingsMaxPlayers && cfg.maxPlayers != null) {
          settingsMaxPlayers.textContent = String(cfg.maxPlayers);
        }
        if (typeof cfg.configuredMotd === "string") {
          configuredMotd = cfg.configuredMotd;
        }
        if (typeof cfg.motdPendingRestart === "boolean") {
          motdPendingRestart = cfg.motdPendingRestart;
        }
        syncMotdEditBtn();
        var wlCount = typeof cfg.whitelistCount === "number" ? cfg.whitelistCount : 0;
        var wlEnabled = typeof cfg.whitelistEnabled === "boolean" ? cfg.whitelistEnabled : wlCount > 0;
        if (whitelistToggleBtn && !whitelistToggleBtn.disabled) {
          whitelistToggleBtn.setAttribute("data-enabled", wlEnabled ? "true" : "false");
          whitelistToggleBtn.setAttribute("aria-pressed", wlEnabled ? "true" : "false");
          whitelistToggleBtn.classList.toggle("active", wlEnabled);
          whitelistToggleBtn.textContent = wlEnabled ? "On · Turn off" : "Off · Turn on";
        }
        if (tunnelWhitelistNote) {
          tunnelWhitelistNote.classList.toggle("warn", !wlEnabled);
          if (tunnelWhitelistIconPath) {
            tunnelWhitelistIconPath.setAttribute("d", wlEnabled ? "m8 12 3 3 5-6" : "M12 7v6m0 2v2");
          }
          if (tunnelWhitelistText) {
            if (wlEnabled) {
              tunnelWhitelistText.textContent = "Whitelist enabled (" + wlCount + " player" + (wlCount === 1 ? "" : "s") + ")";
            } else {
              tunnelWhitelistText.textContent = "Anyone with the public address can join.";
            }
            tunnelWhitelistBtn.hidden = wlEnabled;
          }
        }
      }

      function saveServerSetting(payload, selectEl, prevVal) {
        if (selectEl) selectEl.disabled = true;
        setInlineNotice(settingsNotice, "", "");
        fetch("/api/settings", {
          method: "POST",
          headers: { "Content-Type": "application/json", Accept: "application/json" },
          body: JSON.stringify(payload),
        })
          .then(function (res) {
            return res.json().then(function (body) {
              if (!res.ok) {
                handleLockedResponse(res.status);
                throw new Error((body && body.error) || "HTTP " + res.status);
              }
              return body;
            });
          })
          .then(function (body) {
            if (selectEl) selectEl.disabled = false;
            if (body.config) syncServerSettings(body.config);
            if (body.message) setInlineNotice(settingsNotice, body.appliedLive === false ? "warn" : "ok", body.message);
          })
          .catch(function (err) {
            if (selectEl) {
              selectEl.disabled = false;
              selectEl.value = prevVal;
            }
            setInlineNotice(settingsNotice, "err", err && err.message ? err.message : "Could not update setting.");
          });
      }

      if (settingsModeSelect) {
        settingsModeSelect.addEventListener("change", function () {
          var prev = lastModeVal;
          saveServerSetting({ mode: settingsModeSelect.value }, settingsModeSelect, prev);
        });
      }
      if (settingsDifficultySelect) {
        settingsDifficultySelect.addEventListener("change", function () {
          var prev = lastDifficultyVal;
          saveServerSetting({ difficulty: settingsDifficultySelect.value }, settingsDifficultySelect, prev);
        });
      }

      function openMotdEditor() {
        if (!motdDialog || pendingSwitch) return;
        var fields = motdFields(configuredMotd);
        motdLine1.value = fields.title;
        motdLine2.value = fields.subtitle;
        setInlineNotice(motdError, "", "");
        setInlineNotice(motdPendingNote, motdPendingRestart ? "warn" : "", motdPendingRestart ? "Saved — waiting for the next restart." : "");
        if (lastOnline === true) {
          if (lastOnlinePlayers > 0) {
            motdWarning.textContent = "Restarting now disconnects " + lastOnlinePlayers + (lastOnlinePlayers === 1 ? " online player." : " online players.");
            motdWarning.hidden = false;
            motdRestartHint.textContent = "";
            motdRestartHint.hidden = true;
          } else {
            motdWarning.hidden = true;
            motdRestartHint.textContent = "Applying now restarts the server (takes about a minute).";
            motdRestartHint.hidden = false;
          }
          motdSaveLater.hidden = false;
          motdSaveBtn.textContent = "Save & restart";
        } else {
          motdWarning.hidden = true;
          motdRestartHint.textContent = "Will appear the next time the server starts.";
          motdRestartHint.hidden = false;
          motdSaveLater.hidden = true;
          motdSaveBtn.textContent = "Save";
        }
        motdDialog.showModal();
        motdLine1.focus();
        if (fields.title === defaultServerTitle) motdLine1.select();
      }

      async function submitMotd(restart) {
        if (!motdDialog) return;
        var title = motdLine1.value.trim();
        var subtitle = motdLine2.value.trim();
        if (!title && subtitle) title = defaultServerTitle;
        var original = motdFields(configuredMotd);
        // Saving unchanged fields must not add the dashboard's fallback title to Minecraft.
        var nextMotd = title === original.title && subtitle === original.subtitle
          ? configuredMotd
          : subtitle ? title + String.fromCharCode(10) + subtitle : title;
        motdSaveBtn.disabled = motdSaveLater.disabled = motdCancel.disabled = true;
        setInlineNotice(motdError, "", "");
        try {
          var res = await fetch("/api/motd", {
            method: "POST",
            headers: { "Content-Type": "application/json", Accept: "application/json" },
            body: JSON.stringify({ motd: nextMotd, restart: restart }),
          });
          var body = await res.json();
          if (res.status === 401) {
            motdDialog.close();
            handleLockedResponse(res.status);
            return;
          }
          if (!res.ok) throw new Error((body && body.error) || "Could not update message of the day.");
          if (typeof body.configuredMotd === "string") configuredMotd = body.configuredMotd;
          if (body.config) syncServerSettings(body.config);
          motdDialog.close();
          if (body.restarting) {
            pendingSwitch = { motd: body.motd || "", sawOffline: false };
            syncMotdEditBtn();
            motdEl.textContent = "Restarting to update the message of the day…";
            startFastPolling(300, false);
          } else if (lastOnline !== true) {
            applyServerName(body.motd || "");
          }
        } catch (err) {
          setInlineNotice(motdError, "err", err && err.message ? err.message : "Could not update message of the day.");
        } finally {
          motdSaveBtn.disabled = motdSaveLater.disabled = motdCancel.disabled = false;
        }
      }

      if (motdEditBtn) motdEditBtn.addEventListener("click", openMotdEditor);
      if (motdCancel) motdCancel.addEventListener("click", function () { motdDialog.close(); });
      if (motdSaveLater) motdSaveLater.addEventListener("click", function () { submitMotd(false); });
      if (motdForm) {
        motdForm.addEventListener("submit", function (event) {
          event.preventDefault();
          submitMotd(lastOnline === true);
        });
      }

      function sendAccessUpdate(payload, busyEls, onSuccess, noticeEl, onError) {
        var notice = noticeEl || accessNotice;
        (busyEls || []).forEach(function (el) { if (el) el.disabled = true; });
        setInlineNotice(notice, "", "");
        fetch("/api/access", {
          method: "POST",
          headers: { "Content-Type": "application/json", Accept: "application/json" },
          body: JSON.stringify(payload),
        })
          .then(function (res) {
            return res.json().then(function (body) {
              if (!res.ok) {
                handleLockedResponse(res.status);
                throw new Error((body && body.error) || "HTTP " + res.status);
              }
              return body;
            });
          })
          .then(function (body) {
            (busyEls || []).forEach(function (el) { if (el) el.disabled = false; });
            if (body.config) syncServerSettings(body.config);
            if (body.access) syncAccessLists(body.access);
            if (body.presence) {
              lastPresence = body.presence;
              if (payload.action === "whitelist-add") addingPlayer = "";
              if (lastStatusMc && lastStatusMc.online) {
                renderPlayers(lastStatusMc.playerSample, lastStatusMc.playersOnline, lastStatusMc.playersMax, lastPresence);
              }
            }
            if (body.message) setInlineNotice(notice, "ok", body.message);
            if (onSuccess) onSuccess(body);
          })
          .catch(function (err) {
            (busyEls || []).forEach(function (el) { if (el) el.disabled = false; });
            if (onError) onError();
            setInlineNotice(notice, "err", err && err.message ? err.message : "Could not update access list.");
          });
      }

      if (whitelistToggleBtn) {
        whitelistToggleBtn.addEventListener("click", function () {
          var currentlyOn = whitelistToggleBtn.getAttribute("data-enabled") === "true";
          if (currentlyOn) sendAccessUpdate({ action: "whitelist-toggle", enabled: false }, [whitelistToggleBtn]);
          else enableWhitelist(whitelistToggleBtn, accessNotice);
        });
      }

      // Say who would be shut out before turning the whitelist on. Operators can always join.
      async function enableWhitelist(btn, notice) {
        var names = (lastAccess && lastAccess.whitelist) || [];
        var allowed = names.concat((lastAccess && lastAccess.ops) || []).map(function (n) { return n.toLowerCase(); });
        var online = lastStatusMc && lastStatusMc.online && Array.isArray(lastStatusMc.playerSample) ? lastStatusMc.playerSample : [];
        var left = online.map(function (p) { return typeof p === "string" ? p : p.name; }).filter(function (n) {
          return n && allowed.indexOf(n.toLowerCase()) === -1;
        });
        var text = !names.length ? "The whitelist is empty, so only operators could join. Add players under Player access first if you want others to play."
          : "";
        var addable = left.filter(function (n) { return /^[A-Za-z0-9_]{1,16}$/.test(n); });
        var unseen = lastStatusMc && lastStatusMc.online ? lastStatusMc.playersOnline - online.length : 0;
        if (left.length) {
          text = "Online now but not on the list: " + left.join(", ") + ". Without being added, they won't be able to join again.";
          if (unseen > 0) text += " " + unseen + " more online " + (unseen === 1 ? "player isn't" : "players aren't") + " shown here.";
        }
        var choice = text ? await askConfirm("Turn on the whitelist?", text,
          addable.length ? (addable.length === 1 ? "Add them and turn on" : "Add all " + addable.length + " and turn on") : "Turn on whitelist",
          addable.length ? "primary" : "warn-btn", addable.length ? "Turn on without them" : "") : "ok";
        if (!choice) return;
        if (choice === "ok" && addable.length) {
          btn.disabled = true;
          try {
            for (var i = 0; i < addable.length; i++) {
              var res = await fetch("/api/access", {
                method: "POST",
                headers: { "Content-Type": "application/json", Accept: "application/json" },
                body: JSON.stringify({ action: "whitelist-add", player: addable[i] })
              });
              var body = await res.json();
              if (res.status === 401) handleLockedResponse(401, "whitelist");
              if (!res.ok) throw new Error("Could not add " + addable[i] + ", so the whitelist is still off. " + (body.error || ""));
              syncAccessLists(body.access);
            }
          } catch (err) {
            btn.disabled = false;
            setInlineNotice(notice, "err", err && err.message ? err.message : "Could not update the whitelist.");
            return;
          }
        }
        sendAccessUpdate({ action: "whitelist-toggle", enabled: true }, [btn], function () {
          if (notice !== accessNotice) tunnelToggleBtn.focus({ preventScroll: true });
          else btn.focus({ preventScroll: true });
        }, notice);
      }
      if (tunnelWhitelistBtn) {
        tunnelWhitelistBtn.addEventListener("click", function () {
          if (document.body.classList.contains("locked")) {
            flashLock("Enter the dashboard password to turn on the whitelist.", "whitelist");
            return;
          }
          enableWhitelist(tunnelWhitelistBtn, tunnelNotice);
        });
      }

      function bindPlayerAddForm(form, input, action) {
        if (!form || !input) return;
        form.addEventListener("submit", function (e) {
          e.preventDefault();
          var name = input.value.trim();
          if (!/^[A-Za-z0-9_]{1,16}$/.test(name)) {
            setInlineNotice(accessNotice, "err", "Enter a valid Minecraft username (1–16 letters, numbers, or underscores).");
            input.focus();
            return;
          }
          var btn = form.querySelector("button[type=submit]");
          sendAccessUpdate({ action: action, player: name }, [input, btn], function () {
            input.value = "";
          });
        });
      }
      bindPlayerAddForm(whitelistAddForm, whitelistAddInput, "whitelist-add");
      bindPlayerAddForm(opsAddForm, opsAddInput, "op-add");

      function bindChipRemove(container, action) {
        if (!container) return;
        container.addEventListener("click", function (e) {
          var btn = e.target && e.target.closest ? e.target.closest("button[data-access-remove]") : null;
          if (!btn) return;
          var player = btn.getAttribute("data-player") || "";
          if (!player) return;
          var addInput = action === "op-remove" ? opsAddInput : whitelistAddInput;
          sendAccessUpdate({ action: action, player: player }, [btn], function () {
            var undo = document.createElement("button");
            undo.type = "button";
            undo.textContent = "Undo";
            undo.setAttribute("aria-label", "Undo: add " + player + " back");
            undo.addEventListener("click", function () {
              sendAccessUpdate({ action: action.replace("remove", "add"), player: player }, [undo], function () {
                addInput.focus({ preventScroll: true });
              });
            });
            accessNotice.appendChild(undo);
            undo.focus();
          });
        });
      }
      bindChipRemove(whitelistChips, "whitelist-remove");
      bindChipRemove(opsChips, "op-remove");

      function refreshStatus() {
        if (inFlight) return;
        inFlight = true;
        var revision = selectionRevision;
        fetch("/api/status", { headers: { Accept: "application/json" } })
          .then(function (res) {
            if (!res.ok) throw new Error("HTTP " + res.status);
            return res.json();
          })
          .then(function (data) {
            if (revision !== selectionRevision) return;
            showError("");
            if (typeof data.playitPaused === "boolean") setTunnelPaused(data.playitPaused);
            if (typeof data.lanAddress === "string") applyLanAddressUi(data.lanAddress);
            if (data.config) syncServerSettings(data.config);
            if (data.access) syncAccessLists(data.access);
            var mc = data.minecraft || {};
            lastStatusMc = mc;
            var vState = data.version || null;
            lastPresence = data.presence || null;
            lastCheckedAt = Date.now();
            if (refreshBtn) refreshBtn.classList.remove("stale");
            heroCard.classList.remove("is-stale");
            updateCheckedLabel();

            var changed = vState && worldData && (
              vState.selected !== worldData.selectedVersionId || vState.noWorld !== worldData.noWorld ||
              vState.runningLevel !== worldData.activeLevel || vState.running !== worldData.runningVersion ||
              (!vState.noWorld && vState.selectedLevel !== worldData.selectedLevel)
            );
            // Recover by itself if the worlds list failed to load earlier.
            if (!worldData) loadWorlds();
            if (vState && !pendingSwitch) syncServerSelection(vState);
            if (mc.online && !(vState && vState.noWorld)) {
              var wasOffline = lastOnline === false || lastOnline === null;
              lastOnline = true;
              lastOnlinePlayers = typeof mc.playersOnline === "number" ? mc.playersOnline : 0;
              var switchFinished = false;
              if (pendingSwitch && pendingSwitch.motd !== undefined) {
                var liveMotdClean = String(mc.motd || "").trim();
                var wantMotdClean = String(pendingSwitch.motd || "").trim();
                if (pendingSwitch.sawOffline || (wantMotdClean && liveMotdClean === wantMotdClean)) {
                  pendingSwitch = null;
                  switchFinished = true;
                  fastUntil = 0;
                }
              } else if (pendingSwitch && vState) {
                var versionMatched = !pendingSwitch.id || !vState.running || vState.running === pendingSwitch.id;
                var levelMatched = !pendingSwitch.level || vState.runningLevel === pendingSwitch.level;
                if (
                  (versionMatched && levelMatched && (vState.running === pendingSwitch.id || vState.runningLevel === pendingSwitch.level)) ||
                  (pendingSwitch.sawOffline &&
                    (!vState.running || vState.running === vState.selected) &&
                    (!vState.runningLevel || vState.runningLevel === vState.selectedLevel))
                ) {
                  pendingSwitch = null;
                  switchFinished = true;
                  fastUntil = 0;
                  setInlineNotice(worldNotice, "", "");
                }
              }
              syncMotdEditBtn();
              if (!pendingSwitch && worldNotice && worldNotice.dataset.startupWarn) {
                setInlineNotice(worldNotice, "", "");
              }
              if (wasOffline || switchFinished || changed) loadWorlds();
              if (startupCard && startupCard.hidden === false && !pendingSwitch && Date.now() >= fastUntil) {
                renderStartup(null, true);
              }
              setServerStatus(pendingSwitch ? "starting" : "online", pendingSwitch ? "Restarting" : "Online");
              setDown(false);
              var secondLine = applyServerName(mc.motd);
              setPageTitle(pendingSwitch ? "Restarting" : mc.playersOnline + " online");
              if (!pendingSwitch) motdEl.textContent = secondLine;
              else if (pendingSwitch.motd !== undefined) motdEl.textContent = "Restarting to update the message of the day…";
              if (playersStat) playersStat.textContent = String(mc.playersOnline) + " / " + String(mc.playersMax);
              if (versionStat && mc.version) versionStat.textContent = mc.version;
              if (latencyStat) latencyStat.textContent = typeof mc.latencyMs === "number" ? mc.latencyMs + " ms" : "—";
              iconEl.src = mc.favicon && !data.defaultServerIcon ? mc.favicon : "/favicon.svg";
              renderPlayers(mc.playerSample, mc.playersOnline, mc.playersMax, lastPresence);
            } else if (vState && vState.noWorld) {
              setDown(true);
              var wasRunningBefore = lastOnline !== false;
              lastOnline = false;
              lastOnlinePlayers = 0;
              pendingSwitch = null;
              syncMotdEditBtn();
              fastUntil = 0;
              if (data.config && typeof data.config.motd === "string") applyServerName(data.config.motd);
              if (startupCard) renderStartup(null, true);
              setServerStatus("warn", vState.runningLevel ? "Stopping" : "Select a world");
              setPageTitle(vState.runningLevel ? "Stopping" : "Select a world");
              motdEl.textContent = vState.runningLevel ? "Waiting for " + vState.runningLevel + " to stop."
                : "Paused on Minecraft " + versionLabel(selectedId) + ".";
              if (versionStat) versionStat.textContent = "—";
              if (playersStat) playersStat.textContent = "0 / " + String((data.config && data.config.maxPlayers) || "—");
              if (latencyStat) latencyStat.textContent = "—";
              renderPlayersOffline(document.body.classList.contains("locked") ? "The server is paused." : "Select or create a compatible world in Worlds & versions to start the server.", data.config && data.config.maxPlayers);
              if (wasRunningBefore || changed) {
                if (changed && !vState.runningLevel) setInlineNotice(worldNotice, "", "");
                loadWorlds();
              } else if (worldNotice && worldNotice.dataset.startupWarn) {
                setInlineNotice(worldNotice, "", "");
              }
            } else {
              lastOnline = false;
              lastOnlinePlayers = 0;
              if (pendingSwitch) pendingSwitch.sawOffline = true;
              syncMotdEditBtn();
              if (changed) loadWorlds();
              if (!pendingSwitch && data.config && typeof data.config.motd === "string") applyServerName(data.config.motd);
              motdEl.textContent = pendingSwitch
                ? (pendingSwitch.motd !== undefined
                    ? "Restarting to update the message of the day…"
                    : "Loading " + pendingSwitch.level + " on Minecraft " + versionLabel(pendingSwitch.id) + "…")
                : worldData && !worldData.hasWorlds
                  ? "The first start downloads Minecraft and creates your world, usually in 30–90 seconds."
                  : "The server is starting.";
              setStartingStatus();
              if (versionStat) versionStat.textContent = "—";
              if (playersStat) playersStat.textContent = "0 / " + String((data.config && data.config.maxPlayers) || "—");
              if (latencyStat) latencyStat.textContent = "—";
              renderPlayersOffline(startFailed ? "Players will appear here once the server is running." : "Players will appear here once the server finishes starting.", data.config && data.config.maxPlayers);
            }
          })
          .catch(function () {
            setServerStatus("offline", "Unreachable");
            if (refreshBtn) refreshBtn.classList.add("stale");
            if (checkedStat) checkedStat.textContent = "Retry now";
            heroCard.classList.add("is-stale");
            setDown(true);
            [playersStat, versionStat, latencyStat].forEach(function (el) { if (el) el.textContent = "—"; });
            setPageTitle("Unreachable");
            renderPlayersOffline("Player status unavailable.");
            showError("Can't reach the dashboard. Retrying.");
          })
          .finally(function () {
            inFlight = false;
          });
      }

      function updateCheckedLabel() {
        if (!checkedStat || !lastCheckedAt || (refreshBtn && refreshBtn.classList.contains("stale"))) return;
        var secs = Math.round((Date.now() - lastCheckedAt) / 1000);
        checkedStat.textContent = "Live · updated " + (secs < 5 ? "just now" : secs < 60 ? secs + "s ago" : formatAgo(new Date(lastCheckedAt).toISOString()));
      }
      setInterval(updateCheckedLabel, 5000);

      if (refreshBtn) refreshBtn.addEventListener("click", function () {
        tick();
        loadWorlds();
      });
      tick();
      window.addEventListener("beforeunload", function () {
        if (pollTimer) clearTimeout(pollTimer);
      });
    })();
  </script>
</body>
</html>`;
}

function createApp(options = {}) {
  const host = options.host || process.env.HOST || "0.0.0.0";
  const port = Number(options.port ?? process.env.PORT ?? 8080);
  const dataDir = options.dataDir || process.env.DATA_DIR || "/data";
  const mcHost = options.mcHost || process.env.MC_HOST || "mc";
  const mcPort = Number(options.mcPort ?? process.env.MC_PORT ?? 25565);
  const pingTimeoutMs = Number(options.pingTimeoutMs ?? 2500);
  const maxUploadBytes = Number(options.maxUploadBytes ?? process.env.MAX_UPLOAD_BYTES ?? DEFAULT_MAX_UPLOAD_BYTES);
  const maxExtractedBytes = Number(options.maxExtractedBytes ?? DEFAULT_MAX_EXTRACTED_BYTES);
  const maxEntries = Number(options.maxEntries ?? DEFAULT_MAX_ENTRIES);
  const maxDatapackUploadBytes = Number(options.maxDatapackUploadBytes ?? DEFAULT_MAX_DATAPACK_UPLOAD_BYTES);
  const maxDatapackExtractedBytes = Number(options.maxDatapackExtractedBytes ?? DEFAULT_MAX_DATAPACK_EXTRACTED_BYTES);
  const maxDatapackEntries = Number(options.maxDatapackEntries ?? DEFAULT_MAX_DATAPACK_ENTRIES);
  const datapackLogSettleMs = Number(options.datapackLogSettleMs ?? 350);

  const eulaAccepted = isTruthyFlag(options.eula ?? process.env.MC_EULA ?? "");
  const opsList = parseCsvList(options.ops ?? process.env.MC_OPS ?? "");
  const whitelistList = parseCsvList(options.whitelist ?? process.env.MC_WHITELIST ?? "");
  const playitConfigured =
    options.playitConfigured !== undefined
      ? isTruthyFlag(options.playitConfigured)
      : Boolean(String(options.playitSecretKey ?? process.env.PLAYIT_SECRET_KEY ?? "").trim());
  const playitAddress = String(options.playitAddress ?? process.env.PLAYIT_ADDRESS ?? "").trim();

  const config = {
    eulaAccepted,
    type: options.type || process.env.MC_TYPE || "VANILLA",
    version: String(options.version || process.env.MC_VERSION || "LATEST").split(",")[0].trim() || "LATEST",
    versionOptions: parseVersionList(options.version || process.env.MC_VERSION || "LATEST"),
    level: String(options.level ?? process.env.MC_LEVEL ?? "world").trim() || "world",
    memory: options.memory || process.env.MC_MEMORY || "2G",
    mode: options.mode || process.env.MC_MODE || "survival",
    difficulty: options.difficulty || process.env.MC_DIFFICULTY || "normal",
    motd: String(options.motd ?? process.env.MC_MOTD ?? DEFAULT_MOTD).replace(/\r\n?/g, "\n").replace(/\n+$/, ""),
    maxPlayers: options.maxPlayers || process.env.MC_MAX_PLAYERS || "20",
    opsCount: opsList.length,
    whitelistCount: whitelistList.length,
    playitConfigured,
    playitAddress: classifyHost(playitAddress) === "device" ? "" : playitAddress,
  };

  const activeImports = new Map();
  const rconHost = options.rconHost || mcHost;
  const rconPort = Number(options.rconPort ?? process.env.MC_RCON_PORT ?? 25575);
  const rconPassword = String(options.rconPassword ?? process.env.RCON_PASSWORD ?? "");
  const sendRcon = options.sendRcon || sendRconCommand;
  const selectedVersionFile = path.join(dataDir, ".pockets-selected-version");
  const runningVersionFile = path.join(dataDir, ".pockets-running-version");
  const selectedLevelFile = path.join(dataDir, ".pockets-selected-level");
  const runningLevelFile = path.join(dataDir, ".pockets-running-level");
  const envLevelFile = path.join(dataDir, ".pockets-env-level");
  const selectedDifficultyFile = path.join(dataDir, ".pockets-selected-difficulty");
  const envDifficultyFile = path.join(dataDir, ".pockets-env-difficulty");
  const selectedModeFile = path.join(dataDir, ".pockets-selected-mode");
  const envModeFile = path.join(dataDir, ".pockets-env-mode");
  const selectedMotdFile = path.join(dataDir, ".pockets-selected-motd");
  const envMotdFile = path.join(dataDir, ".pockets-env-motd");
  let motdResetPending = false;
  const newWorldFile = path.join(dataDir, ".pockets-new-world");
  const noWorldFile = path.join(dataDir, ".pockets-no-world");
  const latestVersionFile = path.join(dataDir, ".pockets-latest-version");
  const versionWorldsFile = path.join(dataDir, ".pockets-version-worlds.json");
  const lanAddressFile = path.join(dataDir, ".pockets-lan-address");
  const playitPauseFile = path.join(dataDir, ".pockets-playit-paused");
  const startupLogFile = path.join(dataDir, ".pockets-startup.log");
  const lastSeenFile = path.join(dataDir, ".pockets-last-seen.json");
  const serverPropertiesFile = path.join(dataDir, "server.properties");
  const opsJsonFile = path.join(dataDir, "ops.json");
  const whitelistJsonFile = path.join(dataDir, "whitelist.json");
  const latestLogFile = path.join(dataDir, "logs", "latest.log");
  const statusCacheTtlMs = Number(options.statusCacheTtlMs ?? STATUS_CACHE_TTL_MS);
  const presenceIntervalMs = Number(options.presenceIntervalMs ?? PRESENCE_INTERVAL_MS);
  const prevStartupLogFile = path.join(dataDir, ".pockets-prev-startup.log");
  let latestVersionCache = "";

  async function readVersionWorldsMap() {
    try {
      const parsed = JSON.parse(await fs.promises.readFile(versionWorldsFile, "utf8"));
      return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
    } catch (_err) {
      return {};
    }
  }

  async function rememberVersionWorld(versionId, worldName) {
    const v = String(versionId || "").trim();
    const w = String(worldName || "").trim();
    if (!v || !w) return;
    try {
      const current = await readVersionWorldsMap();
      if (current[v] === w) return;
      current[v] = w;
      await fs.promises.mkdir(dataDir, { recursive: true });
      await writeFileAtomic(versionWorldsFile, `${JSON.stringify(current, null, 2)}\n`);
    } catch (_err) {
      // Best-effort preference persistence
    }
  }

  async function getKnownLatestVersion() {
    if (latestVersionCache) return latestVersionCache;
    const saved = await readTrimmed(latestVersionFile);
    if (saved) latestVersionCache = saved;
    return latestVersionCache;
  }

  async function rememberLatestVersion(versionStr) {
    const clean = String(versionStr || "").trim();
    if (!clean || /^(latest|snapshot)$/i.test(clean) || clean === latestVersionCache) return;
    latestVersionCache = clean;
    try {
      await fs.promises.mkdir(dataDir, { recursive: true });
      await writeFileAtomic(latestVersionFile, `${clean}\n`);
    } catch (_err) {
      // Best-effort cache persistence
    }
  }

  async function readNoWorldState() {
    try {
      const raw = await fs.promises.readFile(noWorldFile, "utf8");
      const lines = raw.split(/\r?\n/);
      return {
        previousWorld: (lines[0] || "").trim() || null,
        previousWorldVersion: (lines[1] || "").trim() || null,
        targetVersion: (lines[2] || "").trim() || null,
        mismatchKind: (lines[3] || "").trim() || "newer",
      };
    } catch (_err) {
      return null;
    }
  }

  async function readLanAddress() {
    const saved = await readTrimmed(lanAddressFile);
    return classifyHost(saved) === "device" ? "" : saved;
  }

  async function isPlayitPaused() {
    if (!config.playitConfigured) return false;
    try {
      const stat = await fs.promises.stat(playitPauseFile);
      return stat.isFile();
    } catch (_err) {
      return false;
    }
  }

  async function writeFileAtomic(filePath, content) {
    const tmp = `${filePath}.${crypto.randomBytes(4).toString("hex")}.tmp`;
    try {
      await fs.promises.writeFile(tmp, content, "utf8");
      await fs.promises.rename(tmp, filePath);
    } catch (err) {
      await fs.promises.rm(tmp, { force: true }).catch(() => {});
      throw err;
    }
  }

  // The mc entrypoint wakes as soon as the pause marker disappears. Keep it
  // in place across both writes, including when switching directly from play.
  async function commitWorldSelection(before, level, version, generation = null) {
    await fs.promises.mkdir(dataDir, { recursive: true });
    await writeFileAtomic(envLevelFile, `${config.level}\n`);
    if (generation) await writeFileAtomic(newWorldFile, generation);
    else await fs.promises.rm(newWorldFile, { force: true });
    const guard = !before.noWorld && version && version !== before.selected;
    if (guard) await writeFileAtomic(noWorldFile, `${before.rememberedLevel}\n\n${version}\npending\n`);
    try {
      if (version) await writeFileAtomic(selectedVersionFile, version + "\n");
      await writeFileAtomic(selectedLevelFile, level + "\n");
    } catch (err) {
      // If rollback itself fails, the guard still prevents a mismatched boot.
      if (guard) {
        await writeFileAtomic(selectedVersionFile, before.selected + "\n");
        await fs.promises.rm(noWorldFile, { force: true });
      }
      throw err;
    }
    await fs.promises.rm(prevStartupLogFile, { force: true }).catch(() => {});
    await fs.promises.rm(noWorldFile, { force: true });
  }

  async function tryTriggerRestart(label, actionVerb = "Switching to") {
    let restarting = false;
    let message = `Saved. ${label} will be used the next time the server starts.`;
    if (config.eulaAccepted && rconPassword) {
      try {
        await sendRcon({ host: rconHost, port: rconPort, password: rconPassword, command: "stop" });
        restarting = true;
        cachedStatus = null;
        message = `${actionVerb} ${label}. The server is saving and restarting; this can take a minute or two.`;
      } catch (err) {
        message = `Saved ${label}, but the server could not be restarted automatically (${err instanceof Error ? err.message : "RCON error"}). Click Restart in Pockets to apply it.`;
      }
    }
    return { restarting, message };
  }

  // Downloads: a world is prepared first (so errors are reported in the page), then fetched once by token.
  const exportsRoot = path.join(dataDir, ".world-exports");
  const pendingExports = new Map();
  let snapshotInProgress = false;
  const rcon = async (command, timeoutMs) =>
    sendRcon({ host: rconHost, port: rconPort, password: rconPassword, command, ...(timeoutMs ? { timeoutMs } : {}) });

  async function getLiveDatapackState(worldName, versionState) {
    if (
      !versionState ||
      worldName !== versionState.runningLevel ||
      versionState.noWorld ||
      !config.eulaAccepted ||
      !rconPassword
    ) {
      return null;
    }
    try {
      const enabledRes = await rcon("datapack list enabled", 5000);
      const availableRes = await rcon("datapack list available", 5000);
      return {
        enabled: parseRconDatapackList(enabledRes),
        available: parseRconDatapackList(availableRes),
      };
    } catch (_err) {
      return null;
    }
  }

  async function runRconWithLogCapture(command) {
    const beforeStat = await fs.promises.stat(latestLogFile).catch(() => null);
    const beforeSize = beforeStat && beforeStat.isFile() ? beforeStat.size : 0;
    const beforeIno = beforeStat && beforeStat.isFile() ? beforeStat.ino : null;

    const response = await rcon(command, 15000);

    if (datapackLogSettleMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, datapackLogSettleMs));
    }

    let reloadErrors = [];
    try {
      const afterStat = await fs.promises.stat(latestLogFile);
      if (afterStat.isFile()) {
        const startOffset =
          beforeIno !== null && afterStat.ino === beforeIno && afterStat.size >= beforeSize
            ? beforeSize
            : Math.max(0, afterStat.size - 16384);
        const bytesToRead = Math.min(65536, Math.max(0, afterStat.size - startOffset));
        if (bytesToRead > 0) {
          const handle = await fs.promises.open(latestLogFile, "r");
          try {
            const buf = Buffer.alloc(bytesToRead);
            const { bytesRead } = await handle.read(buf, 0, bytesToRead, startOffset);
            reloadErrors = parseDatapackLogErrors(buf.subarray(0, bytesRead).toString("utf8"));
          } finally {
            await handle.close();
          }
        }
      }
    } catch (_ignore) {
      // Ignore if latest.log isn't present yet
    }
    return { response, reloadErrors };
  }

  async function resumeSaving() {
    for (let attempt = 0; attempt < 5; attempt += 1) {
      try {
        if (!commandFailed(await rcon("save-on"))) return true;
      } catch (_err) {
        // Retry transient disconnects as well as command failures.
      }
      if (attempt < 4) await new Promise((resolve) => setTimeout(resolve, 1000));
    }
    return false;
  }

  // If this service stopped mid-snapshot, remove the leftovers and make sure Minecraft is saving again.
  async function recoverExports() {
    try {
      await fs.promises.access(exportsRoot);
    } catch (_err) {
      return;
    }
    if (config.eulaAccepted && rconPassword && !(await resumeSaving())) return;
    await fs.promises.rm(exportsRoot, { recursive: true, force: true }).catch(() => {});
  }

  async function dropExport(token) {
    const item = pendingExports.get(token);
    if (!item) return;
    pendingExports.delete(token);
    clearTimeout(item.timer);
    if (item.snapshot) {
      await fs.promises.rm(item.dir, { recursive: true, force: true }).catch(() => {});
      await fs.promises.rmdir(exportsRoot).catch(() => {});
    }
  }

  async function copyRunningWorld(source, dir, dimensions) {
    const createdRoot = await fs.promises.mkdir(exportsRoot, { recursive: true });
    let paused;
    try {
      paused = await rcon("save-off");
    } catch (err) {
      if (err.commandSent === false) {
        // No command reached Minecraft. Don't leave a new recovery marker.
        if (createdRoot) await fs.promises.rmdir(exportsRoot).catch(() => {});
        throw new WorldImportError(502, "Could not reach Minecraft over RCON. Try again when the server is online.");
      }
      paused = null;
    }
    try {
      const flushed = paused === null || commandFailed(paused)
        ? null : await rcon("save-all flush", 60000).catch(() => null);
      if (flushed === null || commandFailed(flushed)) {
        throw new WorldImportError(502, "Minecraft could not confirm a safe save. Try again when the server is ready.");
      }
      const options = { recursive: true, filter: src => path.basename(src) !== "session.lock" };
      await fs.promises.cp(source, dir, options);
      for (const { dir: sibling, folder } of dimensions) {
        await fs.promises.cp(path.join(sibling, folder), path.join(dir, folder), options);
      }
    } finally {
      // A timeout can mean the command ran and its reply was lost.
      if (!(await resumeSaving())) {
        throw new WorldImportError(502, "Could not resume automatic saving. Restart the Minecraft server immediately.");
      }
    }
  }

  let exportRecovery;
  async function prepareExport(rawName) {
    await exportRecovery;
    const name = validateWorldName(rawName);
    await requireStandaloneWorld(dataDir, name);
    const source = path.join(dataDir, name);
    const level = await fs.promises.lstat(path.join(source, "level.dat")).catch(() => null);
    if (!level || !level.isFile()) throw new WorldImportError(404, `World "${name}" was not found.`);
    const token = crypto.randomBytes(24).toString("hex");
    const state = await getVersionState();
    const snapshot = name === state.runningLevel && config.eulaAccepted;
    const dir = snapshot ? path.join(exportsRoot, token) : source;
    // Use the portable Java layout in downloads, including for split Paper saves.
    const dimensions = await splitDimensions(dataDir, name);
    for (const { folder } of dimensions) {
      if (await fs.promises.lstat(path.join(source, folder)).catch(err => {
        if (err.code !== "ENOENT") throw err;
        return null;
      })) {
        throw new WorldImportError(409, `Found two copies of ${folder}. Resolve the duplicate before downloading.`);
      }
    }
    if (snapshot) {
      if (state.noWorld || !rconPassword) throw new WorldImportError(409, "Wait until the server can save this world before downloading.");
      if (snapshotInProgress) throw new WorldImportError(409, "Another download is being prepared. Try again in a moment.");
      snapshotInProgress = true;
      try {
        await copyRunningWorld(source, dir, dimensions);
      } catch (err) {
        await fs.promises.rm(dir, { recursive: true, force: true }).catch(() => {});
        if (err && err.code === "ENOSPC") {
          throw new WorldImportError(507, "There isn't enough free disk space to prepare this download.");
        }
        throw err;
      } finally {
        snapshotInProgress = false;
      }
    }
    const timer = setTimeout(() => { dropExport(token).catch(() => {}); }, 5 * 60 * 1000);
    timer.unref();
    pendingExports.set(token, { name, dir, snapshot, timer, dimensions: snapshot ? [] : dimensions });
    return token;
  }

  async function readLogTail(filePath) {
    try {
      const handle = await fs.promises.open(filePath, "r");
      try {
        const stat = await handle.stat();
        const length = Math.min(stat.size, STARTUP_LOG_TAIL_BYTES);
        const buf = Buffer.alloc(length);
        await handle.read(buf, 0, length, stat.size - length);
        let text = buf.toString("utf8");
        if (stat.size > length) text = text.slice(text.indexOf("\n") + 1);
        return { text, updatedAt: stat.mtime.toISOString() };
      } finally {
        await handle.close();
      }
    } catch (_err) {
      return null;
    }
  }

  async function getStartupState(includeLines) {
    const noWorld = await readNoWorldState();
    if (noWorld) {
      return {
        phase: "paused",
        noWorld: true,
        version: noWorld.targetVersion,
        percent: null,
        detail: null,
        error: null,
        updatedAt: null,
        lines: [],
      };
    }
    const current = await readLogTail(startupLogFile);
    if (!current) {
      return { phase: "unknown", version: null, percent: null, detail: null, error: null, updatedAt: null, lines: [] };
    }
    const parsed = parseStartupLog(current.text);
    let error = parsed.error;
    let lines = parsed.lines;
    let previousAttempt = false;
    if (parsed.phase !== "online" && !error) {
      const prev = await readLogTail(prevStartupLogFile);
      if (prev) {
        const prevParsed = parseStartupLog(prev.text);
        if (prevParsed.error) {
          error = prevParsed.error;
          previousAttempt = true;
          if (lines.length <= 2 && prevParsed.lines.length > 0) {
            lines = prevParsed.lines;
          }
        }
      }
    }
    return { ...parsed, error, errorHint: explainStartupError(error), previousAttempt, updatedAt: current.updatedAt, lines: includeLines ? lines.slice(-8) : [] };
  }

  async function readTrimmed(file) {
    try {
      return (await fs.promises.readFile(file, "utf8")).trim();
    } catch (_err) {
      return "";
    }
  }

  async function readTextPreserveLines(file) {
    try {
      return (await fs.promises.readFile(file, "utf8")).replace(/\r\n?/g, "\n").replace(/\n+$/, "");
    } catch (_err) {
      return null;
    }
  }

  async function getVersionState() {
    const [want, runningRaw, envLevelRaw, selectedLevelRaw, runningLevelRaw, noWorldReason, knownLatestVersion] =
      await Promise.all([
        readTrimmed(selectedVersionFile),
        readTrimmed(runningVersionFile),
        readTrimmed(envLevelFile),
        readTrimmed(selectedLevelFile),
        readTrimmed(runningLevelFile),
        readNoWorldState(),
        getKnownLatestVersion(),
      ]);
    const selected = config.versionOptions.includes(want) ? want : config.versionOptions[0];
    const running = runningRaw || null;
    const envLevelChanged = Boolean(envLevelRaw && envLevelRaw !== config.level);
    let selectedLevelOverride = "";
    if (!envLevelChanged && selectedLevelRaw) {
      try {
        selectedLevelOverride = validateWorldName(selectedLevelRaw);
      } catch (_err) {
        selectedLevelOverride = "";
      }
    }
    const rememberedLevel = selectedLevelOverride || config.level;
    const noWorld = Boolean(noWorldReason && !envLevelChanged);
    const selectedLevel = noWorld ? "" : rememberedLevel;
    let runningLevel = "";
    if (runningLevelRaw) {
      try {
        runningLevel = validateWorldName(runningLevelRaw);
      } catch (_err) {
        runningLevel = "";
      }
    }
    if (!runningLevel && !noWorld) {
      runningLevel = config.level;
    }
    return {
      options: config.versionOptions,
      selected,
      selectedVersion: selected,
      selectedLevel,
      rememberedLevel,
      noWorld,
      noWorldReason: noWorld ? noWorldReason : null,
      running,
      runningLevel,
      knownLatestVersion: knownLatestVersion || null,
      canRestart: Boolean(rconPassword) && config.eulaAccepted,
    };
  }

  // Worlds that must not be overwritten or deleted: the one running now and the one picked for next start.
  async function getProtectedLevels() {
    const s = await getVersionState();
    return {
      active: s.runningLevel,
      protectedSet: new Set([s.runningLevel, s.selectedLevel].filter(Boolean)),
    };
  }

  function resolveOptionVersion(optionStr, versionState) {
    const clean = String(optionStr || "").trim();
    if (/^latest$/i.test(clean)) {
      if (
        cachedStatus &&
        cachedStatus.online &&
        cachedStatus.version &&
        versionState &&
        /^latest$/i.test(String(versionState.selectedVersion || "")) &&
        (!versionState.running || /^latest$/i.test(String(versionState.running)))
      ) {
        return cachedStatus.version;
      }
      if (versionState && versionState.knownLatestVersion) {
        return versionState.knownLatestVersion;
      }
    }
    if (/^snapshot$/i.test(clean) && /^snapshot$/i.test(versionState?.running || versionState?.selected) &&
        cachedStatus && cachedStatus.online && cachedStatus.version) {
      return cachedStatus.version;
    }
    return clean;
  }

  function getEffectiveServerVersion(versionState) {
    const target = versionState && versionState.selectedVersion ? versionState.selectedVersion : config.version;
    return resolveOptionVersion(target, versionState) || target || "";
  }

  function decorateWorldVersion(world, versionState, allWorlds = []) {
    // Use the same comparison for the current target and each version preview.
    const mcVersion = world.mcVersion;
    const relations = Object.fromEntries(versionState.options.map((id) => [
      id, compareMcVersions(mcVersion, resolveOptionVersion(id, versionState)),
    ]));
    const { selected, options, noWorldReason } = versionState;
    const matches = options.filter((id) => relations[id] === "match");
    const matchingVersionId = matches.includes(selected) ? selected : matches[0] || null;
    const resolved = matchingVersionId && resolveOptionVersion(matchingVersionId, versionState);
    const latest = options.find((id) => /^latest$/i.test(id));
    if (mcVersion && latest && relations[latest] === "unknown" && resolveOptionVersion(latest, versionState) === latest) {
      // An uncached latest must not silently upgrade a pinned or visibly older save.
      if ((noWorldReason?.mismatchKind === "older" && noWorldReason.previousWorld === world.name) ||
          matches.length || allWorlds.some((other) => compareMcVersions(other.mcVersion, mcVersion) === "newer")) {
        relations[latest] = "older";
      }
    }
    return {
      ...world,
      relations,
      versionRelation: relations[selected],
      matchingVersionId,
      matchingVersion: resolved === matchingVersionId ? resolved : `${resolved} (${matchingVersionId})`,
    };
  }
  const sessionAuth = createSessionAuth(options.dashboardPassword ?? process.env.DASHBOARD_PASSWORD ?? "");
  const skinCache = options.skinCache || createSkinCache({ fetch: options.fetch });
  // Only proxy skins for players this server has actually reported, so the avatar
  // route can't be used as an open relay to Mojang.
  const knownPlayers = new Map();

  function rememberPlayers(status) {
    if (!status || !Array.isArray(status.playerSample)) return;
    const now = Date.now();
    for (const p of status.playerSample) {
      if (!p || !p.id) continue;
      knownPlayers.delete(p.id);
      knownPlayers.set(p.id, now);
    }
    while (knownPlayers.size > MAX_KNOWN_PLAYERS) {
      knownPlayers.delete(knownPlayers.keys().next().value);
    }
  }

  function isKnownPlayer(id) {
    const seenAt = knownPlayers.get(id);
    return typeof seenAt === "number" && Date.now() - seenAt < KNOWN_PLAYER_TTL_MS;
  }

  // Presence: when each online player was first seen, plus the most recent player to leave.
  // Times are as observed by this dashboard (background pings every PRESENCE_INTERVAL_MS).
  const defaultOpsNames = new Set(opsList.map((n) => n.toLowerCase()));
  const defaultWhitelistNames = new Set(whitelistList.map((n) => n.toLowerCase()));
  let liveOpsNames = defaultOpsNames;
  let liveOpsUuids = new Set();
  const liveLogTracker = {
    ino: null,
    offset: 0,
    partial: "",
    discardFirstLine: false,
    difficulty: null,
    mode: null,
  };
  let liveLogSyncPromise = null;

  function applyLiveLogEvent(ev) {
    if (!ev) return;
    if (ev.type === "reset") {
      liveLogTracker.difficulty = null;
      liveLogTracker.mode = null;
    } else if (ev.type === "difficulty") {
      liveLogTracker.difficulty = ev.value;
    } else if (ev.type === "mode") {
      liveLogTracker.mode = ev.value;
    }
  }

  function resetLiveLogTracker() {
    liveLogTracker.ino = null;
    liveLogTracker.offset = 0;
    liveLogTracker.partial = "";
    liveLogTracker.discardFirstLine = false;
    liveLogTracker.difficulty = null;
    liveLogTracker.mode = null;
  }

  async function syncLiveLogTrackerOnce() {
    let stat;
    try {
      stat = await fs.promises.stat(latestLogFile);
    } catch (_err) {
      resetLiveLogTracker();
      return;
    }
    if (!stat.isFile()) {
      resetLiveLogTracker();
      return;
    }
    if (stat.ino !== liveLogTracker.ino || stat.size < liveLogTracker.offset) {
      resetLiveLogTracker();
      liveLogTracker.ino = stat.ino;
      if (stat.size > MAX_LIVE_LOG_SCAN_BYTES) {
        liveLogTracker.offset = stat.size - MAX_LIVE_LOG_SCAN_BYTES;
        liveLogTracker.discardFirstLine = true;
      }
    }
    if (stat.size <= liveLogTracker.offset) return;

    let handle;
    try {
      handle = await fs.promises.open(latestLogFile, "r");
      let pos = liveLogTracker.offset;
      const targetEnd = stat.size;
      while (pos < targetEnd) {
        const toRead = Math.min(LIVE_LOG_CHUNK_BYTES, targetEnd - pos);
        const buf = Buffer.allocUnsafe(toRead);
        const { bytesRead } = await handle.read(buf, 0, toRead, pos);
        if (bytesRead <= 0) break;
        pos += bytesRead;
        const text = liveLogTracker.partial + buf.subarray(0, bytesRead).toString("utf8");
        const parts = text.split(/\r?\n/);
        liveLogTracker.partial = parts.pop() || "";
        if (liveLogTracker.discardFirstLine) {
          parts.shift();
          liveLogTracker.discardFirstLine = false;
        }
        for (const line of parts) {
          applyLiveLogEvent(parseLiveLogLine(line));
        }
      }
      liveLogTracker.offset = pos;
    } catch (_err) {
      // Ignore transient read errors while Minecraft rotates or writes latest.log.
    } finally {
      if (handle) await handle.close().catch(() => {});
    }
  }

  function syncLiveLogTracker() {
    if (liveLogSyncPromise) return liveLogSyncPromise;
    liveLogSyncPromise = syncLiveLogTrackerOnce().finally(() => {
      liveLogSyncPromise = null;
    });
    return liveLogSyncPromise;
  }

  async function readLiveServerSettings() {
    const [propsRaw, opsRaw, whitelistRaw, selDiffRaw, envDiffRaw, selModeRaw, envModeRaw, selMotdRaw, envMotdRaw] = await Promise.all([
      fs.promises.readFile(serverPropertiesFile, "utf8").catch(() => null),
      fs.promises.readFile(opsJsonFile, "utf8").catch(() => null),
      fs.promises.readFile(whitelistJsonFile, "utf8").catch(() => null),
      readTrimmed(selectedDifficultyFile),
      readTrimmed(envDifficultyFile),
      readTrimmed(selectedModeFile),
      readTrimmed(envModeFile),
      readTextPreserveLines(selectedMotdFile),
      readTextPreserveLines(envMotdFile),
      syncLiveLogTracker(),
    ]);
    const props = propsRaw !== null ? parseServerProperties(propsRaw) : null;
    const opsParsed = opsRaw !== null ? parsePlayerListJson(opsRaw) : null;
    const whitelistParsed = whitelistRaw !== null ? parsePlayerListJson(whitelistRaw) : null;

    if (opsParsed) {
      liveOpsNames = opsParsed.names;
      liveOpsUuids = opsParsed.uuids;
    } else {
      liveOpsNames = defaultOpsNames;
      liveOpsUuids = new Set();
    }

    const partialEvent = liveLogTracker.partial ? parseLiveLogLine(liveLogTracker.partial) : null;
    let liveDifficulty = liveLogTracker.difficulty;
    let liveMode = liveLogTracker.mode;
    if (partialEvent) {
      if (partialEvent.type === "reset") {
        liveDifficulty = null;
        liveMode = null;
      } else if (partialEvent.type === "difficulty") {
        liveDifficulty = partialEvent.value;
      } else if (partialEvent.type === "mode") {
        liveMode = partialEvent.value;
      }
    }

    const envDiffChanged = Boolean(envDiffRaw && envDiffRaw.toLowerCase() !== String(config.difficulty).toLowerCase());
    const savedDifficulty = !envDiffChanged && selDiffRaw ? DIFFICULTY_MAP[selDiffRaw.toLowerCase()] || null : null;
    const envModeChanged = Boolean(envModeRaw && envModeRaw.toLowerCase() !== String(config.mode).toLowerCase());
    const savedMode = !envModeChanged && selModeRaw ? GAMEMODE_MAP[selModeRaw.toLowerCase()] || null : null;
    const envMotdChanged = Boolean(envMotdRaw !== null && envMotdRaw !== config.motd);
    const savedMotd = !envMotdChanged && selMotdRaw ? selMotdRaw : null;

    const opsCount = opsParsed ? opsParsed.count : config.opsCount;
    const whitelistCount = whitelistParsed ? whitelistParsed.count : config.whitelistCount;
    const whitelistEnabled =
      props && props.whitelistEnabled !== null ? props.whitelistEnabled : whitelistCount > 0;
    const baseMode = savedMode || (props && props.mode) || config.mode;
    const baseDifficulty = savedDifficulty || (props && props.difficulty) || config.difficulty;
    const mode = liveMode || baseMode;
    const difficulty = liveDifficulty || baseDifficulty;
    const maxPlayers = (props && props.maxPlayers) || config.maxPlayers;
    const configuredMotd = savedMotd || (!envMotdChanged && props && props.motd) || config.motd;
    const displayMotd = stripFormattingCodes(configuredMotd).slice(0, 300);

    return {
      mode,
      difficulty,
      maxPlayers,
      motd: displayMotd,
      savedMotd,
      configuredMotd,
      opsCount,
      whitelistCount,
      whitelistEnabled,
      opsList: opsParsed ? opsParsed.list : [...opsList],
      whitelistList: whitelistParsed ? whitelistParsed.list : [...whitelistList],
      modeOverridden: Boolean(liveMode && liveMode !== baseMode),
      difficultyOverridden: Boolean(liveDifficulty && liveDifficulty !== baseDifficulty),
      defaultMode: baseMode,
      defaultDifficulty: baseDifficulty,
    };
  }

  function buildEffectiveConfig(live, minecraft) {
    const liveMax =
      minecraft && minecraft.online && typeof minecraft.playersMax === "number" && minecraft.playersMax > 0
        ? String(minecraft.playersMax)
        : null;
    const online = Boolean(minecraft && minecraft.online);
    if (!online || (motdResetPending && stripFormattingCodes(config.motd).trim() === String(minecraft.motd || "").trim())) {
      motdResetPending = false;
    }
    const displayMotd = (online && minecraft.motd) || live.motd;
    const configuredMotd = live.savedMotd || (motdResetPending ? config.motd : (online && minecraft.motd) || live.configuredMotd);
    const motdPendingRestart = Boolean(
      online &&
      (live.savedMotd || motdResetPending) &&
      stripFormattingCodes(configuredMotd).trim() !== String(minecraft.motd || "").trim()
    );
    return {
      ...config,
      mode: live.mode,
      difficulty: live.difficulty,
      motd: displayMotd,
      configuredMotd,
      motdPendingRestart,
      maxPlayers: liveMax || live.maxPlayers,
      opsCount: live.opsCount,
      whitelistCount: live.whitelistCount,
      whitelistEnabled: live.whitelistEnabled,
      modeOverridden: live.modeOverridden,
      difficultyOverridden: live.difficultyOverridden,
      defaultMode: live.defaultMode,
      defaultDifficulty: live.defaultDifficulty,
    };
  }

  const playerSessions = new Map();
  let lastSeenPlayer = null;

  function presenceKey(p) {
    return p.id ? `id:${p.id}` : `name:${String(p.name).toLowerCase()}`;
  }

  async function loadLastSeen() {
    try {
      const parsed = JSON.parse(await fs.promises.readFile(lastSeenFile, "utf8"));
      if (parsed && PLAYER_NAME_RE.test(parsed.name) && !Number.isNaN(Date.parse(parsed.at))) {
        lastSeenPlayer = { name: parsed.name, id: normalizePlayerId(parsed.id), at: new Date(parsed.at).toISOString() };
      }
    } catch (_err) {
      lastSeenPlayer = null;
    }
  }

  function recordLastSeen(session, at) {
    // Server list samples can carry decorative text instead of real names; only remember real usernames.
    if (!PLAYER_NAME_RE.test(session.name)) return;
    lastSeenPlayer = { name: session.name, id: session.id || null, at: new Date(at).toISOString() };
    fs.promises
      .mkdir(dataDir, { recursive: true })
      .then(() => writeFileAtomic(lastSeenFile, JSON.stringify(lastSeenPlayer)))
      .catch(() => {});
  }

  function updatePresence(status) {
    const now = Date.now();
    const online = Boolean(status && status.online);
    const sample = online && Array.isArray(status.playerSample)
      ? status.playerSample.filter((p) => p && typeof p.name === "string" && p.name)
      : [];
    const total = online && typeof status.playersOnline === "number" ? status.playersOnline : 0;
    const present = new Set();
    for (const p of sample) {
      const key = presenceKey(p);
      present.add(key);
      if (!playerSessions.has(key)) playerSessions.set(key, { id: p.id || null, name: p.name, since: now });
    }
    // Servers sample at most ~12 players, so only treat a missing name as "left" when the list is complete.
    if (!online || total === 0 || sample.length >= total) {
      let departed = null;
      for (const [key, session] of playerSessions) {
        if (present.has(key)) continue;
        playerSessions.delete(key);
        if (!departed || session.since > departed.since) departed = session;
      }
      if (departed) recordLastSeen(departed, now);
    }
    while (playerSessions.size > MAX_KNOWN_PLAYERS) {
      playerSessions.delete(playerSessions.keys().next().value);
    }
  }

  function getPresence() {
    return {
      online: Array.from(playerSessions.values()).map((s) => ({
        id: s.id,
        name: s.name,
        since: new Date(s.since).toISOString(),
        op: liveOpsNames.has(String(s.name).toLowerCase()) || Boolean(s.id && liveOpsUuids.has(normalizePlayerId(s.id))),
      })),
      lastSeen: lastSeenPlayer && !playerSessions.has(presenceKey(lastSeenPlayer)) ? lastSeenPlayer : null,
    };
  }

  let cachedStatus = null;
  let cachedAt = 0;
  let pendingPing = null;

  function getMinecraftStatus() {
    if (!config.eulaAccepted) {
      return Promise.resolve({
        online: false,
        setupRequired: true,
        error: "EULA not accepted yet",
      });
    }

    const now = Date.now();
    if (cachedStatus && now - cachedAt < statusCacheTtlMs) {
      return Promise.resolve(cachedStatus);
    }
    if (pendingPing) return pendingPing;

    pendingPing = pingMinecraftServer({ host: mcHost, port: mcPort, timeoutMs: pingTimeoutMs })
      .then((status) => {
        rememberPlayers(status);
        updatePresence(status);
        cachedStatus = status;
        cachedAt = Date.now();
        pendingPing = null;
        return status;
      })
      .catch((err) => {
        pendingPing = null;
        updatePresence(null);
        return { online: false, error: err instanceof Error ? err.message : "Ping error" };
      });

    return pendingPing;
  }

  const httpServer = http.createServer(async (req, res) => {
    const method = req.method || "GET";
    const url = new URL(req.url || "/", "http://localhost");
    const pathname = url.pathname;

    function sendJson(status, body, extraHeaders) {
      if (extraHeaders) {
        for (const [k, v] of Object.entries(extraHeaders)) res.setHeader(k, v);
      }
      sendCompressed(req, res, status, "application/json; charset=utf-8", JSON.stringify(body));
    }

    // Returns true when the request may perform a change; otherwise responds and returns false.
    function requireUnlocked() {
      if (!sessionAuth.configured) {
        req.resume();
        sendJson(403, {
          error: "Changes are disabled. Set DASHBOARD_PASSWORD in Pockets Runtime variables to enable them.",
          locked: true,
        });
        return false;
      }
      if (!sessionAuth.isUnlocked(req)) {
        req.resume();
        sendJson(401, { error: "Enter the dashboard password to make changes.", locked: true });
        return false;
      }
      return true;
    }

    if (pathname === "/api/session") {
      if (method === "GET" || method === "HEAD") {
        sendJson(200, { passwordConfigured: sessionAuth.configured, unlocked: sessionAuth.isUnlocked(req) });
        return;
      }
      if (!isSameOriginWrite(req)) {
        req.resume();
        sendJson(403, { error: "Cross-origin requests are not allowed." });
        return;
      }
      const cookieSuffix = `; Path=/; HttpOnly; SameSite=Lax${isHttpsRequest(req) ? "; Secure" : ""}`;
      if (method === "DELETE") {
        sendJson(200, { ok: true, unlocked: false }, { "Set-Cookie": `${SESSION_COOKIE}=; Max-Age=0${cookieSuffix}` });
        return;
      }
      if (method !== "POST") {
        req.resume();
        sendJson(405, { error: "Method Not Allowed" });
        return;
      }
      if (!sessionAuth.configured) {
        req.resume();
        sendJson(403, { error: "No dashboard password is set. Add DASHBOARD_PASSWORD in Pockets Runtime variables." });
        return;
      }
      if (sessionAuth.isRateLimited()) {
        req.resume();
        sendJson(429, { error: "Too many wrong attempts. Try again in a few minutes." });
        return;
      }
      let password = "";
      try {
        const parsed = JSON.parse((await readSmallBody(req, MAX_SESSION_BODY_BYTES)) || "{}");
        password = typeof parsed.password === "string" ? parsed.password : "";
      } catch (_err) {
        sendJson(400, { error: "Invalid request." });
        return;
      }
      if (!password || !sessionAuth.check(password)) {
        sendJson(401, { error: "Wrong password. Find it in Pockets under Runtime variables, DASHBOARD_PASSWORD." });
        return;
      }
      sendJson(
        200,
        { ok: true, unlocked: true },
        { "Set-Cookie": `${SESSION_COOKIE}=${sessionAuth.issue()}; Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}${cookieSuffix}` }
      );
      return;
    }
    if (pathname === "/api/startup") {
      if (method !== "GET" && method !== "HEAD") {
        req.resume();
        sendJson(405, { error: "Method Not Allowed" });
        return;
      }
      // Raw console lines can include player names and chat, so only show them when unlocked.
      sendJson(200, { ok: true, ...(await getStartupState(sessionAuth.isUnlocked(req))) });
      return;
    }

    if (pathname === "/api/version") {
      if (method === "GET" || method === "HEAD") {
        sendJson(200, { ok: true, ...(await getVersionState()) });
        return;
      }
      if (method !== "POST") {
        req.resume();
        sendJson(405, { error: "Method Not Allowed" });
        return;
      }
      if (!isSameOriginWrite(req)) {
        req.resume();
        sendJson(403, { error: "Cross-origin requests are not allowed." });
        return;
      }
      if (!requireUnlocked()) return;
      let wanted = "";
      let pauseForUpgrade = "";
      try {
        const parsed = JSON.parse((await readSmallBody(req, MAX_SESSION_BODY_BYTES)) || "{}");
        pauseForUpgrade = typeof parsed.pauseForUpgrade === "string" ? parsed.pauseForUpgrade : "";
        wanted = typeof parsed.version === "string" ? parsed.version.trim() : "";
      } catch (_err) {
        sendJson(400, { error: "Invalid request." });
        return;
      }
      if (!config.versionOptions.includes(wanted)) {
        sendJson(400, { error: "That version is not in the VERSION list in Pockets Runtime variables." });
        return;
      }
      const beforeState = await getVersionState();
      const candidateLevel = beforeState.selectedLevel || beforeState.rememberedLevel || config.level;
      const candidateMeta = candidateLevel
        ? await readWorldMetadata(path.join(dataDir, candidateLevel, "level.dat"))
        : null;
      const effectiveWanted = resolveOptionVersion(wanted, beforeState);
      let mismatchKind = "";
      if (candidateMeta && candidateMeta.mcVersion) {
        const rel = compareMcVersions(candidateMeta.mcVersion, effectiveWanted);
        if (rel === "newer") {
          mismatchKind = "newer";
        } else if (rel === "older") {
          mismatchKind = "older";
        } else if (
          rel === "unknown" &&
          /^latest$/i.test(wanted) &&
          !/^latest$/i.test(beforeState.selected) &&
          compareMcVersions(candidateMeta.mcVersion, beforeState.selected) === "match"
        ) {
          // Switching from a pinned version (whose world matches that pinned version) to latest:
          // pause so we never silently one-way upgrade the pinned world.
          mismatchKind = "older";
        }
      }
      const incompatibleWorld = Boolean(mismatchKind);

      if (pauseForUpgrade && (!beforeState.canRestart || beforeState.noWorld || beforeState.runningLevel !== pauseForUpgrade ||
          candidateLevel !== pauseForUpgrade || mismatchKind !== "older")) {
        sendJson(409, { error: "The active world or version changed. Refresh worlds and try again." });
        return;
      }

      // If the currently active world doesn't match the target version (or no world is selected),
      // automatically pick an existing world whose version matches the target (no upgrade needed!).
      let autoMatchedWorld = null;
      if (!pauseForUpgrade && (incompatibleWorld || beforeState.noWorld)) {
        const listed = await listWorlds(dataDir, beforeState.runningLevel, beforeState.selectedLevel);
        const exactMatches = listed.worlds.filter((w) => {
          if (!w || !w.mcVersion) return false;
          if (compareMcVersions(w.mcVersion, effectiveWanted) === "match") return true;
          if (
            /^latest$/i.test(wanted) &&
            effectiveWanted === wanted &&
            candidateMeta &&
            candidateMeta.mcVersion &&
            compareMcVersions(w.mcVersion, candidateMeta.mcVersion) === "newer"
          ) {
            return true;
          }
          return false;
        });
        if (exactMatches.length === 1) {
          autoMatchedWorld = exactMatches[0];
        } else if (exactMatches.length > 1) {
          const vwMap = await readVersionWorldsMap();
          const preferred = vwMap[wanted];
          if (preferred) {
            autoMatchedWorld = exactMatches.find((w) => w.name === preferred) || null;
          }
        }
      }

      if (autoMatchedWorld) {
        try {
          await commitWorldSelection(beforeState, autoMatchedWorld.name, wanted);
          await rememberVersionWorld(wanted, autoMatchedWorld.name);
        } catch (err) {
          sendJson(500, { error: `Could not switch version and world: ${err instanceof Error ? err.message : "unknown error"}` });
          return;
        }
        const targetDisplay = effectiveWanted !== wanted ? `${effectiveWanted} (${wanted})` : wanted;
        if (beforeState.noWorld) {
          cachedStatus = null;
          sendJson(200, {
            ok: true,
            autoSelectedWorld: autoMatchedWorld.name,
            restarting: config.eulaAccepted,
            message: config.eulaAccepted
              ? `Starting Minecraft ${targetDisplay} on matching world "${autoMatchedWorld.name}". This can take a minute or two.`
              : `Saved. Minecraft ${targetDisplay} on world "${autoMatchedWorld.name}" will be used next time the server starts.`,
            ...(await getVersionState()),
          });
          return;
        }
        const { restarting, message } = await tryTriggerRestart(
          `Minecraft ${targetDisplay} on matching world "${autoMatchedWorld.name}"`,
          "Switching to"
        );
        sendJson(200, {
          ok: true,
          autoSelectedWorld: autoMatchedWorld.name,
          restarting,
          message,
          ...(await getVersionState()),
        });
        return;
      }

      try {
        await fs.promises.mkdir(dataDir, { recursive: true });
        if (incompatibleWorld) {
          await writeFileAtomic(
            noWorldFile,
            `${candidateLevel}\n${candidateMeta.mcVersion}\n${wanted}\n${mismatchKind}\n`
          );
        }
        await writeFileAtomic(selectedVersionFile, wanted + "\n");
        await fs.promises.rm(prevStartupLogFile, { force: true }).catch(() => {});
        if (!incompatibleWorld) await fs.promises.rm(noWorldFile, { force: true });
      } catch (err) {
        sendJson(500, { error: `Could not save the selected version: ${err instanceof Error ? err.message : "unknown error"}` });
        return;
      }

      if (incompatibleWorld) {
        let restarting = false;
        const targetDisplay = effectiveWanted !== wanted ? `${effectiveWanted} (${wanted})` : wanted;
        let message = `Restart in Pockets to pause on Minecraft ${targetDisplay} before choosing a world.`;
        if (!beforeState.noWorld && config.eulaAccepted && rconPassword) {
          try {
            await sendRcon({ host: rconHost, port: rconPort, password: rconPassword, command: "stop" });
            restarting = true;
            cachedStatus = null;
            message = `Stopping "${candidateLevel}" and pausing on Minecraft ${targetDisplay} — select a world in Worlds & Versions.`;
          } catch (_err) {
            cachedStatus = null;
          }
        }
        sendJson(200, { ok: true, restarting, message, ...(await getVersionState()) });
        return;
      }

      if (beforeState.noWorld) {
        cachedStatus = null;
        sendJson(200, {
          ok: true,
          restarting: config.eulaAccepted,
          message: config.eulaAccepted
            ? `Starting Minecraft ${wanted} on world "${candidateLevel}". This can take a minute or two.`
            : `Saved. Minecraft ${wanted} on world "${candidateLevel}" will be used the next time the server starts.`,
          ...(await getVersionState()),
        });
        return;
      }

      const { restarting, message } = await tryTriggerRestart(`Minecraft ${wanted}`, "Switching to");
      sendJson(200, { ok: true, restarting, message, ...(await getVersionState()) });
      return;
    }

    if (pathname === "/api/lan") {
      if (method === "GET" || method === "HEAD") {
        sendJson(200, { ok: true, lanAddress: await readLanAddress() });
        return;
      }
      if (method !== "POST") {
        req.resume();
        sendJson(405, { error: "Method Not Allowed" });
        return;
      }
      if (!isSameOriginWrite(req)) {
        req.resume();
        sendJson(403, { error: "Cross-origin requests are not allowed." });
        return;
      }
      if (!requireUnlocked()) return;
      let rawAddr = "";
      try {
        const parsed = JSON.parse((await readSmallBody(req, MAX_SESSION_BODY_BYTES)) || "{}");
        if (typeof parsed.address !== "string") {
          sendJson(400, { error: "Expected an address string." });
          return;
        }
        rawAddr = parsed.address;
      } catch (_err) {
        sendJson(400, { error: "Invalid request." });
        return;
      }
      let normalized = "";
      try {
        const reqPort = extractHostnameAndPort(getRequestHost(req)).port;
        normalized = normalizeLanAddress(rawAddr, reqPort);
      } catch (err) {
        sendJson(400, { error: err instanceof Error ? err.message : "Invalid LAN address." });
        return;
      }
      try {
        if (normalized) {
          await fs.promises.mkdir(dataDir, { recursive: true });
          await writeFileAtomic(lanAddressFile, `${normalized}\n`);
        } else {
          await fs.promises.rm(lanAddressFile, { force: true });
        }
      } catch (err) {
        sendJson(500, { error: `Could not save LAN address: ${err instanceof Error ? err.message : "unknown error"}` });
        return;
      }
      sendJson(200, { ok: true, lanAddress: normalized });
      return;
    }

    if (pathname === "/api/playit") {
      if (method === "GET" || method === "HEAD") {
        sendJson(200, {
          ok: true,
          configured: config.playitConfigured,
          paused: await isPlayitPaused(),
        });
        return;
      }
      if (method !== "POST") {
        req.resume();
        sendJson(405, { error: "Method Not Allowed" });
        return;
      }
      if (!isSameOriginWrite(req)) {
        req.resume();
        sendJson(403, { error: "Cross-origin requests are not allowed." });
        return;
      }
      if (!requireUnlocked()) return;
      if (!config.playitConfigured || !config.eulaAccepted) {
        req.resume();
        sendJson(400, { error: "The playit.gg tunnel is not active." });
        return;
      }
      let paused;
      try {
        const parsed = JSON.parse((await readSmallBody(req, MAX_SESSION_BODY_BYTES)) || "{}");
        if (typeof parsed.paused !== "boolean") {
          sendJson(400, { error: "Expected a boolean paused value." });
          return;
        }
        paused = parsed.paused;
      } catch (_err) {
        sendJson(400, { error: "Invalid request." });
        return;
      }
      try {
        if (paused) {
          await fs.promises.mkdir(dataDir, { recursive: true });
          await writeFileAtomic(playitPauseFile, "paused\n");
          await fs.promises.chmod(playitPauseFile, 0o644).catch(() => {});
        } else {
          await fs.promises.rm(playitPauseFile, { force: true });
        }
      } catch (err) {
        sendJson(500, { error: `Could not update tunnel state: ${err instanceof Error ? err.message : "unknown error"}` });
        return;
      }
      sendJson(200, { ok: true, paused });
      return;
    }

    if (pathname === "/api/settings") {
      if (method !== "POST") {
        req.resume();
        sendJson(405, { error: "Method Not Allowed" });
        return;
      }
      if (!isSameOriginWrite(req)) {
        req.resume();
        sendJson(403, { error: "Cross-origin requests are not allowed." });
        return;
      }
      if (!requireUnlocked()) return;
      let parsed;
      try {
        parsed = JSON.parse((await readSmallBody(req, MAX_SESSION_BODY_BYTES)) || "{}");
      } catch (_err) {
        sendJson(400, { error: "Invalid request." });
        return;
      }
      const nextDifficulty =
        parsed.difficulty !== undefined ? DIFFICULTY_MAP[String(parsed.difficulty).trim().toLowerCase()] || null : undefined;
      const nextMode =
        parsed.mode !== undefined ? GAMEMODE_MAP[String(parsed.mode).trim().toLowerCase()] || null : undefined;
      if (parsed.difficulty !== undefined && !nextDifficulty) {
        sendJson(400, { error: "Difficulty must be peaceful, easy, normal, or hard." });
        return;
      }
      if (parsed.mode !== undefined && !nextMode) {
        sendJson(400, { error: "Game mode must be survival, creative, adventure, or spectator." });
        return;
      }
      if (nextDifficulty === undefined && nextMode === undefined) {
        sendJson(400, { error: "Specify difficulty or mode to update." });
        return;
      }
      try {
        await fs.promises.mkdir(dataDir, { recursive: true });
        if (nextDifficulty) {
          await writeFileAtomic(selectedDifficultyFile, `${nextDifficulty}\n`);
          await writeFileAtomic(envDifficultyFile, `${config.difficulty}\n`);
        }
        if (nextMode) {
          await writeFileAtomic(selectedModeFile, `${nextMode}\n`);
          await writeFileAtomic(envModeFile, `${config.mode}\n`);
        }
      } catch (err) {
        sendJson(500, { error: `Could not save setting: ${err instanceof Error ? err.message : "unknown error"}` });
        return;
      }

      let appliedLive = false;
      if (config.eulaAccepted && rconPassword) {
        try {
          if (nextDifficulty) {
            await sendRcon({ host: rconHost, port: rconPort, password: rconPassword, command: `difficulty ${nextDifficulty}` });
            liveLogTracker.difficulty = nextDifficulty;
          }
          if (nextMode) {
            await sendRcon({ host: rconHost, port: rconPort, password: rconPassword, command: `defaultgamemode ${nextMode}` });
            liveLogTracker.mode = nextMode;
          }
          appliedLive = true;
        } catch (_err) {
          appliedLive = false;
        }
      }

      const liveSettings = await readLiveServerSettings();
      const effectiveConfig = buildEffectiveConfig(liveSettings, cachedStatus);
      const parts = [];
      if (nextDifficulty) parts.push(`Difficulty set to ${nextDifficulty}`);
      if (nextMode) parts.push(`Game mode set to ${nextMode}`);
      const message = appliedLive
        ? `${parts.join(" and ")}.`
        : `${parts.join(" and ")} — will apply when the server starts.`;
      sendJson(200, { ok: true, appliedLive, message, config: effectiveConfig });
      return;
    }

    if (pathname === "/api/motd") {
      if (method !== "POST") {
        req.resume();
        sendJson(405, { error: "Method Not Allowed" });
        return;
      }
      if (!isSameOriginWrite(req)) {
        req.resume();
        sendJson(403, { error: "Cross-origin requests are not allowed." });
        return;
      }
      if (!requireUnlocked()) return;
      let parsed;
      try {
        parsed = JSON.parse((await readSmallBody(req, MAX_SESSION_BODY_BYTES)) || "{}");
      } catch (_err) {
        sendJson(400, { error: "Invalid request." });
        return;
      }
      let nextMotd;
      try {
        nextMotd = normalizeMotdInput(parsed.motd);
      } catch (err) {
        sendJson(400, { error: err instanceof Error ? err.message : "Invalid message of the day." });
        return;
      }
      const wantRestart = parsed.restart !== false;
      try {
        await fs.promises.mkdir(dataDir, { recursive: true });
        await writeFileAtomic(envMotdFile, `${config.motd}\n`);
        if (nextMotd) {
          await writeFileAtomic(selectedMotdFile, `${nextMotd}\n`);
          motdResetPending = false;
        } else {
          await fs.promises.rm(selectedMotdFile, { force: true });
          motdResetPending = true;
        }
        if (wantRestart) {
          await fs.promises.rm(prevStartupLogFile, { force: true }).catch(() => {});
        }
      } catch (err) {
        sendJson(500, { error: `Could not save message of the day: ${err instanceof Error ? err.message : "unknown error"}` });
        return;
      }

      const noWorldState = await readNoWorldState();
      let restarting = false;
      let message = "Saved. The new message of the day will apply on the next restart.";
      if (wantRestart && config.eulaAccepted && rconPassword && !noWorldState) {
        try {
          await sendRcon({ host: rconHost, port: rconPort, password: rconPassword, command: "stop" });
          restarting = true;
          cachedStatus = null;
          message = "Restarting to update the message of the day.";
        } catch (_err) {
          message = "Saved. The new message of the day will appear when the server starts.";
        }
      } else if (wantRestart && (!config.eulaAccepted || noWorldState)) {
        message = "Saved. The new message of the day will appear when the server starts.";
      }

      const liveSettings = await readLiveServerSettings();
      const effectiveConfig = buildEffectiveConfig(liveSettings, cachedStatus);
      const effectiveDisplayMotd = stripFormattingCodes(nextMotd || config.motd).slice(0, 300);
      sendJson(200, {
        ok: true,
        motd: effectiveDisplayMotd,
        configuredMotd: nextMotd || config.motd,
        restarting,
        message,
        config: effectiveConfig,
      });
      return;
    }

    if (pathname === "/api/access") {
      if (method !== "POST") {
        req.resume();
        sendJson(405, { error: "Method Not Allowed" });
        return;
      }
      if (!isSameOriginWrite(req)) {
        req.resume();
        sendJson(403, { error: "Cross-origin requests are not allowed." });
        return;
      }
      if (!requireUnlocked()) return;
      if (!config.eulaAccepted || !rconPassword) {
        req.resume();
        sendJson(409, { error: "Accept the EULA and start the server first to manage whitelist and operators." });
        return;
      }
      let parsed;
      try {
        parsed = JSON.parse((await readSmallBody(req, MAX_SESSION_BODY_BYTES)) || "{}");
      } catch (_err) {
        sendJson(400, { error: "Invalid request." });
        return;
      }
      const action = String(parsed.action || "").trim();
      const player = typeof parsed.player === "string" ? parsed.player.trim() : "";
      let command = "";
      let successMsg = "";
      if (action === "whitelist-toggle") {
        if (typeof parsed.enabled !== "boolean") {
          sendJson(400, { error: "Expected a boolean enabled value." });
          return;
        }
        command = parsed.enabled ? "whitelist on" : "whitelist off";
        successMsg = parsed.enabled
          ? "Whitelist enabled."
          : defaultWhitelistNames.size > 0
            ? "Whitelist turned off (clear WHITELIST in Pockets Runtime variables so it stays off after a restart)."
            : "Whitelist turned off.";
      } else if (action === "whitelist-add" || action === "whitelist-remove" || action === "op-add" || action === "op-remove") {
        if (!PLAYER_NAME_RE.test(player)) {
          sendJson(400, { error: "Minecraft usernames must be 1–16 letters, numbers, or underscores." });
          return;
        }
        if (action === "whitelist-add") {
          command = `whitelist add ${player}`;
          successMsg = `Added ${player} to the whitelist.`;
        } else if (action === "whitelist-remove") {
          command = `whitelist remove ${player}`;
          successMsg = defaultWhitelistNames.has(player.toLowerCase())
            ? `Removed ${player} now (also remove them from WHITELIST in Pockets so they stay removed after a restart).`
            : `Removed ${player} from the whitelist.`;
        } else if (action === "op-add") {
          command = `op ${player}`;
          successMsg = `Made ${player} an operator.`;
        } else {
          command = `deop ${player}`;
          successMsg = defaultOpsNames.has(player.toLowerCase())
            ? `Removed ${player} from operators now (also remove them from OPS in Pockets so it persists after a restart).`
            : `Removed ${player} from operators.`;
        }
      } else {
        sendJson(400, { error: "Unknown access action." });
        return;
      }

      let rconReply = "";
      try {
        rconReply = String(
          (await sendRcon({ host: rconHost, port: rconPort, password: rconPassword, command })) || ""
        ).trim();
      } catch (_err) {
        sendJson(409, { error: "The Minecraft server must be online to update whitelist or operators." });
        return;
      }

      if (/(?:does not exist|no player was found|unknown player|could not add|could not remove)/i.test(rconReply)) {
        sendJson(400, { error: `Player "${player}" was not found. Check the username spelling.` });
        return;
      }

      const liveSettings = await readLiveServerSettings();
      const effectiveConfig = buildEffectiveConfig(liveSettings, cachedStatus);
      sendJson(200, {
        ok: true,
        message: successMsg,
        config: effectiveConfig,
        access: { ops: liveSettings.opsList, whitelist: liveSettings.whitelistList },
        presence: getPresence(),
      });
      return;
    }

    if (pathname === "/api/message") {
      if (method !== "POST") {
        req.resume();
        sendJson(405, { error: "Method Not Allowed" });
        return;
      }
      if (!isSameOriginWrite(req)) {
        req.resume();
        sendJson(403, { error: "Cross-origin requests are not allowed." });
        return;
      }
      if (!requireUnlocked()) return;
      if (!config.eulaAccepted || !rconPassword) {
        req.resume();
        sendJson(409, { error: "Accept the EULA and start the server first to message players." });
        return;
      }
      let parsed;
      try {
        parsed = JSON.parse((await readSmallBody(req, MAX_SESSION_BODY_BYTES)) || "{}");
      } catch (_err) {
        sendJson(400, { error: "Invalid request." });
        return;
      }
      let normalized;
      try {
        normalized = normalizePlayerMessageInput(parsed);
      } catch (err) {
        sendJson(400, { error: err instanceof Error ? err.message : "Invalid message." });
        return;
      }

      const commands = buildPlayerMessageCommands(normalized);
      let chatReply = "";
      try {
        chatReply = String((await rcon(commands[0])) || "").trim();
      } catch (_err) {
        sendJson(409, { error: "The Minecraft server must be online to message players." });
        return;
      }

      if (noPlayerFound(chatReply)) {
        sendJson(409, {
          error: normalized.target
            ? `${normalized.target} is no longer online.`
            : "No players are online right now.",
        });
        return;
      }

      if (commandFailed(chatReply)) {
        sendJson(502, { error: "Minecraft rejected the chat message. Check the server console." });
        return;
      }

      let bannerSent = false;
      if (normalized.style === "banner") {
        try {
          for (const cmd of commands.slice(1)) {
            if (commandFailed(await rcon(cmd))) throw new Error("Minecraft rejected the banner.");
          }
          bannerSent = true;
        } catch (_err) {
          bannerSent = false;
        }
      }

      const notice = normalized.target
        ? bannerSent
          ? `Shown on screen and sent to ${normalized.target}.`
          : `Sent to ${normalized.target}.`
        : bannerSent
          ? "Shown on screen and sent to everyone."
          : "Sent to everyone in chat.";

      sendJson(200, {
        ok: true,
        target: normalized.target || null,
        style: normalized.style,
        bannerSent,
        message: normalized.style === "banner" && !bannerSent
          ? `Sent in chat to ${normalized.target || "everyone"}, but the banner failed.`
          : notice,
      });
      return;
    }

    if (pathname === "/api/worlds") {
      if (method === "GET" || method === "HEAD") {
        const versionState = await getVersionState();
        const worldsInfo = await listWorlds(dataDir, versionState.runningLevel, versionState.selectedLevel, { includeSize: true });
        const serverVersion = getEffectiveServerVersion(versionState);
        const decorated = worldsInfo.worlds.map((w) => decorateWorldVersion(w, versionState, worldsInfo.worlds));
        // Visitors only see the world being played; the full library needs the password.
        const visible = sessionAuth.isUnlocked(req) ? decorated : decorated.filter((w) => w.active);
        sendJson(200, {
          ok: true,
          hasWorlds: decorated.length > 0,
          canRestart: versionState.canRestart,
          selectedVersion: versionState.selectedVersion,
          selectedVersionId: versionState.selected,
          versionOptions: versionState.options,
          resolvedVersions: Object.fromEntries(versionState.options.map((id) => [id, resolveOptionVersion(id, versionState)])),
          runningVersion: versionState.running,
          noWorld: versionState.noWorld,
          noWorldReason: versionState.noWorldReason,
          serverVersion,
          ...worldsInfo,
          worlds: visible,
        });
        return;
      }
      if (method !== "POST") {
        req.resume();
        sendJson(405, { error: "Method Not Allowed" });
        return;
      }
      if (!isSameOriginWrite(req)) {
        req.resume();
        sendJson(403, { error: "Cross-origin requests are not allowed." });
        return;
      }
      if (!requireUnlocked()) return;

      let parsed;
      try {
        parsed = JSON.parse((await readSmallBody(req, MAX_SESSION_BODY_BYTES)) || "{}");
      } catch (_err) {
        sendJson(400, { error: "Invalid request." });
        return;
      }

      let safeName;
      let levelType;
      let seed;
      let wantedVersion = "";
      try {
        safeName = validateWorldName(parsed && parsed.name);
        levelType = validateLevelType(parsed && parsed.levelType);
        seed = validateWorldSeed(parsed && parsed.seed);
        if (parsed && typeof parsed.version === "string" && parsed.version.trim()) {
          wantedVersion = parsed.version.trim();
          if (!config.versionOptions.includes(wantedVersion)) {
            throw new WorldImportError(400, "That version is not in the VERSION list in Pockets Runtime variables.");
          }
        }
        if (activeImports.has(safeName)) {
          throw new WorldImportError(409, `An import for "${safeName}" is already in progress.`);
        }
        const { protectedSet } = await getProtectedLevels();
        if (protectedSet.has(safeName)) {
          throw new WorldImportError(409, `World "${safeName}" is already active or queued for the next start.`);
        }
        try {
          await fs.promises.lstat(path.join(dataDir, safeName));
          throw new WorldImportError(
            409,
            `A world or folder named "${safeName}" already exists. Choose a different name or switch to it instead.`
          );
        } catch (statErr) {
          if (statErr instanceof WorldImportError) throw statErr;
          if (!statErr || statErr.code !== "ENOENT") throw statErr;
        }
      } catch (err) {
        const status = err instanceof WorldImportError ? err.statusCode : 400;
        sendJson(status, { error: err instanceof Error ? err.message : "Invalid new world request." });
        return;
      }

      const beforeState = await getVersionState();
      try {
        await commitWorldSelection(beforeState, safeName, wantedVersion, `${safeName}\n${levelType}\n${seed}\n`);
      } catch (err) {
        sendJson(500, { error: `Could not queue new world: ${err instanceof Error ? err.message : "unknown error"}` });
        return;
      }

      const afterState = await getVersionState();
      await rememberVersionWorld(afterState.selected, safeName);
      const targetLabel = `new world "${safeName}" on Minecraft ${afterState.selectedVersion}`;
      if (beforeState.noWorld) {
        cachedStatus = null;
        sendJson(201, {
          ok: true,
          world: { name: safeName, levelType, seed, version: afterState.selectedVersion },
          restarting: config.eulaAccepted,
          message: config.eulaAccepted
            ? `Creating ${targetLabel}. The server is starting up; this can take a minute or two.`
            : `Saved. ${targetLabel} will be created the next time the server starts.`,
          version: afterState,
        });
        return;
      }

      const { restarting, message } = await tryTriggerRestart(targetLabel, "Creating");
      sendJson(201, {
        ok: true,
        world: { name: safeName, levelType, seed, version: afterState.selectedVersion },
        restarting,
        message,
        version: afterState,
      });
      return;
    }

    if (pathname === "/api/worlds/select") {
      if (method !== "POST") {
        req.resume();
        sendJson(405, { error: "Method Not Allowed" });
        return;
      }
      if (!isSameOriginWrite(req)) {
        req.resume();
        sendJson(403, { error: "Cross-origin requests are not allowed." });
        return;
      }
      if (!requireUnlocked()) return;

      let parsed;
      try {
        parsed = JSON.parse((await readSmallBody(req, MAX_SESSION_BODY_BYTES)) || "{}");
      } catch (_err) {
        sendJson(400, { error: "Invalid request." });
        return;
      }

      let safeName;
      let wantedVersion = "";
      let backupName = "";
      try {
        safeName = validateWorldName(parsed && parsed.name);
        if (parsed && typeof parsed.version === "string" && parsed.version.trim()) {
          wantedVersion = parsed.version.trim();
          if (!config.versionOptions.includes(wantedVersion)) {
            throw new WorldImportError(400, "That version is not in the VERSION list in Pockets Runtime variables.");
          }
        }
        if (parsed && typeof parsed.backupName === "string" && parsed.backupName.trim()) {
          backupName = validateWorldName(parsed.backupName);
          if (activeImports.has(backupName)) {
            throw new WorldImportError(409, `An import for "${backupName}" is already in progress.`);
          }
        }
        await requireStandaloneWorld(dataDir, safeName);
        const levelStat = await fs.promises.lstat(path.join(dataDir, safeName, "level.dat"));
        if (!levelStat.isFile()) {
          throw new WorldImportError(404, `World "${safeName}" was not found.`);
        }
      } catch (err) {
        if (err instanceof WorldImportError) {
          sendJson(err.statusCode, { error: err.message });
          return;
        }
        if (err && err.code === "ENOENT") {
          sendJson(404, { error: `World "${safeName || ""}" was not found.` });
          return;
        }
        sendJson(500, { error: err instanceof Error ? err.message : "Could not verify world." });
        return;
      }

      const beforeState = await getVersionState();
      if (parsed.preview) {
        const meta = await readWorldMetadata(path.join(dataDir, safeName, "level.dat"));
        const target = resolveOptionVersion(wantedVersion, beforeState);
        if ((beforeState.noWorld && beforeState.runningLevel) || !wantedVersion ||
            target !== parsed.preview.target || (meta?.mcVersion || null) !== parsed.preview.saved ||
            beforeState.runningLevel !== parsed.preview.activeLevel || beforeState.noWorld !== parsed.preview.paused) {
          sendJson(409, { error: "The world or version changed. Refresh worlds and review the switch again." });
          return;
        }
        if (compareMcVersions(meta?.mcVersion, target) === "newer") {
          sendJson(409, { error: "Choose a version that can open this world without downgrading." });
          return;
        }
      }
      const versionChanges = Boolean(wantedVersion && wantedVersion !== beforeState.selected);
      const versionRunningMatches = !wantedVersion || !beforeState.running || beforeState.running === wantedVersion;
      if (
        !beforeState.noWorld &&
        beforeState.runningLevel === safeName &&
        beforeState.selectedLevel === safeName &&
        !versionChanges &&
        versionRunningMatches &&
        !backupName
      ) {
        sendJson(200, {
          ok: true,
          level: safeName,
          restarting: false,
          message: `World "${safeName}" is already active.`,
          version: beforeState,
        });
        return;
      }

      let createdBackup = null;
      if (backupName) {
        try {
          const { protectedSet } = await getProtectedLevels();
          if (protectedSet.has(backupName)) {
            throw new WorldImportError(409, `Cannot overwrite active or queued world "${backupName}" with a backup.`);
          }
          const activeForCopy = beforeState.noWorld ? "" : beforeState.runningLevel;
          const copied = await copyWorld(dataDir, safeName, backupName, activeForCopy);
          createdBackup = copied.backup;
        } catch (err) {
          const status = err instanceof WorldImportError ? err.statusCode : 500;
          sendJson(status, { error: err instanceof Error ? err.message : "Could not create world backup." });
          return;
        }
      }

      try {
        await commitWorldSelection(beforeState, safeName, wantedVersion);
      } catch (err) {
        sendJson(500, { error: `Could not switch world: ${err instanceof Error ? err.message : "unknown error"}` });
        return;
      }

      const afterState = await getVersionState();
      await rememberVersionWorld(afterState.selected, safeName);
      const backupPrefix = createdBackup ? `Backup saved as "${createdBackup}". ` : "";
      if (beforeState.noWorld) {
        cachedStatus = null;
        sendJson(200, {
          ok: true,
          level: safeName,
          backup: createdBackup,
          restarting: config.eulaAccepted,
          message: config.eulaAccepted
            ? `${backupPrefix}Starting world "${safeName}" on Minecraft ${afterState.selectedVersion}. This can take a minute or two.`
            : `${backupPrefix}Saved. World "${safeName}" on Minecraft ${afterState.selectedVersion} will be used next time the server starts.`,
          version: afterState,
        });
        return;
      }
      if (beforeState.runningLevel === safeName && (!wantedVersion || beforeState.running === wantedVersion)) {
        sendJson(200, {
          ok: true,
          level: safeName,
          backup: createdBackup,
          restarting: false,
          message: `${backupPrefix}Keeping currently active world "${safeName}".`,
          version: afterState,
        });
        return;
      }

      const label = wantedVersion
        ? `world "${safeName}" on Minecraft ${afterState.selectedVersion}`
        : `world "${safeName}"`;
      const { restarting, message } = await tryTriggerRestart(label, "Switching to");
      sendJson(200, {
        ok: true,
        level: safeName,
        backup: createdBackup,
        restarting,
        message: `${backupPrefix}${message}`,
        version: afterState,
      });
      return;
    }

    if (pathname === "/api/worlds/import" || pathname === "/api/worlds/import/cancel") {
      if (method !== "POST") {
        sendCompressed(req, res, 405, "application/json; charset=utf-8", JSON.stringify({ error: "Method Not Allowed" }));
        return;
      }
      if (!isSameOriginWrite(req)) {
        sendCompressed(
          req,
          res,
          403,
          "application/json; charset=utf-8",
          JSON.stringify({ error: "Cross-origin world uploads are not allowed." })
        );
        return;
      }
      if (!requireUnlocked()) return;

      // Scope cancellation to one upload, even if a later retry uses the same world name.
      const importId = req.headers["x-import-id"];
      if (importId !== undefined && !/^[a-f0-9]{32}$/.test(importId)) {
        req.resume();
        sendJson(400, { error: "Invalid import ID." });
        return;
      }
      if (pathname === "/api/worlds/import/cancel") {
        req.resume();
        const job = activeImports.get(url.searchParams.get("name"));
        if (!importId || job?.id !== importId) {
          sendJson(409, { error: "No matching import is in progress." });
          return;
        }
        job.controller.abort();
        // The original request reports whether cancellation beat the final rename.
        sendJson(202, { ok: true });
        return;
      }

      let safeName;
      const { active: activeLevel } = await getProtectedLevels();
      try {
        safeName = validateWorldName(url.searchParams.get("name"));
        if (safeName === activeLevel) {
          throw new WorldImportError(
            409,
            `Cannot overwrite the currently active world "${activeLevel}". Choose a new name (for example "${activeLevel}-imported").`
          );
        }
        try {
          await fs.promises.lstat(path.join(dataDir, safeName));
          throw new WorldImportError(
            409,
            `A world or folder named "${safeName}" already exists. Choose a different name or delete the inactive world first.`
          );
        } catch (statErr) {
          if (statErr instanceof WorldImportError) throw statErr;
          if (!statErr || statErr.code !== "ENOENT") throw statErr;
        }
      } catch (err) {
        const status = err instanceof WorldImportError ? err.statusCode : 400;
        req.resume();
        sendCompressed(
          req,
          res,
          status,
          "application/json; charset=utf-8",
          JSON.stringify({ error: err instanceof Error ? err.message : "Invalid world import request." })
        );
        return;
      }

      if (activeImports.has(safeName)) {
        req.resume();
        sendJson(409, { error: `An import for "${safeName}" is already in progress.` });
        return;
      }
      if (res.destroyed) return;
      const controller = new AbortController();
      activeImports.set(safeName, { id: importId, controller });
      res.once("close", () => controller.abort());
      let tempZipPath = null;
      try {
        const { zipPath } = await streamRequestToTempZip(req, dataDir, maxUploadBytes);
        tempZipPath = zipPath;
        const result = await importWorldFromZip({
          zipPath,
          dataDir,
          worldName: safeName,
          activeLevel,
          signal: controller.signal,
          maxExtractedBytes,
          maxEntries,
        });
        const versionState = await getVersionState();
        const decorated = decorateWorldVersion(result, versionState);
        sendCompressed(
          req,
          res,
          201,
          "application/json; charset=utf-8",
          JSON.stringify({
            ok: true,
            world: {
              ...decorated,
              serverVersion: getEffectiveServerVersion(versionState),
            },
          })
        );
      } catch (err) {
        if (res.destroyed) return;
        if (controller.signal.aborted && err.name === "AbortError") {
          sendJson(409, { cancelled: true });
          return;
        }
        const status = err instanceof WorldImportError ? err.statusCode : 500;
        const message =
          err instanceof WorldImportError
            ? err.message
            : err instanceof Error
              ? `Failed to import world: ${err.message}`
              : "Failed to import world.";
        sendCompressed(req, res, status, "application/json; charset=utf-8", JSON.stringify({ error: message }));
      } finally {
        activeImports.delete(safeName);
        if (tempZipPath) {
          await fs.promises.rm(tempZipPath, { force: true }).catch(() => {});
        }
      }
      return;
    }

    const exportMatch = pathname.match(/^\/api\/worlds\/([^/]+)\/export$/);
    if (exportMatch) {
      if (method !== "POST") {
        req.resume();
        sendJson(405, { error: "Method Not Allowed" });
        return;
      }
      if (!isSameOriginWrite(req)) {
        req.resume();
        sendJson(403, { error: "Cross-origin requests are not allowed." });
        return;
      }
      if (!requireUnlocked()) return;
      req.resume();
      try {
        const token = await prepareExport(decodeURIComponent(exportMatch[1]));
        sendJson(200, { ok: true, url: `/api/exports/${token}` });
      } catch (err) {
        const known = err instanceof WorldImportError;
        sendJson(known ? err.statusCode : err instanceof URIError ? 400 : 500, {
          error: known ? err.message : "Could not prepare this download.",
        });
      }
      return;
    }

    if (pathname.startsWith("/api/exports/")) {
      if (method !== "GET") {
        req.resume();
        sendJson(405, { error: "Method Not Allowed" });
        return;
      }
      if (!requireUnlocked()) return;
      const token = pathname.slice("/api/exports/".length);
      const item = pendingExports.get(token);
      if (!item || item.started) {
        sendJson(404, { error: "This download has expired. Start it again from the dashboard." });
        return;
      }
      item.started = true;
      clearTimeout(item.timer);
      res.writeHead(200, {
        "Content-Type": "application/zip",
        "Content-Disposition": `attachment; filename="${item.name}-${new Date().toISOString().slice(0, 10)}.zip"`,
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
      });
      try {
        await pipeline(Readable.from(zipDirectory(item.dir, item.name, item.dimensions), { objectMode: false }), res);
      } catch (_err) {
        // The browser went away or a file vanished: cut the connection so the download shows as failed, not complete.
        res.destroy();
      } finally {
        await dropExport(token);
      }
      return;
    }

    const dpReloadMatch = pathname.match(/^\/api\/worlds\/([^/]+)\/datapacks\/reload$/);
    if (dpReloadMatch) {
      if (method !== "POST") {
        req.resume();
        sendJson(405, { error: "Method Not Allowed" });
        return;
      }
      if (!isSameOriginWrite(req)) {
        req.resume();
        sendJson(403, { error: "Cross-origin requests are not allowed." });
        return;
      }
      if (!requireUnlocked()) return;
      req.resume();
      try {
        const worldName = validateWorldName(decodeURIComponent(dpReloadMatch[1]));
        const versionState = await getVersionState();
        const isActive = worldName === versionState.runningLevel && !versionState.noWorld;
        if (!isActive) {
          sendJson(409, { error: `World "${worldName}" is not currently running.` });
          return;
        }
        if (!config.eulaAccepted || !rconPassword) {
          sendJson(409, { error: "Live reload is unavailable while the server is offline." });
          return;
        }
        const { reloadErrors } = await runRconWithLogCapture("reload");
        const liveState = await getLiveDatapackState(worldName, versionState);
        const listed = await listWorldDatapacks({
          dataDir,
          worldName,
          targetVersion: getEffectiveServerVersion(versionState),
          liveState,
        });
        sendJson(200, {
          ok: true,
          reloaded: true,
          reloadErrors,
          datapacks: listed.datapacks,
          rconAvailable: Boolean(liveState),
          message: reloadErrors.length
            ? "Reloaded datapacks with warnings/errors. Check details below."
            : "Reloaded datapacks on the running server.",
        });
      } catch (err) {
        const known = err instanceof WorldImportError;
        sendJson(known ? err.statusCode : err instanceof URIError ? 400 : 502, {
          error: known ? err.message : `Could not reload datapacks: ${err instanceof Error ? err.message : "RCON error"}`,
        });
      }
      return;
    }

    const dpActionMatch = pathname.match(/^\/api\/worlds\/([^/]+)\/datapacks\/([^/]+)\/(toggle|copy|download)$/);
    if (dpActionMatch) {
      const action = dpActionMatch[3];
      if (action === "download") {
        if (method !== "GET" && method !== "HEAD") {
          req.resume();
          sendJson(405, { error: "Method Not Allowed" });
          return;
        }
        if (!requireUnlocked()) return;
        try {
          const rawWorld = decodeURIComponent(dpActionMatch[1]);
          const rawPack = decodeURIComponent(dpActionMatch[2]);
          const info = await resolveDatapackDownload({ dataDir, worldName: rawWorld, packName: rawPack });
          res.writeHead(200, {
            "Content-Type": "application/zip",
            "Content-Disposition": `attachment; filename="${info.downloadFilename}"`,
            "Cache-Control": "no-store",
            "X-Content-Type-Options": "nosniff",
          });
          if (method === "HEAD") {
            res.end();
            return;
          }
          if (info.kind === "zip") {
            await pipeline(fs.createReadStream(info.fullPath), res);
          } else {
            await pipeline(Readable.from(zipDirectory(info.fullPath, ""), { objectMode: false }), res);
          }
        } catch (err) {
          if (res.headersSent) {
            res.destroy();
            return;
          }
          const known = err instanceof WorldImportError;
          sendJson(known ? err.statusCode : err instanceof URIError ? 400 : 500, {
            error: known ? err.message : "Could not download datapack.",
          });
        }
        return;
      }

      if (method !== "POST") {
        req.resume();
        sendJson(405, { error: "Method Not Allowed" });
        return;
      }
      if (!isSameOriginWrite(req)) {
        req.resume();
        sendJson(403, { error: "Cross-origin requests are not allowed." });
        return;
      }
      if (!requireUnlocked()) return;

      let parsed;
      try {
        parsed = JSON.parse((await readSmallBody(req, MAX_SESSION_BODY_BYTES)) || "{}");
      } catch (_err) {
        sendJson(400, { error: "Invalid request." });
        return;
      }

      if (action === "toggle") {
        try {
          const worldName = validateWorldName(decodeURIComponent(dpActionMatch[1]));
          const packName = validateExistingDatapackName(decodeURIComponent(dpActionMatch[2]));
          if (typeof parsed.enabled !== "boolean") {
            throw new WorldImportError(400, 'Specify "enabled" as true or false.');
          }
          if (!isSafeForRconPackName(packName)) {
            throw new WorldImportError(400, `Datapack "${packName}" contains characters that cannot be toggled over RCON.`);
          }
          const versionState = await getVersionState();
          const isActive = worldName === versionState.runningLevel && !versionState.noWorld;
          if (!isActive) {
            throw new WorldImportError(409, `Switch to "${worldName}" to enable or disable its datapacks.`);
          }
          if (!config.eulaAccepted || !rconPassword) {
            throw new WorldImportError(409, "Cannot toggle datapacks while the server is offline.");
          }
          const targetPath = path.join(dataDir, worldName, "datapacks", packName);
          const stat = await fs.promises.lstat(targetPath).catch(() => null);
          if (!stat) {
            throw new WorldImportError(404, `Datapack "${packName}" was not found in "${worldName}".`);
          }
          const cmd = `datapack ${parsed.enabled ? "enable" : "disable"} "file/${packName}"`;
          const { response, reloadErrors } = await runRconWithLogCapture(cmd);
          const liveState = await getLiveDatapackState(worldName, versionState);
          const nowEnabled = liveState ? liveState.enabled.has(packName) : parsed.enabled;
          sendJson(200, {
            ok: true,
            name: packName,
            enabled: nowEnabled,
            response: String(response || "").trim(),
            reloadErrors,
            message: `${nowEnabled ? "Enabled" : "Disabled"} "${packName}".`,
          });
        } catch (err) {
          const known = err instanceof WorldImportError;
          sendJson(known ? err.statusCode : err instanceof URIError ? 400 : 502, {
            error: known ? err.message : `Could not toggle datapack: ${err instanceof Error ? err.message : "RCON error"}`,
          });
        }
        return;
      }

      if (action === "copy") {
        try {
          const sourceWorld = decodeURIComponent(dpActionMatch[1]);
          const packName = decodeURIComponent(dpActionMatch[2]);
          const targetWorld = String(parsed.targetWorld || "");
          const overwrite = Boolean(parsed.overwrite);
          const copied = await copyWorldDatapack({ dataDir, sourceWorld, packName, targetWorld, overwrite });
          const versionState = await getVersionState();
          const targetIsActive = copied.targetWorld === versionState.runningLevel && !versionState.noWorld;
          let reloaded = false;
          let reloadErrors = [];
          if (targetIsActive && !copied.requiresRestart && config.eulaAccepted && rconPassword) {
            try {
              const resObj = await runRconWithLogCapture("reload");
              reloaded = true;
              reloadErrors = resObj.reloadErrors;
            } catch (_ignore) {
              reloaded = false;
            }
          }
          const verb = copied.replaced ? "Replaced" : "Copied";
          let message = `${verb} "${copied.name}" in "${copied.targetWorld}".`;
          if (targetIsActive && copied.requiresRestart) {
            message += " Restart the server to apply worldgen/dimension changes.";
          } else if (reloaded) {
            message += " Reloaded the running server.";
          }
          sendJson(200, { ok: true, ...copied, reloaded, reloadErrors, message });
        } catch (err) {
          const known = err instanceof WorldImportError;
          const payload = { error: known ? err.message : "Could not copy datapack." };
          if (known && err.code === "DATAPACK_EXISTS") {
            payload.exists = true;
            payload.name = err.datapackName;
          }
          sendJson(known ? err.statusCode : err instanceof URIError ? 400 : 500, payload);
        }
        return;
      }
    }

    const dpItemMatch = pathname.match(/^\/api\/worlds\/([^/]+)\/datapacks\/([^/]+)$/);
    if (dpItemMatch) {
      if (method !== "DELETE") {
        req.resume();
        sendJson(405, { error: "Method Not Allowed" });
        return;
      }
      if (!isSameOriginWrite(req)) {
        req.resume();
        sendJson(403, { error: "Cross-origin requests are not allowed." });
        return;
      }
      if (!requireUnlocked()) return;
      req.resume();
      try {
        const worldName = decodeURIComponent(dpItemMatch[1]);
        const packName = decodeURIComponent(dpItemMatch[2]);
        const removed = await deleteWorldDatapack({ dataDir, worldName, packName });
        const versionState = await getVersionState();
        const isActive = removed.worldName === versionState.runningLevel && !versionState.noWorld;
        let reloaded = false;
        let reloadErrors = [];
        if (isActive && !removed.requiresRestart && config.eulaAccepted && rconPassword) {
          try {
            const resObj = await runRconWithLogCapture("reload");
            reloaded = true;
            reloadErrors = resObj.reloadErrors;
          } catch (_ignore) {
            reloaded = false;
          }
        }
        let message = `Deleted "${removed.deleted}" from "${removed.worldName}".`;
        if (isActive && removed.requiresRestart) {
          message += " Restart the server for worldgen/dimension removal to take effect.";
        } else if (reloaded) {
          message += " Reloaded datapacks.";
        }
        sendJson(200, { ok: true, ...removed, reloaded, reloadErrors, message });
      } catch (err) {
        const known = err instanceof WorldImportError;
        sendJson(known ? err.statusCode : err instanceof URIError ? 400 : 500, {
          error: known ? err.message : "Could not delete datapack.",
        });
      }
      return;
    }

    const dpListMatch = pathname.match(/^\/api\/worlds\/([^/]+)\/datapacks$/);
    if (dpListMatch) {
      if (method === "GET" || method === "HEAD") {
        if (!requireUnlocked()) return;
        try {
          const worldName = validateWorldName(decodeURIComponent(dpListMatch[1]));
          const versionState = await getVersionState();
          const isActive = worldName === versionState.runningLevel && !versionState.noWorld;
          const liveState = await getLiveDatapackState(worldName, versionState);
          const listed = await listWorldDatapacks({
            dataDir,
            worldName,
            targetVersion: getEffectiveServerVersion(versionState),
            liveState,
          });
          sendJson(200, {
            ok: true,
            worldName: listed.worldName,
            mcVersion: listed.mcVersion,
            active: isActive,
            rconAvailable: Boolean(liveState),
            canRestart: versionState.canRestart,
            maxUploadBytes: maxDatapackUploadBytes,
            datapacks: listed.datapacks,
          });
        } catch (err) {
          const known = err instanceof WorldImportError;
          sendJson(known ? err.statusCode : err instanceof URIError ? 400 : 500, {
            error: known ? err.message : "Could not list datapacks.",
          });
        }
        return;
      }

      if (method !== "POST") {
        req.resume();
        sendJson(405, { error: "Method Not Allowed" });
        return;
      }
      if (!isSameOriginWrite(req)) {
        req.resume();
        sendJson(403, { error: "Cross-origin datapack uploads are not allowed." });
        return;
      }
      if (!requireUnlocked()) return;

      let safeWorld;
      let safeFilename;
      const overwrite = url.searchParams.get("overwrite") === "true";
      try {
        safeWorld = validateWorldName(decodeURIComponent(dpListMatch[1]));
        safeFilename = sanitizeDatapackFilename(url.searchParams.get("filename") || "datapack.zip");
      } catch (err) {
        req.resume();
        const known = err instanceof WorldImportError;
        sendJson(known ? err.statusCode : err instanceof URIError ? 400 : 400, {
          error: known ? err.message : "Invalid datapack upload request.",
        });
        return;
      }

      let tempZipPath = null;
      try {
        const { zipPath } = await streamRequestToTempZip(req, dataDir, maxDatapackUploadBytes);
        tempZipPath = zipPath;
        const versionState = await getVersionState();
        const installed = await installDatapackFromZip({
          zipPath,
          dataDir,
          worldName: safeWorld,
          filename: safeFilename,
          overwrite,
          targetVersion: getEffectiveServerVersion(versionState),
          maxExtractedBytes: maxDatapackExtractedBytes,
          maxEntries: maxDatapackEntries,
        });
        const isActive = installed.worldName === versionState.runningLevel && !versionState.noWorld;
        let reloaded = false;
        let reloadErrors = [];
        if (isActive && !installed.requiresRestart && config.eulaAccepted && rconPassword) {
          try {
            const resObj = await runRconWithLogCapture("reload");
            reloaded = true;
            reloadErrors = resObj.reloadErrors;
          } catch (_ignore) {
            reloaded = false;
          }
        }
        const verb = installed.replaced ? "Updated" : "Installed";
        const parts = [`${verb} "${installed.name}"`];
        if (installed.unwrapped) parts.push("(auto-unwrapped nested folder)");
        let message = `${parts.join(" ")}.`;
        if (isActive && installed.requiresRestart) {
          message += " Restart the server for worldgen/dimension changes to take effect.";
        } else if (reloaded) {
          message += reloadErrors.length
            ? " Reloaded with warnings/errors — see details below."
            : " Reloaded on the running server.";
        } else if (!isActive) {
          message += " It will load automatically next time this world starts.";
        }
        sendJson(installed.replaced ? 200 : 201, {
          ok: true,
          datapack: installed,
          reloaded,
          reloadErrors,
          message,
        });
      } catch (err) {
        const known = err instanceof WorldImportError;
        const payload = {
          error: known
            ? err.message
            : err instanceof Error
              ? `Failed to install datapack: ${err.message}`
              : "Failed to install datapack.",
        };
        if (known && err.code === "DATAPACK_EXISTS") {
          payload.exists = true;
          payload.name = err.datapackName;
        }
        sendJson(known ? err.statusCode : 500, payload);
      } finally {
        if (tempZipPath) {
          await fs.promises.rm(tempZipPath, { force: true }).catch(() => {});
        }
      }
      return;
    }

    if (pathname.startsWith("/api/worlds/") && pathname !== "/api/worlds/") {
      if (method !== "DELETE") {
        sendCompressed(req, res, 405, "application/json; charset=utf-8", JSON.stringify({ error: "Method Not Allowed" }));
        return;
      }
      if (!isSameOriginWrite(req)) {
        sendCompressed(
          req,
          res,
          403,
          "application/json; charset=utf-8",
          JSON.stringify({ error: "Cross-origin delete requests are not allowed." })
        );
        return;
      }
      if (!requireUnlocked()) return;

      let rawName;
      try {
        rawName = decodeURIComponent(pathname.slice("/api/worlds/".length)).trim();
      } catch (_err) {
        sendCompressed(req, res, 400, "application/json; charset=utf-8", JSON.stringify({ error: "Invalid world name encoding." }));
        return;
      }

      try {
        if ([...pendingExports.values()].some((item) => item.name === rawName && item.started)) {
          throw new WorldImportError(409, `"${rawName}" is being downloaded. Try again when the download finishes.`);
        }
        const { active, protectedSet } = await getProtectedLevels();
        if (protectedSet.has(rawName) && rawName !== active) {
          throw new WorldImportError(409, `"${rawName}" is queued for the next start. Switch to another world first.`);
        }
        const folders = url.searchParams.getAll("dimension");
        if (folders.some(folder => protectedSet.has(folder))) {
          throw new WorldImportError(409, "A linked dimension is active or queued for the next start.");
        }
        const result = await deleteWorld(dataDir, rawName, active, folders);
        sendCompressed(req, res, 200, "application/json; charset=utf-8", JSON.stringify({ ok: true, ...result }));
      } catch (err) {
        const status = err instanceof WorldImportError ? err.statusCode : 500;
        const message = err instanceof Error ? err.message : "Failed to delete world.";
        sendCompressed(req, res, status, "application/json; charset=utf-8", JSON.stringify({ error: message }));
      }
      return;
    }

    if (method !== "GET" && method !== "HEAD") {
      sendCompressed(req, res, 405, "application/json; charset=utf-8", JSON.stringify({ error: "Method Not Allowed" }));
      return;
    }

    if (pathname === "/health") {
      sendCompressed(
        req,
        res,
        200,
        "application/json; charset=utf-8",
        JSON.stringify({
          ok: true,
          service: "docker-minecraft-server-web",
          setupRequired: !config.eulaAccepted,
          timestamp: new Date().toISOString(),
        })
      );
      return;
    }

    if (pathname === "/favicon.svg") {
      sendCompressed(req, res, 200, "image/svg+xml; charset=utf-8", FAVICON_SVG);
      return;
    }

    if (pathname === "/avatar-default.svg") {
      sendCompressed(req, res, 200, "image/svg+xml; charset=utf-8", DEFAULT_FACE_SVG);
      return;
    }

    if (pathname.startsWith("/api/avatar/")) {
      const id = normalizePlayerId(pathname.slice("/api/avatar/".length));
      if (!id || !isKnownPlayer(id)) {
        sendCompressed(req, res, 404, "application/json; charset=utf-8", JSON.stringify({ error: "Unknown player" }));
        return;
      }
      const png = await skinCache.get(id);
      if (!png) {
        sendCompressed(req, res, 404, "application/json; charset=utf-8", JSON.stringify({ error: "Skin unavailable" }));
        return;
      }
      res.writeHead(200, {
        "Content-Type": "image/png",
        "Content-Length": png.length,
        "Cache-Control": "private, max-age=3600",
        "X-Content-Type-Options": "nosniff",
      });
      res.end(method === "HEAD" ? undefined : png);
      return;
    }

    if (pathname === "/brand/jetbrains-mono.woff2") {
      res.writeHead(200, {
        "Content-Type": "font/woff2",
        "Content-Length": MONO_FONT.length,
        "Cache-Control": "public, max-age=604800",
      });
      res.end(method === "HEAD" ? undefined : MONO_FONT);
      return;
    }

    if (pathname === "/brand/pockets-edition-dark.svg") {
      sendCompressed(req, res, 200, "image/svg+xml; charset=utf-8", POCKETS_EDITION_DARK_SVG);
      return;
    }

    if (pathname === "/brand/pockets-edition-light.svg") {
      sendCompressed(req, res, 200, "image/svg+xml; charset=utf-8", POCKETS_EDITION_LIGHT_SVG);
      return;
    }

    if (pathname === "/api/status") {
      const unlocked = sessionAuth.isUnlocked(req);
      const [minecraft, version, playitPaused, lanAddress, liveSettings, defaultServerIcon] = await Promise.all([
        getMinecraftStatus(),
        getVersionState(),
        isPlayitPaused(),
        readLanAddress(),
        readLiveServerSettings(),
        fs.promises
          .readFile(path.join(dataDir, "server-icon.png"))
          .then((buf) => buf.equals(DEFAULT_SERVER_ICON_PNG))
          .catch(() => false),
      ]);
      const effectiveConfig = buildEffectiveConfig(liveSettings, minecraft);
      if (
        minecraft &&
        minecraft.online &&
        minecraft.version &&
        /^latest$/i.test(String(version.selectedVersion || "")) &&
        (!version.running || /^latest$/i.test(String(version.running)))
      ) {
        await rememberLatestVersion(minecraft.version);
        version.knownLatestVersion = minecraft.version;
      }
      if (minecraft && minecraft.online && !version.noWorld && version.runningLevel) {
        await rememberVersionWorld(version.selected, version.runningLevel);
      }
      const statusPayload = {
        ok: true,
        setupRequired: !config.eulaAccepted,
        address: getRequestHost(req),
        lanAddress,
        config: effectiveConfig,
        version,
        playitPaused,
        defaultServerIcon,
        minecraft,
        presence: config.eulaAccepted ? getPresence() : { online: [], lastSeen: null },
      };
      if (unlocked) {
        statusPayload.access = { ops: liveSettings.opsList, whitelist: liveSettings.whitelistList };
      }
      sendCompressed(
        req,
        res,
        200,
        "application/json; charset=utf-8",
        JSON.stringify(statusPayload)
      );
      return;
    }

    if (pathname === "/") {
      const unlocked = sessionAuth.isUnlocked(req);
      const [versionState, playitPaused, lanAddress, liveSettings] = await Promise.all([
        getVersionState(),
        isPlayitPaused(),
        readLanAddress(),
        readLiveServerSettings(),
      ]);
      const effectiveConfig = buildEffectiveConfig(liveSettings, cachedStatus);
      const html = renderDashboardHtml(effectiveConfig, isHttpsRequest(req) ? "" : getRequestHost(req), {
        passwordConfigured: sessionAuth.configured,
        unlocked,
        versionState,
        effectiveVersion: getEffectiveServerVersion(versionState),
        playitPaused,
        lanAddress,
        maxUploadBytes,
        access: unlocked ? { ops: liveSettings.opsList, whitelist: liveSettings.whitelistList } : null,
      });
      sendCompressed(req, res, 200, "text/html; charset=utf-8", html);
      return;
    }

    sendCompressed(req, res, 404, "application/json; charset=utf-8", JSON.stringify({ error: "Not Found" }));
  });
  httpServer.requestTimeout = 30 * 60 * 1000;
  httpServer.headersTimeout = 60 * 1000;

  const activeSockets = new Set();

  function bridgeConnection(clientSocket, initialBuffer, targetHost, targetPort) {
    const upstream = net.createConnection({ host: targetHost, port: targetPort });
    activeSockets.add(upstream);

    const cleanup = () => {
      activeSockets.delete(upstream);
      if (!clientSocket.destroyed) clientSocket.destroy();
      if (!upstream.destroyed) upstream.destroy();
    };

    upstream.on("error", cleanup);
    clientSocket.on("error", cleanup);
    upstream.on("close", () => {
      activeSockets.delete(upstream);
      if (!clientSocket.destroyed) clientSocket.end();
    });
    clientSocket.on("close", () => {
      activeSockets.delete(clientSocket);
      if (!upstream.destroyed) upstream.end();
    });

    if (initialBuffer.length > 0) {
      upstream.write(initialBuffer);
    }
    clientSocket.pipe(upstream);
    upstream.pipe(clientSocket);
  }

  let internalHttpPort = 0;

  const muxServer = net.createServer((clientSocket) => {
    activeSockets.add(clientSocket);
    let buffered = Buffer.alloc(0);
    let routed = false;

    const peekTimer = setTimeout(() => {
      if (routed) return;
      routed = true;
      clientSocket.removeListener("data", onData);
      if (buffered.length === 0) {
        clientSocket.destroy();
        return;
      }
      bridgeConnection(clientSocket, buffered, mcHost, mcPort);
    }, PEEK_TIMEOUT_MS);

    function route(kind) {
      if (routed) return;
      routed = true;
      clearTimeout(peekTimer);
      clientSocket.removeListener("data", onData);
      if (kind === "http") {
        bridgeConnection(clientSocket, buffered, "127.0.0.1", internalHttpPort);
      } else {
        bridgeConnection(clientSocket, buffered, mcHost, mcPort);
      }
    }

    function onData(chunk) {
      buffered = Buffer.concat([buffered, chunk]);
      const kind = classifyProtocolPrefix(buffered);
      if (kind === "http" || kind === "mc") {
        route(kind);
      } else if (buffered.length >= 16) {
        route("mc");
      }
    }

    clientSocket.on("data", onData);
    clientSocket.on("close", () => {
      clearTimeout(peekTimer);
      activeSockets.delete(clientSocket);
    });
    clientSocket.on("error", () => {
      clearTimeout(peekTimer);
      activeSockets.delete(clientSocket);
    });
  });

  let presenceTimer = null;

  async function start() {
    await new Promise((resolve, reject) => {
      httpServer.once("error", reject);
      httpServer.listen(0, "127.0.0.1", () => {
        httpServer.removeListener("error", reject);
        const addr = httpServer.address();
        internalHttpPort = typeof addr === "object" && addr ? addr.port : 0;
        resolve();
      });
    });

    await new Promise((resolve, reject) => {
      muxServer.once("error", reject);
      muxServer.listen(port, host, () => {
        muxServer.removeListener("error", reject);
        resolve();
      });
    });

    const addr = muxServer.address();
    exportRecovery = recoverExports().catch(() => {});
    await loadLastSeen();
    if (config.eulaAccepted && presenceIntervalMs > 0) {
      // Keep session times and "last seen" accurate even when nobody has the dashboard open.
      presenceTimer = setInterval(() => {
        getMinecraftStatus().catch(() => {});
      }, presenceIntervalMs);
      presenceTimer.unref();
    }
    return {
      host: typeof addr === "object" && addr ? addr.address : host,
      port: typeof addr === "object" && addr ? addr.port : port,
    };
  }

  async function stop() {
    if (presenceTimer) clearInterval(presenceTimer);
    presenceTimer = null;
    for (const token of [...pendingExports.keys()]) await dropExport(token);
    for (const sock of activeSockets) {
      sock.destroy();
    }
    activeSockets.clear();
    await new Promise((resolve) => muxServer.close(() => resolve()));
    await new Promise((resolve) => httpServer.close(() => resolve()));
  }

  return { start, stop };
}

if (require.main === module) {
  const app = createApp();
  app
    .start()
    .then(({ host, port }) => {
      console.log(`Minecraft Pocket web + TCP mux listening on ${host}:${port}`);
    })
    .catch((err) => {
      console.error("Failed to start server:", err);
      process.exit(1);
    });

  const shutdown = () => {
    app.stop().finally(() => process.exit(0));
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}

module.exports = {
  createApp,
  escapeHtml,
  renderDashboardHtml,
  isSameOriginWrite,
  parseStartupLog,
  parseServerProperties,
  parsePlayerListJson,
  parseLiveLogLine,
  classifyHost,
  normalizeLanAddress,
  normalizeMotdInput,
  normalizePlayerMessageInput,
  buildPlayerMessageCommands,
};
