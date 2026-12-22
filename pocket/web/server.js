"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const http = require("node:http");
const net = require("node:net");
const path = require("node:path");
const zlib = require("node:zlib");
const { classifyProtocolPrefix, pingMinecraftServer } = require("./mc-protocol");
const { normalizePlayerId, createSkinCache } = require("./avatars");
const { sendRconCommand } = require("./rcon");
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
  deleteWorld,
  streamRequestToTempZip,
} = require("./worlds");

const STATUS_CACHE_TTL_MS = 2000;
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
const POCKETS_EDITION_LIGHT_SVG = fs.readFileSync(path.join(BRAND_DIR, "pockets-edition-light.svg"), "utf8");

const FAVICON_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">
  <rect width="64" height="64" rx="10" fill="#181818"/>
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
  const state = { phase: "unknown", version: null, percent: null, detail: null, error: null };

  for (const line of lines) {
    let m;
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
    } else if (/download/i.test(line) && state.phase !== "world" && state.phase !== "online") {
      state.phase = "downloading";
      m = line.match(/(\d{1,3}(?:\.\d+)?)\s?%/);
      state.percent = m ? Math.min(100, Math.round(Number(m[1]))) : null;
      state.detail = line.replace(/^.*?\]\s*/, "").replace(/^\d{2}:\d{2}:\d{2}\.\d+\s+\w+\s*:\s*/, "").slice(0, 160);
    } else if (/Resolving type/i.test(line) && state.phase === "unknown") {
      state.phase = "preparing";
    }

    if (/\[ERROR\]|\bERROR\s*:|Exception in thread|Failed to (install|start|download)/.test(line) && state.phase !== "online") {
      state.error = line.replace(/^.*?\]\s*/, "").slice(0, 200);
    }
  }

  return { ...state, lines };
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

  const opsState = config.opsCount > 0 ? `Configured (${config.opsCount})` : "Optional";
  const whitelistState = config.whitelistCount > 0 ? `Enabled (${config.whitelistCount})` : "Optional (recommended for playit.gg)";
  const playitState = config.playitConfigured ? "Key set (waits for EULA)" : "Optional (local only)";

  return `
    <section class="card setup-card">
      <div class="card-head">
        <div>
          <span class="eyebrow">Initial Startup</span>
          <h2 class="card-title">Complete setup in Pockets Runtime variables</h2>
        </div>
        <span class="badge warn"><span class="dot"></span>Action Required</span>
      </div>
      <div class="setup-body">
        <div>
          <p class="lead">
            This Pocket is running cleanly, and the Minecraft server is paused until you accept the Minecraft EULA in Pockets.
          </p>
          <ol class="steps">
            <li>Open <strong>Runtime variables</strong> for this Pocket in Pockets.</li>
            <li>Add <code>EULA</code> = <code>TRUE</code> to accept the <a href="https://aka.ms/MinecraftEULA" target="_blank" rel="noopener noreferrer">Minecraft EULA</a>.</li>
            <li><em>Optional:</em> Customize <code>TYPE</code> (<code>VANILLA</code>, <code>PAPER</code>, <code>FABRIC</code>), <code>VERSION</code>, <code>MEMORY</code>, <code>MOTD</code>, <code>OPS</code> (your username), and <code>WHITELIST</code>.</li>
            <li><em>Optional:</em> Configure <code>PLAYIT_SECRET_KEY</code> below if you want friends outside your network to join.</li>
            <li>Click <strong>Restart</strong> or <strong>Update</strong> in Pockets. First boot downloads Minecraft and generates your world (~30–90 s).</li>
          </ol>
        </div>
        <div class="checklist">
          <div class="check-item missing">
            <span class="check-key"><code>EULA</code></span>
            <span class="check-val">Not set — required</span>
          </div>
          <div class="check-item ${config.opsCount > 0 ? "ok" : ""}">
            <span class="check-key"><code>OPS</code></span>
            <span class="check-val">${escapeHtml(opsState)}</span>
          </div>
          <div class="check-item ${config.whitelistCount > 0 ? "ok" : ""}">
            <span class="check-key"><code>WHITELIST</code></span>
            <span class="check-val">${escapeHtml(whitelistState)}</span>
          </div>
          <div class="check-item ${config.playitConfigured ? "ok" : ""}">
            <span class="check-key"><code>PLAYIT_SECRET_KEY</code></span>
            <span class="check-val">${escapeHtml(playitState)}</span>
          </div>
        </div>
      </div>
    </section>`;
}

function renderAddress(address, isPublic) {
  const label = isPublic ? "Public address · playit.gg" : "Local address";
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
      </div>`;
}

function renderPlayitSection(config) {
  if (!config.playitConfigured) {
    return `
      <details class="tunnel-details" id="playit-card">
        <summary>Invite friends outside your network with playit.gg</summary>
        <ol class="steps">
          <li>Create a free account at <a href="https://playit.gg" target="_blank" rel="noopener noreferrer">playit.gg</a>. Under <strong>Agents</strong>, create a <strong>Docker</strong> agent and copy its secret key.</li>
          <li>Add a <strong>Minecraft Java</strong> tunnel targeting <code>127.0.0.1:25565</code>. This Pocket forwards it to <code>mc:25565</code>.</li>
          <li>In Pockets <strong>Runtime variables</strong>, set <code>PLAYIT_SECRET_KEY</code> to the key. To show your public address here, also set <code>PLAYIT_ADDRESS</code>.</li>
          <li>Set <code>WHITELIST</code> to a comma-separated list of allowed Minecraft usernames before sharing.</li>
          <li>Click <strong>Restart</strong> or <strong>Update</strong> in Pockets.</li>
        </ol>
      </details>`;
  }

  const whitelistText = config.whitelistCount > 0
    ? `Whitelist enabled (${config.whitelistCount} player${config.whitelistCount === 1 ? "" : "s"})`
    : "Set <strong>WHITELIST</strong> before sharing publicly.";

  return `
      <div id="playit-card">
        ${config.playitAddress ? renderAddress(config.playitAddress, true) : `
        <div class="notice">
          Add <code>PLAYIT_ADDRESS</code> in Pockets <strong>Runtime variables</strong> to show your public join address.
        </div>`}
        <div class="tunnel-footer">
          <p class="whitelist-note${config.whitelistCount > 0 ? "" : " warn"}">
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true">
              <path d="M12 2 3.5 5.5V12c0 4 4 8 8.5 10 4.5-2 8.5-6 8.5-10V5.5Z"/>
              <path d="${config.whitelistCount > 0 ? "m8 12 3 3 5-6" : "M12 7v6m0 2v2"}"/>
            </svg>
            <span>${whitelistText}</span>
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
  const bodyClass = unlocked ? "" : "locked";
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
  const noWorldReason = versionState.noWorldReason || null;
  const selectedLevel = noWorld ? "None" : versionState.selectedLevel || defaultLevel;
  const noWorldBannerText = noWorld
    ? noWorldReason && noWorldReason.previousWorld
      ? `Select a world for Minecraft ${selectedVersion}: "${noWorldReason.previousWorld}" (${noWorldReason.previousWorldVersion || "newer"}) is newer than ${selectedVersion}, so the server paused to protect it. Click Switch on a compatible world below or create a new world on ${selectedVersion} to start.`
      : `Server paused on Minecraft ${selectedVersion} with no world selected. Click Switch on a compatible world below or create a new world to start.`
    : "";
  const newWorldVersionOptionsHtml = versionOptions
    .map((ver) => {
      const isSelected = ver === versionState.selected;
      const isLatestAlias = /^(latest|snapshot)$/i.test(ver) && auth.effectiveVersion && auth.effectiveVersion !== ver;
      const label = isLatestAlias ? `${auth.effectiveVersion} (${ver})` : ver;
      return `<option value="${escapeHtml(ver)}"${isSelected ? " selected" : ""}>${escapeHtml(label)}</option>`;
    })
    .join("");
  const versionPending = Boolean(!noWorld && versionState.running && versionState.running !== versionState.selected);
  const versionChipsHtml = versionOptions
    .map((ver) => {
      const isSelected = ver === versionState.selected;
      return `<button type="button" class="chip${isSelected ? " active" : ""}" data-version="${escapeHtml(ver)}" aria-pressed="${isSelected ? "true" : "false"}">${escapeHtml(ver)}</button>`;
    })
    .join("");
  const versionPickerHtml =
    versionOptions.length > 1
      ? `
        <div id="version-picker" class="version-picker">
          <div class="label">Switch Minecraft Version</div>
          <div id="version-chips" class="version-chips" role="group" aria-label="Minecraft version">${versionChipsHtml}</div>
          <p id="version-status" class="hint" style="margin:0;">${
            noWorld
              ? `Paused on <strong>${escapeHtml(selectedVersion)}</strong> — no world selected.`
              : versionPending
                ? `Selected <strong>${escapeHtml(selectedVersion)}</strong>; the server is still running <strong>${escapeHtml(versionState.running)}</strong> until it restarts.`
                : `Running <strong>${escapeHtml(selectedVersion)}</strong>.`
          }</p>
          <div class="actions admin-only">
            <button id="version-apply-btn" class="primary" type="button" disabled>${versionState.canRestart ? "Switch &amp; Restart" : "Save Selection"}</button>
          </div>
          <p class="hint admin-locked-hint" style="margin:0;">Unlock in Worlds to switch versions.</p>
          <div id="version-notice" class="inline-notice" role="status"></div>
        </div>`
      : `
        <p class="hint" style="margin-top:12px;">
          To switch versions here, set <code>VERSION</code> in Pockets to a list such as <code>latest,1.21.5</code>.
        </p>`;
  const lockBoxHtml = passwordConfigured
    ? `
        <div id="admin-lock" class="lock-box${unlocked ? " unlocked" : ""}">
          <form id="admin-unlock-form" class="lock-locked" autocomplete="off">
            <div class="lock-text">
              <div class="label">Changes locked</div>
              <div class="hint" style="margin:0;">Unlock to create, switch, import, or delete worlds and switch versions.</div>
            </div>
            <div class="lock-controls">
              <input id="admin-password" type="password" placeholder="Dashboard password" aria-label="Dashboard password" autocomplete="current-password" required>
              <button id="admin-unlock-btn" class="primary" type="submit">Unlock</button>
            </div>
          </form>
          <div class="lock-unlocked">
            <div class="lock-text">
              <div class="label">Changes unlocked</div>
              <div class="hint" style="margin:0;">You can create, switch, import, and delete worlds on this device.</div>
            </div>
            <button id="admin-lock-btn" type="button">Lock</button>
          </div>
          <div id="admin-notice" class="inline-notice" role="status"></div>
        </div>`
    : `
        <div id="admin-lock" class="lock-box">
          <div class="lock-text">
            <div class="label">Changes disabled</div>
            <div class="hint" style="margin:0;">Set <code>DASHBOARD_PASSWORD</code> in Pockets <strong>Runtime variables</strong> and restart to enable world management.</div>
          </div>
        </div>`;
  const localAddress = renderAddress(initialHost || "localhost:8080", false);
  const safeType = escapeHtml(config.type);
  const safeVersion = escapeHtml(config.version || "LATEST");
  const safeMemory = escapeHtml(config.memory);
  const safeMode = escapeHtml(config.mode);
  const safeDifficulty = escapeHtml(config.difficulty);
  const safeMaxPlayers = escapeHtml(config.maxPlayers);
  const opsLabel = config.opsCount > 0 ? `${config.opsCount} configured` : "None";
  const whitelistLabel = config.whitelistCount > 0 ? `On (${config.whitelistCount})` : "Open";

  const initialBadgeClass = !config.eulaAccepted || noWorld ? "warn" : "starting";
  const initialBadgeText = !config.eulaAccepted ? "Setup Needed" : noWorld ? "Select a World" : "Checking...";
  const initialMotd = !config.eulaAccepted
    ? "Paused until EULA=TRUE is set in Pockets Runtime variables."
    : noWorld
      ? `Server paused on Minecraft ${selectedVersion} — select a compatible world or create a new one below to start.`
      : "Checking server status...";

  const setupSectionHtml = renderSetupSection(config);
  const playitPaused = Boolean(auth.playitPaused);
  const tunnelBadge = !config.playitConfigured
    ? '<span class="badge neutral">Local Only</span>'
    : config.eulaAccepted
      ? `<button id="tunnel-toggle-btn" type="button" class="badge ${playitPaused ? "warn paused" : "online"} tunnel-toggle" data-paused="${playitPaused ? "true" : "false"}" aria-pressed="${playitPaused ? "true" : "false"}" title="${playitPaused ? "Click to resume playit.gg tunnel" : "Click to pause playit.gg tunnel"}"><span class="dot"></span><span class="tunnel-label-idle">${playitPaused ? "Tunnel Paused" : "Tunnel Enabled"}</span><span class="tunnel-label-hover">${playitPaused ? "Resume Tunnel" : "Pause Tunnel"}</span></button>`
      : '<span class="badge warn">Waiting for EULA</span>';

  const playersSectionHtml = config.eulaAccepted ? `
    <section class="card" id="players-card">
      <div class="card-head">
        <div>
          <span class="eyebrow">Players</span>
          <h2 class="card-title">Who&#39;s Online</h2>
        </div>
        <span id="players-count" class="badge neutral">— / ${escapeHtml(config.maxPlayers)}</span>
      </div>
      <div id="players-list" class="player-grid"></div>
      <div class="empty-state" id="player-state">
        <svg class="campfire" viewBox="0 0 96 44" shape-rendering="crispEdges" aria-hidden="true">
          <path fill="#10131a" d="M17 37h10v-2h42v2h11v3H66v2H29v-2H17z"/>
          <path fill="#38483c" d="M12 35h5v-2h6v2h9v2H12zm52-1h6v-2h5v2h10v2H64zM3 38h7v1H3zm84-1h5v1h-5z"/>
          <path fill="#719262" d="M17 32h2v-4h2v6h-4zm8 1v-3h2v3zm48 0v-5h2v3h2v2zm6-2h2v3h-2z"/>
          <path fill="#713e32" d="M32 29h32v6h-4v4H36v-4h-4z"/>
          <path fill="#b46538" d="M32 29h6v3h5v2h10v-2h6v-3h5v5h-6v2H38v-2h-6z"/>
          <path fill="#ec9a52" d="M33 30h3v3h-3zm27 0h3v3h-3zM37 35h5v2h-5zm17 0h5v2h-5z"/>
          <path fill="#db4727" d="M38 29v-9h3v4h2v-8h3v-5h2V7h2v6h3v6h2v4h2v-6h2v12h-2v3H40v-3z"/>
          <path fill="#ff892c" d="M40 28v-4h3v2h2v-8h3v-6h2v5h2v5h2v4h2v-3h2v5h-3v3h-3v2h-9v-3h-3z"/>
          <path fill="#ffcd52" d="M43 30v-4h3v-4h2v-4h2v6h2v3h2v4h-3v2h-7v-3zM35 14h2v2h-2zm18-9h2v2h-2zm6 6h1v2h-1z"/>
          <path fill="#fff49c" d="M46 32v-4h2v-4h2v4h2v3h-2v2h-4z"/>
          <path fill="#f58939" d="M41 8h2v3h-2zm5-7h1v2h-1zm19 17h1v2h-1zM30 22h1v2h-1z"/>
        </svg>
        <p id="players-empty" class="hint">Waiting for server status…</p>
      </div>
    </section>` : "";

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Minecraft Server — Pockets Edition</title>
  <link rel="icon" type="image/svg+xml" href="/favicon.svg">
  <style>
    :root {
      color-scheme: dark;
      --bg: #111312;
      --surface: #181a19;
      --surface-2: #121413;
      --border: rgba(255, 255, 255, 0.11);
      --border-strong: rgba(255, 255, 255, 0.18);
      --text: #ECECEC;
      --muted: #9C9C97;
      --brand: #6BCB8B;
      --brand-dim: rgba(107, 203, 139, 0.14);
      --brand-border: rgba(107, 203, 139, 0.36);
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
      border-radius: 5px;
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
    }
    @media (max-width: 819px) {
      .connection-column, .server-column { display: contents; }
      #join-card { order: -2; }
      #players-card { order: -1; }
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
      border-radius: 14px;
      padding: clamp(14px, 2vw, 20px);
      min-width: 0;
      display: flex;
      flex-direction: column;
    }
    .dashboard-grid .card {
      container-type: inline-size;
    }
    #refresh-btn { display: inline-flex; gap: 6px; align-items: center; }
    .hero-card {
      display: grid;
      grid-template-columns: minmax(0, 1fr) minmax(560px, 52%) auto;
      gap: 20px;
      align-items: center;
    }
    .brand:only-child { grid-column: 1 / -1; }
    .stats-grid {
      display: grid;
      grid-template-columns: repeat(4, minmax(0, 1fr));
      font-variant-numeric: tabular-nums;
    }
    .stats-grid > div {
      border-left: 1px solid var(--border);
      padding-left: clamp(12px, 1.5vw, 28px);
    }
    @media (max-width: 1099px) {
      .hero-card { grid-template-columns: minmax(0, 1fr) auto; gap: 16px; }
      .stats-grid {
        grid-column: 1 / -1;
        grid-row: 2;
        border-top: 1px solid var(--border);
        padding-top: 16px;
        gap: 16px;
      }
      .stats-grid > div { border: 0; padding: 0; }
    }
    @media (max-width: 600px) {
      .stats-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
      .hero-card .brand { gap: 10px; }
      .hero-card h1 { font-size: 1.06rem; }
    }
    @media (max-width: 420px) {
      .hero-card { gap: 12px 8px; }
      .hero-card .brand img { width: 36px; height: 36px; }
      .hero-card #refresh-btn { padding: 9px; }
      #refresh-btn span { display: none; }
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
    .brand {
      display: flex;
      align-items: center;
      gap: 14px;
    }
    .brand img {
      flex: none;
      width: 48px;
      height: 48px;
      border-radius: 10px;
      image-rendering: pixelated;
      background: var(--surface-2);
      border: 1px solid var(--border);
    }
    h1 {
      margin: 0;
      font-size: 1.25rem;
      line-height: 1.2;
      letter-spacing: -0.01em;
    }
    .motd {
      margin: 4px 0 0;
      color: var(--muted);
      font-size: 0.92rem;
    }
    .card-head {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      flex-wrap: wrap;
      margin-bottom: 12px;
    }
    .eyebrow {
      display: block;
      font-family: var(--mono);
      font-size: 0.72rem;
      text-transform: uppercase;
      letter-spacing: 0.08em;
      color: var(--brand);
      margin-bottom: 3px;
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
    .badge {
      display: inline-flex;
      align-items: center;
      gap: 7px;
      padding: 5px 11px;
      border-radius: 999px;
      font-size: 0.8rem;
      font-weight: 600;
      border: 1px solid transparent;
      white-space: nowrap;
    }
    .badge.online { background: var(--brand-dim); color: var(--brand); border-color: var(--brand-border); }
    .badge.starting, .badge.warn { background: var(--warn-dim); color: #f5cd79; border-color: var(--warn-border); }
    .badge.offline { background: var(--err-dim); color: #f59b9b; border-color: rgba(224,108,108,0.38); }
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
      border-radius: 10px;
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
    #join-card .hint { margin: 0 0 14px; }
    #playit-card { margin-top: 10px; }
    .connect-box {
      background: var(--surface-2);
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 12px 14px;
    }
    .connect-box.highlight {
      border-color: var(--brand-border);
      background: rgba(107, 203, 139, 0.06);
    }
    .highlight .label { color: var(--brand); }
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
    .whitelist-note.warn { color: #f5cd79; }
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
      border-radius: 8px;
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
    .world-copy span:empty, body.locked .world-row > .actions { display: none; }
    .world-copy:has(span:not(:empty)) svg { display: none; }
    .world-copy span { color: var(--brand); font-size: 0.78rem; }
    button.primary {
      background: var(--brand);
      color: #0c1710;
      border-color: transparent;
    }
    button.primary:hover { background: #7dd89b; }
    button.badge.tunnel-toggle {
      min-width: 132px;
      justify-content: center;
      padding: 5px 11px;
      border-radius: 999px;
      font-size: 0.8rem;
      font-weight: 600;
      cursor: pointer;
      transition: background 0.15s ease, border-color 0.15s ease, color 0.15s ease;
    }
    button.badge.tunnel-toggle.online {
      background: var(--brand-dim);
      color: var(--brand);
      border-color: var(--brand-border);
    }
    button.badge.tunnel-toggle.warn {
      background: var(--warn-dim);
      color: #f5cd79;
      border-color: var(--warn-border);
    }
    .tunnel-label-hover { display: none; }
    button.badge.tunnel-toggle:hover:not(:disabled) .tunnel-label-idle,
    button.badge.tunnel-toggle:focus-visible:not(:disabled) .tunnel-label-idle {
      display: none;
    }
    button.badge.tunnel-toggle:hover:not(:disabled) .tunnel-label-hover,
    button.badge.tunnel-toggle:focus-visible:not(:disabled) .tunnel-label-hover {
      display: inline;
    }
    button.badge.tunnel-toggle.online:hover:not(:disabled),
    button.badge.tunnel-toggle.online:focus-visible:not(:disabled) {
      background: var(--warn-dim);
      color: #f5cd79;
      border-color: var(--warn-border);
    }
    button.badge.tunnel-toggle.paused:hover:not(:disabled),
    button.badge.tunnel-toggle.paused:focus-visible:not(:disabled) {
      background: var(--brand-dim);
      color: var(--brand);
      border-color: var(--brand-border);
    }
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
    .settings-grid {
      display: grid;
      grid-template-columns: repeat(3, minmax(0, 1fr));
      gap: 0 12px;
    }
    .settings-grid .stat {
      padding: 14px 0;
      border-top: 1px solid var(--border);
    }
    .settings-grid .value { font-size: 0.96rem; }
    @container (max-width: 354px) {
      .settings-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
    }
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
      grid-template-columns: repeat(auto-fill, minmax(170px, 1fr));
      gap: 10px;
    }
    .player-grid:empty {
      display: none;
    }
    .player {
      display: flex;
      align-items: center;
      gap: 10px;
      min-width: 0;
      padding: 8px 10px;
      border-radius: 10px;
      background: var(--surface-2);
      border: 1px solid var(--border);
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
      --size: 36px;
      flex: 0 0 var(--size);
      width: var(--size);
      height: var(--size);
      border-radius: 6px;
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
      background: radial-gradient(ellipse 105px 65px at 50% 45%, #eb7f3121, transparent);
    }
    .campfire { display: block; width: min(185px, 100%); margin: 0 auto; }
    .empty-state:not(.vacant) .campfire, #players-empty:empty { display: none; }
    .hint {
      margin: 10px 0 0;
      color: var(--muted);
      font-size: 0.84rem;
      line-height: 1.5;
    }
    .notice {
      background: var(--surface-2);
      border: 1px solid var(--border);
      border-radius: 10px;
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
      border-radius: 10px;
      padding: 12px 14px;
      font-size: 0.88rem;
    }
    .error-banner.visible { display: block; }
    .world-tools {
      margin-top: 16px;
      display: grid;
      gap: 10px;
    }
    .tool-tabs {
      display: inline-flex;
      gap: 4px;
      padding: 4px;
      background: var(--surface-2);
      border: 1px solid var(--border);
      border-radius: 10px;
      width: fit-content;
    }
    .tool-tab {
      background: transparent;
      border: 1px solid transparent;
      color: var(--muted);
      padding: 6px 12px;
      border-radius: 7px;
      font-size: 0.84rem;
      font-weight: 600;
    }
    .tool-tab:hover {
      background: rgba(255, 255, 255, 0.05);
      color: var(--text);
    }
    .tool-tab.active {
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
      border-radius: 10px;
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
      border-radius: 8px;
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
      border-radius: 6px;
      font-size: 0.8rem;
      font-weight: 600;
      cursor: pointer;
    }
    .field input[type="file"]::file-selector-button:hover {
      background: #2c302e;
    }
    .field input[type="text"]:focus,
    .field select:focus {
      outline: none;
      border-color: var(--brand-border);
      box-shadow: 0 0 0 2px var(--brand-dim);
    }
    .lock-box {
      display: flex;
      flex-direction: column;
      gap: 10px;
      border-top: 1px solid var(--border);
      padding-top: 18px;
      margin-top: 8px;
    }
    .lock-text .label { margin-bottom: 4px; }
    .lock-locked, .lock-unlocked {
      display: flex;
      align-items: center;
      justify-content: space-between;
      gap: 12px;
      flex-wrap: wrap;
    }
    .lock-box .lock-unlocked { display: none; }
    .lock-box.unlocked .lock-unlocked { display: flex; }
    .lock-box.unlocked .lock-locked { display: none; }
    .lock-text { flex: 1 1 264px; min-width: 0; }
    .lock-controls { min-width: 0; display: flex; gap: 8px; flex: 1 1 280px; }
    .lock-controls button { flex: none; }
    .lock-controls input[type="password"] {
      flex: 1 1 auto;
      min-width: 0;
      height: 38px;
      background: #171a18;
      color: var(--text);
      border: 1px solid var(--border-strong);
      border-radius: 8px;
      padding: 0 12px;
      font-size: 0.88rem;
    }
    .lock-controls input[type="password"]:focus {
      outline: none;
      border-color: var(--brand-border);
      box-shadow: 0 0 0 2px var(--brand-dim);
    }
    body.locked #world-import-form,
    body.locked button.danger,
    body.locked .admin-only { display: none; }
    .admin-locked-hint { display: none; }
    body.locked .admin-locked-hint { display: block; }
    .version-picker {
      display: flex;
      flex-direction: column;
      gap: 10px;
      padding-top: 14px;
      border-top: 1px solid var(--border);
    }
    .version-chips { display: flex; flex-wrap: wrap; gap: 8px; }
    .chip {
      max-width: 100%;
      display: inline-flex;
      align-items: center;
      gap: 6px;
      font-family: var(--mono);
      padding: 6px 12px;
      border-radius: 999px;
    }
    .chip.active {
      border-color: var(--brand-border);
      background: rgba(107, 203, 139, 0.12);
      color: var(--brand);
    }
    .chip.active::before {
      content: "";
      width: 6px;
      height: 6px;
      border-radius: 50%;
      background: var(--brand);
      flex: none;
    }
    .chip.choice:not(.active) {
      border-color: var(--warn);
      background: rgba(230, 180, 80, 0.16);
      color: #f7d382;
      box-shadow: 0 0 0 2px rgba(230, 180, 80, 0.24);
    }
    .chip.choice:not(.active):hover {
      background: rgba(230, 180, 80, 0.22);
    }
    body.locked .chip { cursor: pointer; }
    .startup-card { display: flex; flex-direction: column; gap: 12px; border-color: var(--warn-border); }
    .startup-card[hidden] { display: none; }
    .startup-card .progress-fill { transition: width 0.6s ease; }
    .startup-card .progress-fill.indeterminate {
      width: 35% !important;
      animation: startup-slide 1.4s ease-in-out infinite;
    }
    @keyframes startup-slide {
      0% { transform: translateX(-100%); }
      100% { transform: translateX(290%); }
    }
    .startup-steps {
      display: flex;
      flex-wrap: wrap;
      gap: 6px 18px;
      list-style: none;
      margin: 0;
      padding: 0;
      font-size: 0.82rem;
      color: var(--muted);
    }
    .startup-steps li::before { content: "○ "; }
    .startup-steps li.done { color: var(--brand); }
    .startup-steps li.done::before { content: "✓ "; }
    .startup-steps li.current { color: var(--text); font-weight: 600; }
    .startup-steps li.current::before { content: "● "; color: #f5cd79; }
    .startup-log {
      margin: 0;
      max-height: 180px;
      overflow: auto;
      background: #101211;
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 10px 12px;
      font-family: var(--mono);
      font-size: 0.74rem;
      line-height: 1.5;
      color: var(--muted);
      white-space: pre-wrap;
      word-break: break-word;
    }
    @media (prefers-reduced-motion: reduce) {
      .startup-card .progress-fill.indeterminate { animation: none; width: 100% !important; opacity: 0.5; }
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
    #worlds-card .card-head { margin-bottom: 4px; }
    .world-list { display: grid; }
    .world-row {
      display: flex;
      align-items: center;
      gap: 14px;
      flex-wrap: wrap;
      padding: 14px 0;
    }
    .world-row + .world-row { border-top: 1px solid var(--border); }
    @container (max-width: 440px) {
      .world-row { gap: 8px; }
      .world-row .world-meta { flex-basis: 135px; }
      .world-row .actions { margin-left: auto; }
    }
    .world-meta {
      display: flex;
      flex-direction: column;
      gap: 6px;
      min-width: 0;
      flex: 1 1 180px;
    }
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
      color: var(--muted);
      font-size: 0.8rem;
    }
    .tag {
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
      border-radius: 10px;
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
      border-radius: 10px;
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
  </style>
</head>
<body class="${bodyClass}">
  <main class="wrap">
    <header class="card hero-card" id="live-status-card">
      <div class="brand">
        <img id="server-icon" src="/favicon.svg" alt="">
        <div>
          <div class="server-title">
            <h1>Minecraft Java Server</h1>
            <span id="status-badge" class="badge ${initialBadgeClass}">
              <span class="dot"></span>
              <span id="status-text">${escapeHtml(initialBadgeText)}</span>
            </span>
          </div>
          <p id="motd" class="motd">${escapeHtml(initialMotd)}</p>
        </div>
      </div>
      ${config.eulaAccepted ? `
      <div class="stats-grid">
        <div>
          <div class="label">Players Online</div>
          <div id="stat-players" class="value">—</div>
        </div>
        <div>
          <div class="label">Detected Version</div>
          <div id="stat-version" class="value">${safeVersion}</div>
        </div>
        <div>
          <div class="label">Internal Ping</div>
          <div id="stat-latency" class="value">—</div>
        </div>
        <div>
          <div class="label">Last Checked</div>
          <div id="stat-checked" class="value">—</div>
        </div>
      </div>
      <button id="refresh-btn" type="button" aria-label="Refresh server status">
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <path d="M21 11a9 9 0 1 0-2 7M21 4v7h-7"/>
        </svg>
        <span>Refresh</span>
      </button>` : ""}
    </header>

    <div id="error-banner" class="error-banner" role="alert"></div>

    ${setupSectionHtml}

    ${config.eulaAccepted ? `<section class="card startup-card" id="startup-card" hidden>
      <div class="card-head">
        <div>
          <span class="eyebrow">Server Startup</span>
          <h2 id="startup-title" class="card-title">Starting Minecraft server…</h2>
        </div>
        <span id="startup-step" class="badge starting"></span>
      </div>
      <div class="progress-track"><div id="startup-fill" class="progress-fill"></div></div>
      <ol class="startup-steps" id="startup-steps">
        <li data-phase="preparing">Preparing</li>
        <li data-phase="downloading">Downloading</li>
        <li data-phase="starting">Starting</li>
        <li data-phase="world">Loading world</li>
      </ol>
      <p id="startup-detail" class="hint" style="margin:0;"></p>
      <div id="startup-error" class="inline-notice err"></div>
      <pre id="startup-log" class="startup-log" hidden></pre>
    </section>` : ""}

    <div class="dashboard-grid">
      <div class="connection-column">
        <section class="card${config.playitConfigured && config.eulaAccepted && playitPaused ? " tunnel-paused" : ""}" id="join-card">
          <div class="card-head">
            <div>
              <span class="eyebrow">Connections</span>
              <h2 class="card-title">Join Server</h2>
            </div>
            ${tunnelBadge}
          </div>
          <p class="hint">${config.eulaAccepted
            ? "In Java Edition, go to <strong>Multiplayer → Add Server</strong> and paste an address."
            : "Set <code>EULA=TRUE</code> in Pockets and restart before joining."}</p>
          ${localAddress}
          ${renderPlayitSection(config)}
        </section>
        <section class="card${noWorld ? " needs-world" : ""}" id="worlds-card">
          <div class="card-head">
            <div>
              <span class="eyebrow">Worlds</span>
              <h2 class="card-title">Worlds &amp; Import</h2>
            </div>
            <button id="worlds-refresh-btn" type="button" aria-label="Refresh worlds">Refresh</button>
          </div>
          <div id="no-world-banner" class="inline-notice warn${noWorld ? " visible" : ""}" role="alert" style="margin-bottom:12px;">${escapeHtml(noWorldBannerText)}</div>
          <div id="worlds-list" class="world-list">
            <div class="hint" style="margin:0;">Loading worlds...</div>
          </div>

          <div id="world-notice" class="inline-notice" role="status" style="margin-top:10px;"></div>

          ${lockBoxHtml}
          <div id="world-tools" class="world-tools admin-only">
            <div class="tool-tabs" role="tablist" aria-label="World tools">
              <button type="button" class="tool-tab active" data-world-tab="create" role="tab" aria-selected="true" aria-controls="world-create-form">New World</button>
              <button type="button" class="tool-tab" data-world-tab="import" role="tab" aria-selected="false" aria-controls="world-import-form">Import .zip</button>
            </div>

            <form id="world-create-form" class="import-form world-panel" role="tabpanel">
              <div class="label">Create New World on <span id="new-world-version">${escapeHtml(displayNewWorldVersion)}</span></div>
              <p class="hint">Generates a fresh world on the next restart. Existing worlds stay saved so you can switch back anytime.</p>
              <div class="form-row">
                <div class="field">
                  <label class="label" for="new-world-name">World Name</label>
                  <input id="new-world-name" type="text" placeholder="e.g. survival-2" maxlength="64" pattern="[A-Za-z0-9][A-Za-z0-9_-]{0,63}" required>
                </div>
                <div class="field">
                  <label class="label" for="new-world-type">World Type</label>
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
                  <label class="label" for="new-world-version-select">Minecraft Version</label>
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
                <button id="world-create-btn" class="primary" type="submit">${versionState.canRestart ? "Create &amp; Restart" : "Create World"}</button>
              </div>
            </form>

            <form id="world-import-form" class="import-form world-panel" role="tabpanel" hidden>
              <div class="label">Import Existing World (.zip)</div>
              <p class="hint">After importing, click <strong>Switch</strong> on the world above to play it right away.</p>
              <div id="world-drop-zone" class="drop-zone">
                <div class="form-row">
                  <div class="field">
                    <label class="label" for="world-file">World ZIP Archive</label>
                    <input id="world-file" type="file" accept=".zip,application/zip" required>
                  </div>
                  <div class="field">
                    <label class="label" for="world-name">World Name</label>
                    <input id="world-name" type="text" placeholder="e.g. castle-world" maxlength="64" pattern="[A-Za-z0-9][A-Za-z0-9_-]{0,63}" required>
                  </div>
                </div>
                <p class="hint" style="margin-top:8px;">
                  On Windows, zip your world folder from <code>%appdata%\\.minecraft\\saves</code> and drop or choose the <code>.zip</code> here.
                  Bedrock worlds must be converted to Java at <a href="https://chunker.app" target="_blank" rel="noopener noreferrer">chunker.app</a> first.
                </p>
              </div>

              <div id="upload-progress-wrap" class="progress-wrap">
                <div id="upload-progress-label" class="world-sub">Uploading...</div>
                <div class="progress-track"><div id="upload-progress-fill" class="progress-fill"></div></div>
              </div>

              <div class="actions">
                <button id="world-import-btn" class="primary" type="submit">Import World</button>
              </div>
            </form>
          </div>
        </section>
      </div>
      <div class="server-column">
        ${playersSectionHtml}
        <section class="card" id="server-settings-card">
          <div class="card-head">
            <div>
              <span class="eyebrow">Configuration</span>
              <h2 class="card-title">Server Settings</h2>
            </div>
          </div>
          <div class="settings-grid">
            <div class="stat">
              <div class="label">Server Type</div>
              <div class="value">${safeType}</div>
            </div>
            <div class="stat">
              <div class="label">Target Version</div>
              <div id="settings-version" class="value">${escapeHtml(selectedVersion)}</div>
            </div>
            <div class="stat">
              <div class="label">Active World</div>
              <div id="settings-level" class="value">${escapeHtml(selectedLevel)}</div>
            </div>
            <div class="stat">
              <div class="label">JVM Memory</div>
              <div class="value">${safeMemory}</div>
            </div>
            <div class="stat">
              <div class="label">Game Mode</div>
              <div class="value">${safeMode}</div>
            </div>
            <div class="stat">
              <div class="label">Difficulty</div>
              <div class="value">${safeDifficulty}</div>
            </div>
            <div class="stat">
              <div class="label">Max Players</div>
              <div class="value">${safeMaxPlayers}</div>
            </div>
            <div class="stat">
              <div class="label">Operators</div>
              <div class="value">${escapeHtml(opsLabel)}</div>
            </div>
            <div class="stat">
              <div class="label">Whitelist</div>
              <div class="value">${escapeHtml(whitelistLabel)}</div>
            </div>
          </div>
          ${versionPickerHtml}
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

  <script>
    (function () {
      var EULA_ACCEPTED = ${config.eulaAccepted ? "true" : "false"};
      var banner = document.getElementById("error-banner");
      var addrEl = document.getElementById("server-address");
      var copyBtn = document.getElementById("copy-btn");
      var refreshBtn = document.getElementById("refresh-btn");
      var badge = document.getElementById("status-badge");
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
      var skinStates = {};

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

      if (addrEl && window.location && window.location.host) {
        addrEl.textContent = window.location.host;
      }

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

      bindCopyButton(copyBtn, addrEl);
      bindCopyButton(document.getElementById("copy-playit-btn"), document.getElementById("playit-address"));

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

      function renderPlayers(sample, online, max) {
        if (!playersList) return;
        var players = (Array.isArray(sample) ? sample : []).map(function (p) {
          return typeof p === "string" ? { name: p, id: null } : p;
        }).filter(function (p) {
          return p && typeof p.name === "string";
        });
        var total = typeof online === "number" ? online : players.length;

        if (playersCount) {
          playersCount.textContent = String(total) + " / " + String(max || "—");
          playersCount.className = total > 0 ? "badge online" : "badge neutral";
        }

        playersList.textContent = "";
        players.forEach(function (p) {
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
          var name = document.createElement("span");
          name.className = "player-name";
          name.textContent = p.name;
          row.appendChild(avatar);
          row.appendChild(name);
          playersList.appendChild(row);
        });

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
      }

      function renderPlayersOffline(message, max) {
        if (playersList) playersList.textContent = "";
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
            btn.textContent = defaultLabel;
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
      var worldsRefreshBtn = document.getElementById("worlds-refresh-btn");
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
      var progressWrap = document.getElementById("upload-progress-wrap");
      var progressLabel = document.getElementById("upload-progress-label");
      var progressFill = document.getElementById("upload-progress-fill");
      var worldNotice = document.getElementById("world-notice");

      var nameAutoFilled = true;
      var uploading = false;
      var creatingWorld = false;

      if (worldToolTabs && worldToolTabs.length) {
        for (var t = 0; t < worldToolTabs.length; t++) {
          (function (tab) {
            tab.addEventListener("click", function () {
              var mode = tab.getAttribute("data-world-tab");
              for (var j = 0; j < worldToolTabs.length; j++) {
                var active = worldToolTabs[j] === tab;
                worldToolTabs[j].classList.toggle("active", active);
                worldToolTabs[j].setAttribute("aria-selected", active ? "true" : "false");
              }
              if (createForm) createForm.hidden = mode !== "create";
              if (importForm) importForm.hidden = mode !== "import";
            });
          })(worldToolTabs[t]);
        }
      }

      function setInlineNotice(el, kind, message) {
        if (!el) return;
        if (!message) {
          el.textContent = "";
          el.className = "inline-notice";
          return;
        }
        el.textContent = message;
        el.className = "inline-notice visible " + (kind === "ok" ? "ok" : kind === "warn" ? "warn" : "err");
      }

      var worldsCard = document.getElementById("worlds-card");
      var noWorldBanner = document.getElementById("no-world-banner");
      var joinCard = document.getElementById("join-card");
      var tunnelToggleBtn = document.getElementById("tunnel-toggle-btn");
      var newWorldVersionEl = document.getElementById("new-world-version");
      var newWorldVersionSelect = document.getElementById("new-world-version-select");
      var versionChips = document.getElementById("version-chips");
      var versionApplyBtn = document.getElementById("version-apply-btn");
      var versionNotice = document.getElementById("version-notice");
      var versionStatus = document.getElementById("version-status");
      var settingsVersion = document.getElementById("settings-version");
      var settingsLevel = document.getElementById("settings-level");
      var versionChoice = null;
      var pendingSwitch = null;
      var activeWorldInfo = null;
      var lastDetectedMcVersion = "";
      var currentNoWorld = ${noWorld ? "true" : "false"};

      function setNoWorldUi(vState) {
        var paused = Boolean(vState && vState.noWorld);
        currentNoWorld = paused;
        if (worldsCard) worldsCard.classList.toggle("needs-world", paused);
        if (settingsLevel && paused) settingsLevel.textContent = "None";
        if (!noWorldBanner) return;
        if (!paused) {
          setInlineNotice(noWorldBanner, "", "");
          return;
        }
        var targetVer = (vState && (vState.selectedVersion || vState.selected)) || "the selected version";
        var reason = vState && vState.noWorldReason;
        var msg =
          reason && reason.previousWorld
            ? "Select a world for Minecraft " +
              targetVer +
              ': "' +
              reason.previousWorld +
              '" (' +
              (reason.previousWorldVersion || "newer") +
              ") is newer than " +
              targetVer +
              ", so the server paused to protect it. Click Switch on a compatible world below or create a new world on " +
              targetVer +
              " to start."
            : "Server paused on Minecraft " +
              targetVer +
              " with no world selected. Click Switch on a compatible world below or create a new world to start.";
        setInlineNotice(noWorldBanner, "warn", msg);
      }

      function syncNewWorldVersionLabel(vState) {
        var chosen = newWorldVersionSelect ? newWorldVersionSelect.value : "";
        var target = chosen || (vState && vState.selectedVersion) || "";
        if (newWorldVersionSelect && lastDetectedMcVersion) {
          var opts = newWorldVersionSelect.options;
          for (var i = 0; i < opts.length; i++) {
            var val = opts[i].value;
            if (/^(latest|snapshot)$/i.test(val)) {
              opts[i].textContent =
                val !== lastDetectedMcVersion ? lastDetectedMcVersion + " (" + val + ")" : val;
            }
          }
        }
        if (newWorldVersionEl && target) {
          var useDetected =
            /^(latest|snapshot)$/i.test(target) &&
            lastDetectedMcVersion &&
            (!vState || !vState.selected || vState.selected === target);
          newWorldVersionEl.textContent = useDetected ? lastDetectedMcVersion : target;
        }
      }

      if (newWorldVersionSelect) {
        newWorldVersionSelect.addEventListener("change", function () {
          syncNewWorldVersionLabel(null);
        });
      }

      function parseSimpleRelease(raw) {
        var s = String(raw || "").trim();
        if (!s || /^latest$/i.test(s) || /^snapshot$/i.test(s)) return null;
        if (/(?:^|\\b)\\d{2}w\\d{2}[a-z]\\b/i.test(s) || /-(?:pre|rc|alpha|beta|snapshot)/i.test(s)) return null;
        var m = s.match(/(?:^|[^0-9.])(\\d{1,3})\\.(\\d{1,3})(?:\\.(\\d{1,3}))?(?:$|[^0-9.])/);
        return m ? [Number(m[1]), Number(m[2]), m[3] ? Number(m[3]) : 0] : null;
      }

      function compareSimpleVersions(worldVer, targetVer) {
        var a = parseSimpleRelease(worldVer);
        var b = parseSimpleRelease(targetVer);
        if (!a || !b) return "unknown";
        for (var i = 0; i < 3; i++) {
          if (a[i] > b[i]) return "newer";
          if (a[i] < b[i]) return "older";
        }
        return "match";
      }

      function renderVersionStatus(vState, isRestarting) {
        if (!versionStatus || !vState) return;
        var selVer = vState.selectedVersion || vState.selected || "";
        if (vState.noWorld) {
          versionStatus.textContent = "";
          versionStatus.appendChild(document.createTextNode("Paused on "));
          var ps = document.createElement("strong");
          ps.textContent = selVer;
          versionStatus.appendChild(ps);
          versionStatus.appendChild(document.createTextNode(" — no world selected."));
          return;
        }
        if (isRestarting) {
          versionStatus.textContent = "Restarting on " + selVer + "...";
          return;
        }
        var pending = vState.running && vState.running !== vState.selected;
        versionStatus.textContent = "";
        if (pending) {
          versionStatus.appendChild(document.createTextNode("Selected "));
          var s1 = document.createElement("strong");
          s1.textContent = selVer;
          versionStatus.appendChild(s1);
          versionStatus.appendChild(document.createTextNode("; the server is still running "));
          var s2 = document.createElement("strong");
          s2.textContent = vState.running;
          versionStatus.appendChild(s2);
          versionStatus.appendChild(document.createTextNode(" until it restarts."));
          return;
        }
        versionStatus.appendChild(document.createTextNode("Running "));
        var strong = document.createElement("strong");
        strong.textContent = selVer;
        versionStatus.appendChild(strong);
        versionStatus.appendChild(document.createTextNode("."));
      }

      function currentSelectedVersion() {
        var active = versionChips ? versionChips.querySelector(".chip.active") : null;
        return active ? active.getAttribute("data-version") : null;
      }

      var versionApplyDefaultLabel = versionApplyBtn ? versionApplyBtn.textContent : "";
      var versionApplyCanRestart = versionApplyDefaultLabel.indexOf("Restart") !== -1;

      function markVersionChoice(v) {
        var activeId = currentSelectedVersion();
        var next = v && v !== activeId ? v : null;
        versionChoice = next;
        if (!versionChips) return;
        var chips = versionChips.querySelectorAll(".chip");
        for (var i = 0; i < chips.length; i++) {
          chips[i].classList.toggle("choice", Boolean(next) && chips[i].getAttribute("data-version") === next);
        }
        if (versionApplyBtn) {
          versionApplyBtn.disabled = !next;
          if (next) {
            versionApplyBtn.textContent = versionApplyCanRestart
              ? "Switch to " + next + " & Restart"
              : "Save " + next;
          } else {
            versionApplyBtn.textContent = versionApplyDefaultLabel || "Switch & Restart";
          }
        }
      }

      function markVersionSelected(v, mcVersion, level) {
        if (versionChips) {
          var chips = versionChips.querySelectorAll(".chip");
          for (var i = 0; i < chips.length; i++) {
            var on = chips[i].getAttribute("data-version") === v;
            chips[i].classList.toggle("active", on);
            chips[i].setAttribute("aria-pressed", on ? "true" : "false");
          }
        }
        if (settingsVersion) settingsVersion.textContent = mcVersion || v;
        if (newWorldVersionSelect && v) newWorldVersionSelect.value = v;
        if (newWorldVersionEl) newWorldVersionEl.textContent = mcVersion || v;
        if (settingsLevel) settingsLevel.textContent = level || (currentNoWorld ? "None" : settingsLevel.textContent);
        markVersionChoice(null);
      }

      function setTunnelPaused(paused) {
        if (!tunnelToggleBtn) return;
        var isPaused = Boolean(paused);
        tunnelToggleBtn.setAttribute("data-paused", isPaused ? "true" : "false");
        tunnelToggleBtn.setAttribute("aria-pressed", isPaused ? "true" : "false");
        tunnelToggleBtn.setAttribute("title", isPaused ? "Click to resume playit.gg tunnel" : "Click to pause playit.gg tunnel");
        tunnelToggleBtn.className = "badge " + (isPaused ? "warn paused" : "online") + " tunnel-toggle";
        var idleEl = tunnelToggleBtn.querySelector(".tunnel-label-idle");
        var hoverEl = tunnelToggleBtn.querySelector(".tunnel-label-hover");
        if (idleEl) idleEl.textContent = isPaused ? "Tunnel Paused" : "Tunnel Enabled";
        if (hoverEl) hoverEl.textContent = isPaused ? "Resume Tunnel" : "Pause Tunnel";
        if (joinCard) joinCard.classList.toggle("tunnel-paused", isPaused);
      }

      if (tunnelToggleBtn) {
        tunnelToggleBtn.addEventListener("click", function () {
          if (document.body.classList.contains("locked")) {
            flashLock("Enter the dashboard password to pause or resume the tunnel.");
            return;
          }
          var nextPaused = tunnelToggleBtn.getAttribute("data-paused") !== "true";
          tunnelToggleBtn.disabled = true;
          fetch("/api/playit", {
            method: "POST",
            headers: { "Content-Type": "application/json", Accept: "application/json" },
            body: JSON.stringify({ paused: nextPaused }),
          })
            .then(function (res) {
              handleLockedResponse(res.status);
              return res.json().then(function (body) {
                if (!res.ok) throw new Error((body && body.error) || "HTTP " + res.status);
                return body;
              });
            })
            .then(function (body) {
              setTunnelPaused(body.paused);
            })
            .catch(function (err) {
              showError("Unable to update playit.gg tunnel: " + (err && err.message ? err.message : "network error"));
            })
            .then(function () {
              tunnelToggleBtn.disabled = false;
            });
        });
      }

      if (versionChips) {
        versionChips.addEventListener("click", function (e) {
          var chip = e.target && e.target.closest ? e.target.closest(".chip") : null;
          if (!chip) return;
          if (document.body.classList.contains("locked")) {
            flashLock("Enter the dashboard password to switch versions.");
            return;
          }
          var clicked = chip.getAttribute("data-version");
          markVersionChoice(clicked === versionChoice ? null : clicked);
        });
      }

      if (versionApplyBtn) {
        versionApplyBtn.addEventListener("click", function () {
          var v = versionChoice;
          if (!v) return;
          var nl = String.fromCharCode(10);
          var activeName = (activeWorldInfo && activeWorldInfo.name) || (settingsLevel && settingsLevel.textContent) || "world";
          var activeMcVer = activeWorldInfo && activeWorldInfo.mcVersion;
          var confirmMsg;
          if (activeMcVer && compareSimpleVersions(activeMcVer, v) === "newer") {
            confirmMsg =
              "Switch to Minecraft " +
              v +
              "?" +
              nl +
              nl +
              'The active world "' +
              activeName +
              '" (' +
              activeMcVer +
              ") is newer than " +
              v +
              ", so the server will pause with no world selected until you pick a compatible world or create a new one on " +
              v +
              "." +
              nl +
              nl +
              'Players will be disconnected while "' +
              activeName +
              '" saves.';
          } else if (currentNoWorld) {
            confirmMsg = "Switch target version to Minecraft " + v + "?";
          } else {
            confirmMsg =
              "Switch the server to Minecraft " +
              v +
              ' (world "' +
              activeName +
              '")?' +
              nl +
              nl +
              "Players will be disconnected while the server restarts.";
          }
          if (!window.confirm(confirmMsg)) return;
          versionApplyBtn.disabled = true;
          setInlineNotice(versionNotice, "", "");
          fetch("/api/version", {
            method: "POST",
            headers: { "Content-Type": "application/json", Accept: "application/json" },
            body: JSON.stringify({ version: v }),
          })
            .then(function (res) {
              handleLockedResponse(res.status);
              return res.json().then(function (body) {
                if (!res.ok) throw new Error((body && body.error) || "HTTP " + res.status);
                return body;
              });
            })
            .then(function (body) {
              setNoWorldUi(body);
              markVersionSelected(body.selected, body.selectedVersion, body.noWorld ? "None" : body.selectedLevel);
              syncNewWorldVersionLabel(body);
              renderVersionStatus(body, Boolean(body.restarting && !body.noWorld));
              setInlineNotice(versionNotice, body.noWorld ? "warn" : body.restarting ? "ok" : "warn", body.message || "Saved.");
              loadWorlds();
              if (body.noWorld) {
                pendingSwitch = null;
                if (badge) badge.className = "badge warn";
                if (statusText) statusText.textContent = "Select a World";
                if (motdEl) {
                  motdEl.textContent =
                    "Server paused on Minecraft " +
                    body.selectedVersion +
                    " — select a compatible world or create a new one below to start.";
                }
                if (worldsCard && worldsCard.scrollIntoView) {
                  worldsCard.scrollIntoView({ behavior: "smooth", block: "start" });
                }
              } else if (body.restarting) {
                pendingSwitch = { id: body.selected, level: body.selectedLevel, sawOffline: false };
                if (typeof window.__startFastPolling === "function") {
                  window.__startFastPolling(900);
                  var sc = document.getElementById("startup-card");
                  if (sc && sc.scrollIntoView) sc.scrollIntoView({ behavior: "smooth", block: "start" });
                }
              }
            })
            .catch(function (err) {
              markVersionChoice(v);
              setInlineNotice(versionNotice, "err", err && err.message ? err.message : "Could not switch version.");
            });
        });
      }
      var adminLock = document.getElementById("admin-lock");
      var adminUnlockForm = document.getElementById("admin-unlock-form");
      var adminPassword = document.getElementById("admin-password");
      var adminUnlockBtn = document.getElementById("admin-unlock-btn");
      var adminLockBtn = document.getElementById("admin-lock-btn");
      var adminNotice = document.getElementById("admin-notice");

      function flashLock(message) {
        if (!adminLock) return;
        var targets = [adminLock];
        if (adminPassword) targets.push(adminPassword);
        targets.forEach(function (el) {
          el.classList.remove("flash");
          void el.offsetWidth;
          el.classList.add("flash");
        });
        if (adminLock.scrollIntoView) adminLock.scrollIntoView({ behavior: "smooth", block: "center" });
        if (adminPassword) {
          setTimeout(function () {
            try {
              adminPassword.focus({ preventScroll: true });
            } catch (_err) {
              adminPassword.focus();
            }
          }, 350);
        }
        if (message) setInlineNotice(adminNotice, "warn", message);
        setTimeout(function () {
          targets.forEach(function (el) {
            el.classList.remove("flash");
          });
        }, 1800);
      }

      function setUnlocked(unlocked) {
        document.body.classList.toggle("locked", !unlocked);
        if (adminLock) adminLock.classList.toggle("unlocked", !!unlocked);
      }

      function handleLockedResponse(status) {
        if (status === 401) {
          setUnlocked(false);
          setInlineNotice(adminNotice, "warn", "Your session expired. Enter the dashboard password again.");
        }
      }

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
              if (adminPassword) adminPassword.value = "";
              setUnlocked(true);
              loadWorlds();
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

      function renderWorlds(data) {
        if (!worldsListEl) return;
        worldsListEl.textContent = "";
        var worlds = data && Array.isArray(data.worlds) ? data.worlds : [];
        var activeLevel = (data && data.activeLevel) || "";
        var selectedLevel = (data && data.selectedLevel) || activeLevel;
        var selectedVersion = (data && data.selectedVersion) || "";
        var selectedVersionId = (data && data.selectedVersionId) || "";
        var serverVersion = (data && data.serverVersion) || selectedVersion || "";
        var activeWorldObj = worlds.find(function (item) {
          return item.active;
        }) || null;
        activeWorldInfo = activeWorldObj
          ? { name: activeWorldObj.name, mcVersion: activeWorldObj.mcVersion || null }
          : activeLevel
            ? { name: activeLevel, mcVersion: null }
            : null;
        var hasPendingNewWorld = Boolean(
          selectedLevel &&
            selectedLevel !== activeLevel &&
            !worlds.some(function (item) {
              return item.name === selectedLevel;
            })
        );

        if (worlds.length === 0 && !hasPendingNewWorld) {
          var empty = document.createElement("div");
          empty.className = "hint";
          empty.style.margin = "0";
          empty.textContent = "No worlds yet. Start the server or unlock to create or import a world.";
          worldsListEl.appendChild(empty);
          return;
        }

        if (hasPendingNewWorld) {
          var pendingRow = document.createElement("div");
          pendingRow.className = "world-row";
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
          pendingRow.appendChild(pendingMeta);
          worldsListEl.appendChild(pendingRow);
        }

        worlds.forEach(function (w) {
          var row = document.createElement("div");
          row.className = "world-row";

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
            activeTag.textContent = "Active";
            nameLine.appendChild(activeTag);
          } else if (w.selected) {
            var nextTag = document.createElement("span");
            nextTag.className = "tag pending";
            nextTag.textContent = "Next";
            nameLine.appendChild(nextTag);
          }
          if (w.mcVersion) {
            var verTag = document.createElement("span");
            var isNewerMismatch = !w.active && w.versionRelation === "newer" && !w.matchingVersionId;
            verTag.className = "tag version" + (isNewerMismatch ? " warn" : "");
            verTag.textContent = w.mcVersion;
            if (isNewerMismatch) {
              verTag.title =
                "World version " +
                w.mcVersion +
                " is newer than server (" +
                (serverVersion || "current") +
                ") — downgrading can corrupt chunks";
            } else if (!w.active && w.versionRelation === "older" && serverVersion) {
              verTag.title =
                "Minecraft " +
                w.mcVersion +
                " (older than server " +
                serverVersion +
                "; loading will upgrade in place)";
            } else {
              verTag.title = "Minecraft " + w.mcVersion;
            }
            nameLine.appendChild(verTag);
          }
          if (w.hasNether) {
            var netherTag = document.createElement("span");
            netherTag.className = "tag";
            netherTag.textContent = "Nether";
            nameLine.appendChild(netherTag);
          }
          if (w.hasEnd) {
            var endTag = document.createElement("span");
            endTag.className = "tag";
            endTag.textContent = "End";
            nameLine.appendChild(endTag);
          }

          var sub = document.createElement("div");
          sub.className = "world-sub";
          var parts = [];
          if (typeof w.regionFiles === "number") {
            parts.push(String(w.regionFiles) + (w.regionFiles === 1 ? " region file" : " region files"));
          }
          if (w.updatedAt) {
            parts.push("Updated " + new Date(w.updatedAt).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" }));
          }
          sub.textContent = parts.join(" • ");

          meta.appendChild(nameLine);
          meta.appendChild(sub);
          row.appendChild(meta);

          var rowActions = document.createElement("div");
          rowActions.className = "actions";

          var copyLevelBtn = document.createElement("button");
          copyLevelBtn.type = "button";
          copyLevelBtn.title = "Copy world name";
          copyLevelBtn.setAttribute("aria-label", "Copy world name " + w.name);
          copyLevelBtn.className = "icon-btn world-copy";
          copyLevelBtn.appendChild(copyBtn.querySelector("svg").cloneNode(true));
          var feedback = document.createElement("span");
          feedback.setAttribute("aria-live", "polite");
          copyLevelBtn.appendChild(feedback);
          copyLevelBtn.addEventListener("click", function () {
            copyTextValue(w.name, feedback, "");
          });
          nameSpan.after(copyLevelBtn);

          if (!w.active) {
            var switchBtn = document.createElement("button");
            switchBtn.type = "button";
            switchBtn.className = "admin-only";
            switchBtn.textContent = w.selected ? "Queued" : "Switch";
            switchBtn.disabled = Boolean(w.selected);
            switchBtn.addEventListener("click", function () {
              var nl = String.fromCharCode(10);
              var switchToVersionId =
                w.matchingVersionId && selectedVersionId && w.matchingVersionId !== selectedVersionId
                  ? w.matchingVersionId
                  : "";
              var confirmMsg;
              if (switchToVersionId) {
                confirmMsg =
                  'Switch to world "' +
                  w.name +
                  '" on Minecraft ' +
                  (w.matchingVersion || w.mcVersion) +
                  "?" +
                  nl +
                  nl +
                  "This world was saved on " +
                  w.mcVersion +
                  ", which is in your VERSION list. The server will switch to " +
                  (w.matchingVersion || w.mcVersion) +
                  " and restart." +
                  nl +
                  nl +
                  'Players will be disconnected while it restarts. Your current world "' +
                  (activeLevel || "world") +
                  '" stays saved.';
              } else if (w.versionRelation === "newer" && w.mcVersion) {
                confirmMsg =
                  'Warning: "' +
                  w.name +
                  '" was last played on Minecraft ' +
                  w.mcVersion +
                  ", which is newer than the active server (" +
                  (serverVersion || "current") +
                  "). Loading a newer world on an older server can corrupt or reset chunks." +
                  nl +
                  nl +
                  "To play it safely, add " +
                  w.mcVersion +
                  " (or latest) to VERSION in Pockets Runtime variables first." +
                  nl +
                  nl +
                  "Switch anyway?";
              } else if (currentNoWorld) {
                confirmMsg =
                  'Start the server on world "' +
                  w.name +
                  '" (Minecraft ' +
                  (serverVersion || selectedVersion || "selected version") +
                  ")?";
                if (w.versionRelation === "older" && w.mcVersion && serverVersion) {
                  confirmMsg +=
                    nl +
                    nl +
                    "Note: This world is from Minecraft " +
                    w.mcVersion +
                    ". Loading it on " +
                    serverVersion +
                    " will upgrade the world in place (one-way).";
                }
              } else {
                confirmMsg =
                  'Switch active world to "' +
                  w.name +
                  '"?' +
                  nl +
                  nl +
                  'Players will be disconnected while the server restarts. Your current world "' +
                  (activeLevel || "world") +
                  '" stays saved.';
                if (w.versionRelation === "older" && w.mcVersion && serverVersion) {
                  confirmMsg +=
                    nl +
                    nl +
                    "Note: This world is from Minecraft " +
                    w.mcVersion +
                    ". Loading it on " +
                    serverVersion +
                    " will upgrade the world in place (one-way).";
                } else if (versionChips && selectedVersion && !w.mcVersion) {
                  confirmMsg +=
                    nl +
                    nl +
                    "The server will load this world on Minecraft " +
                    selectedVersion +
                    " — make sure it is compatible with that version.";
                }
              }
              if (!window.confirm(confirmMsg)) return;
              switchBtn.disabled = true;
              setInlineNotice(worldNotice, "", "");
              var payload = switchToVersionId ? { name: w.name, version: switchToVersionId } : { name: w.name };
              fetch("/api/worlds/select", {
                method: "POST",
                headers: { "Content-Type": "application/json", Accept: "application/json" },
                body: JSON.stringify(payload),
              })
                .then(function (res) {
                  handleLockedResponse(res.status);
                  return res.json().then(function (body) {
                    if (!res.ok) throw new Error((body && body.error) || "HTTP " + res.status);
                    return body;
                  });
                })
                .then(function (body) {
                  var v = body && body.version;
                  if (v) {
                    setNoWorldUi(v);
                    if (switchToVersionId || v.selected !== currentSelectedVersion()) {
                      markVersionSelected(v.selected, v.selectedVersion, v.selectedLevel);
                    } else if (settingsLevel && v.selectedLevel) {
                      settingsLevel.textContent = v.selectedLevel;
                    }
                    renderVersionStatus(v, Boolean(body.restarting));
                  }
                  if (body.restarting && v) {
                    pendingSwitch = { id: v.selected, level: v.selectedLevel, sawOffline: false };
                    if (typeof window.__startFastPolling === "function") {
                      window.__startFastPolling(900);
                      var sc = document.getElementById("startup-card");
                      if (sc && sc.scrollIntoView) sc.scrollIntoView({ behavior: "smooth", block: "start" });
                    }
                  }
                  setInlineNotice(worldNotice, body.restarting ? "ok" : "warn", body.message || "Saved.");
                  loadWorlds();
                })
                .catch(function (err) {
                  switchBtn.disabled = false;
                  setInlineNotice(worldNotice, "err", "Failed to switch world: " + (err && err.message ? err.message : "unknown error"));
                });
            });
            rowActions.appendChild(switchBtn);

            var delBtn = document.createElement("button");
            delBtn.type = "button";
            delBtn.className = "danger admin-only";
            delBtn.textContent = "Delete";
            delBtn.disabled = Boolean(w.selected);
            delBtn.addEventListener("click", function () {
              if (!window.confirm('Delete inactive world "' + w.name + '"? This cannot be undone.')) {
                return;
              }
              delBtn.disabled = true;
              fetch("/api/worlds/" + encodeURIComponent(w.name), { method: "DELETE" })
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

          if (rowActions.childElementCount) row.appendChild(rowActions);
          worldsListEl.appendChild(row);
        });
      }

      function loadWorlds() {
        fetch("/api/worlds", { headers: { Accept: "application/json" } })
          .then(function (res) {
            if (!res.ok) throw new Error("HTTP " + res.status);
            return res.json();
          })
          .then(function (data) {
            renderWorlds(data);
            if (data && data.canImport === false) {
              if (importBtn) importBtn.disabled = true;
              if (createBtn) createBtn.disabled = true;
              setInlineNotice(worldNotice, "err", "World data directory is not writable from the web container.");
            }
          })
          .catch(function (err) {
            if (worldsListEl) {
              worldsListEl.textContent = "Unable to list worlds: " + (err && err.message ? err.message : "network error");
            }
          });
      }

      if (createForm) {
        createForm.addEventListener("submit", function (e) {
          e.preventDefault();
          if (creatingWorld) return;
          var worldName = newWorldNameInput ? newWorldNameInput.value.trim() : "";
          var levelType = newWorldTypeSelect ? newWorldTypeSelect.value : "DEFAULT";
          var seed = newWorldSeedInput ? newWorldSeedInput.value.trim() : "";
          var chosenVersion = newWorldVersionSelect ? newWorldVersionSelect.value : "";
          var displayVer = (newWorldVersionEl && newWorldVersionEl.textContent) || chosenVersion || "the active version";

          if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(worldName)) {
            setInlineNotice(
              worldNotice,
              "err",
              "World name must start with a letter or number and use only letters, numbers, hyphens, or underscores."
            );
            return;
          }

          var nl = String.fromCharCode(10);
          var confirmMsg =
            'Create new world "' +
            worldName +
            '" on Minecraft ' +
            displayVer +
            (currentNoWorld ? " and start the server?" : " and restart the server?") +
            nl +
            nl +
            (currentNoWorld
              ? "Your existing worlds stay saved so you can switch back anytime."
              : "Players will be disconnected while the server saves and generates the new world. Your existing worlds stay saved.");
          if (!window.confirm(confirmMsg)) return;

          creatingWorld = true;
          if (createBtn) createBtn.disabled = true;
          setInlineNotice(worldNotice, "", "");

          var createPayload = { name: worldName, levelType: levelType, seed: seed };
          if (chosenVersion) createPayload.version = chosenVersion;

          fetch("/api/worlds", {
            method: "POST",
            headers: { "Content-Type": "application/json", Accept: "application/json" },
            body: JSON.stringify(createPayload),
          })
            .then(function (res) {
              handleLockedResponse(res.status);
              return res.json().then(function (body) {
                if (!res.ok) throw new Error((body && body.error) || "HTTP " + res.status);
                return body;
              });
            })
            .then(function (body) {
              if (newWorldNameInput) newWorldNameInput.value = "";
              if (newWorldSeedInput) newWorldSeedInput.value = "";
              if (newWorldTypeSelect) newWorldTypeSelect.value = "DEFAULT";
              var v = body && body.version;
              if (v) {
                setNoWorldUi(v);
                markVersionSelected(v.selected, v.selectedVersion, v.selectedLevel);
                renderVersionStatus(v, Boolean(body.restarting));
              }
              if (body.restarting && v) {
                pendingSwitch = { id: v.selected, level: v.selectedLevel, sawOffline: false };
                if (typeof window.__startFastPolling === "function") {
                  window.__startFastPolling(900);
                  var sc = document.getElementById("startup-card");
                  if (sc && sc.scrollIntoView) sc.scrollIntoView({ behavior: "smooth", block: "start" });
                }
              }
              setInlineNotice(worldNotice, body.restarting ? "ok" : "warn", body.message || "World queued.");
              loadWorlds();
            })
            .catch(function (err) {
              setInlineNotice(worldNotice, "err", err && err.message ? err.message : "Could not create world.");
            })
            .then(function () {
              creatingWorld = false;
              if (createBtn) createBtn.disabled = false;
            });
        });
      }

      if (nameInput) {
        nameInput.addEventListener("input", function () {
          nameAutoFilled = nameInput.value.trim() === "";
        });
      }

      if (fileInput) {
        fileInput.addEventListener("change", function () {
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
          var files = e.dataTransfer && e.dataTransfer.files;
          if (!files || !files.length) return;
          try {
            fileInput.files = files;
          } catch (_ignore) {
            // Some browsers disallow assigning fileInput.files
          }
          if (nameInput && (nameAutoFilled || !nameInput.value.trim())) {
            nameInput.value = slugifyFilename(files[0].name);
            nameAutoFilled = true;
          }
        });
      }

      if (importForm) {
        importForm.addEventListener("submit", function (e) {
          e.preventDefault();
          if (uploading) return;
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

          uploading = true;
          if (importBtn) importBtn.disabled = true;
          setInlineNotice(worldNotice, "", "");
          if (progressWrap) progressWrap.classList.add("visible");
          if (progressFill) progressFill.style.width = "0%";
          if (progressLabel) progressLabel.textContent = "Uploading " + file.name + " (" + formatBytes(file.size) + ")...";

          var xhr = new XMLHttpRequest();
          xhr.open("POST", "/api/worlds/import?name=" + encodeURIComponent(worldName), true);
          xhr.setRequestHeader("Content-Type", "application/zip");

          xhr.upload.onprogress = function (ev) {
            if (ev.lengthComputable && ev.total > 0) {
              var pct = Math.min(100, Math.round((ev.loaded / ev.total) * 100));
              if (progressFill) progressFill.style.width = pct + "%";
              if (progressLabel) {
                progressLabel.textContent =
                  pct >= 100
                    ? "Upload complete. Extracting and verifying level.dat..."
                    : "Uploading... " + pct + "% (" + formatBytes(ev.loaded) + " / " + formatBytes(ev.total) + ")";
              }
            }
          };

          xhr.onload = function () {
            uploading = false;
            if (importBtn) importBtn.disabled = false;
            if (progressWrap) progressWrap.classList.remove("visible");

            var body = null;
            try {
              body = JSON.parse(xhr.responseText || "{}");
            } catch (_err) {
              body = null;
            }

            if (xhr.status >= 200 && xhr.status < 300 && body && body.ok) {
              if (fileInput) fileInput.value = "";
              if (nameInput) nameInput.value = "";
              nameAutoFilled = true;
              var iw = body.world || {};
              var details =
                (iw.mcVersion ? "Minecraft " + iw.mcVersion + ", " : "") +
                iw.filesExtracted +
                " files, " +
                formatBytes(iw.extractedBytes);
              if (iw.versionRelation === "newer" && !iw.matchingVersion) {
                setInlineNotice(
                  worldNotice,
                  "warn",
                  'World imported as "' +
                    iw.name +
                    '" (' +
                    details +
                    "). This world is newer than the active server (" +
                    (iw.serverVersion || "current") +
                    "). Add " +
                    iw.mcVersion +
                    " (or latest) to VERSION in Pockets Runtime variables before switching to it."
                );
              } else if (iw.matchingVersion && iw.versionRelation !== "match") {
                setInlineNotice(
                  worldNotice,
                  "ok",
                  'World imported as "' +
                    iw.name +
                    '" (' +
                    details +
                    "). Click Switch next to it above to switch to Minecraft " +
                    iw.matchingVersion +
                    " and play it now."
                );
              } else {
                setInlineNotice(
                  worldNotice,
                  "ok",
                  'World imported as "' + iw.name + '" (' + details + "). Click Switch next to it above to play it now."
                );
              }
              loadWorlds();
            } else {
              handleLockedResponse(xhr.status);
              setInlineNotice(worldNotice, "err", (body && body.error) || "Import failed (HTTP " + xhr.status + ").");
            }
          };

          xhr.onerror = function () {
            uploading = false;
            if (importBtn) importBtn.disabled = false;
            if (progressWrap) progressWrap.classList.remove("visible");
            setInlineNotice(worldNotice, "err", "Network error while uploading the world archive.");
          };

          xhr.send(file);
        });
      }

      if (worldsRefreshBtn) {
        worldsRefreshBtn.addEventListener("click", loadWorlds);
      }

      loadWorlds();

      if (!EULA_ACCEPTED) return;

      var pollTimer = null;
      var inFlight = false;
      var startupCard = document.getElementById("startup-card");
      var startupTitle = document.getElementById("startup-title");
      var startupStep = document.getElementById("startup-step");
      var startupFill = document.getElementById("startup-fill");
      var startupSteps = document.getElementById("startup-steps");
      var startupDetail = document.getElementById("startup-detail");
      var startupError = document.getElementById("startup-error");
      var startupLog = document.getElementById("startup-log");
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

      function renderStartup(s, online) {
        if (!startupCard) return;
        if (online) {
          startupCard.hidden = true;
          return;
        }
        startupCard.hidden = false;
        var phase = s && s.phase ? s.phase : "unknown";
        var idx = PHASES.indexOf(phase);
        var title = PHASE_TITLES[phase] || PHASE_TITLES.unknown;
        if (s && s.version && (phase === "downloading" || phase === "preparing" || phase === "starting")) {
          title += " " + s.version;
        }
        if (startupTitle) startupTitle.textContent = title;
        if (startupStep) startupStep.textContent = idx >= 0 ? "Step " + (idx + 1) + " of " + PHASES.length : phase === "stopping" ? "Restarting" : "Waiting";

        var pct = null;
        if (phase === "preparing") pct = 8;
        else if (phase === "downloading") pct = typeof s.percent === "number" ? 10 + s.percent * 0.45 : null;
        else if (phase === "starting") pct = 60;
        else if (phase === "world") pct = 65 + (typeof s.percent === "number" ? s.percent * 0.33 : 0);
        else if (phase === "online") pct = 99;
        if (startupFill) {
          if (pct === null) {
            startupFill.classList.add("indeterminate");
          } else {
            startupFill.classList.remove("indeterminate");
            startupFill.style.width = Math.round(pct) + "%";
          }
        }

        if (startupSteps) {
          var items = startupSteps.querySelectorAll("li");
          for (var i = 0; i < items.length; i++) {
            items[i].classList.toggle("done", idx > i || phase === "online");
            items[i].classList.toggle("current", idx === i);
          }
        }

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
        if (s && s.updatedAt) {
          var ago = Math.max(0, Math.round((Date.now() - new Date(s.updatedAt).getTime()) / 1000));
          detail += (detail ? " · " : "") + "last update " + (ago < 5 ? "just now" : ago + "s ago");
        }
        if (startupDetail) startupDetail.textContent = detail;
        setInlineNotice(startupError, s && s.error ? "err" : "", s && s.error ? "Problem: " + s.error : "");

        if (startupLog) {
          var lines = (s && s.lines) || [];
          startupLog.hidden = lines.length === 0;
          startupLog.textContent = lines.join(String.fromCharCode(10));
          startupLog.scrollTop = startupLog.scrollHeight;
        }
      }

      function refreshStartup() {
        if (!startupCard) return;
        fetch("/api/startup", { headers: { Accept: "application/json" } })
          .then(function (res) {
            if (!res.ok) throw new Error("HTTP " + res.status);
            return res.json();
          })
          .then(function (s) {
            if (lastOnline === null) return;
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

      function startFastPolling(seconds) {
        fastUntil = Date.now() + (seconds || 600) * 1000;
        lastOnline = false;
        renderStartup({ phase: "stopping" }, false);
        tick();
      }

      function tick() {
        refreshStatus();
        refreshStartup();
        if (pollTimer) clearTimeout(pollTimer);
        var fast = lastOnline !== true || Date.now() < fastUntil;
        pollTimer = setTimeout(tick, fast ? 2500 : 10000);
      }
      window.__startFastPolling = startFastPolling;

      function refreshStatus() {
        if (inFlight) return;
        inFlight = true;
        fetch("/api/status", { headers: { Accept: "application/json" } })
          .then(function (res) {
            if (!res.ok) throw new Error("HTTP " + res.status);
            return res.json();
          })
          .then(function (data) {
            showError("");
            if (typeof data.playitPaused === "boolean") setTunnelPaused(data.playitPaused);
            var mc = data.minecraft || {};
            var vState = data.version || null;
            if (checkedStat) checkedStat.textContent = new Date().toLocaleTimeString();

            if (vState) setNoWorldUi(vState);
            if (mc.online) {
              if (mc.version && vState && /^(latest|snapshot)$/i.test(String(vState.selectedVersion || ""))) {
                lastDetectedMcVersion = mc.version;
              }
              var wasOffline = lastOnline === false || lastOnline === null;
              lastOnline = true;
              var switchFinished = false;
              if (pendingSwitch && vState) {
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
                  setInlineNotice(versionNotice, "", "");
                  setInlineNotice(worldNotice, "", "");
                }
              }
              if (vState && !pendingSwitch) {
                if (vState.selected && vState.selected !== currentSelectedVersion()) {
                  markVersionSelected(vState.selected, vState.selectedVersion, vState.selectedLevel);
                } else if (settingsLevel && vState.selectedLevel) {
                  settingsLevel.textContent = vState.selectedLevel;
                }
                syncNewWorldVersionLabel(vState);
                renderVersionStatus(vState, false);
              }
              if (wasOffline || switchFinished) loadWorlds();
              if (startupCard && startupCard.hidden === false && !pendingSwitch && Date.now() >= fastUntil) {
                renderStartup(null, true);
              }
              badge.className = "badge online";
              statusText.textContent = "Online";
              motdEl.textContent = mc.motd || "Minecraft server is online and accepting connections.";
              if (playersStat) playersStat.textContent = String(mc.playersOnline) + " / " + String(mc.playersMax);
              if (versionStat && mc.version) versionStat.textContent = mc.version;
              if (latencyStat) latencyStat.textContent = typeof mc.latencyMs === "number" ? mc.latencyMs + " ms" : "—";
              if (mc.favicon) iconEl.src = mc.favicon;
              renderPlayers(mc.playerSample, mc.playersOnline, mc.playersMax);
            } else if (vState && vState.noWorld) {
              var wasRunningBefore = lastOnline !== false;
              lastOnline = false;
              pendingSwitch = null;
              fastUntil = 0;
              if (vState.selected && vState.selected !== currentSelectedVersion()) {
                markVersionSelected(vState.selected, vState.selectedVersion, "None");
              } else if (settingsLevel) {
                settingsLevel.textContent = "None";
              }
              syncNewWorldVersionLabel(vState);
              renderVersionStatus(vState, false);
              if (startupCard) renderStartup(null, true);
              badge.className = "badge warn";
              statusText.textContent = "Select a World";
              motdEl.textContent =
                "Server paused on Minecraft " +
                (vState.selectedVersion || "") +
                " — select a compatible world or create a new one below to start.";
              if (playersStat) playersStat.textContent = "0 / " + String((data.config && data.config.maxPlayers) || "—");
              if (latencyStat) latencyStat.textContent = "—";
              renderPlayersOffline("Select or create a compatible world in Worlds & Import to start the server.", data.config && data.config.maxPlayers);
              if (wasRunningBefore) loadWorlds();
            } else {
              lastOnline = false;
              if (pendingSwitch) pendingSwitch.sawOffline = true;
              badge.className = "badge starting";
              statusText.textContent = "Starting";
              motdEl.textContent = "Starting Minecraft server — first launch downloads the JAR and generates the world (~30–90 s).";
              if (playersStat) playersStat.textContent = "0 / " + String((data.config && data.config.maxPlayers) || "—");
              if (latencyStat) latencyStat.textContent = "—";
              renderPlayersOffline("Players will appear here once the server finishes starting.", data.config && data.config.maxPlayers);
            }
          })
          .catch(function (err) {
            badge.className = "badge offline";
            statusText.textContent = "Unreachable";
            renderPlayersOffline("Player status unavailable.");
            showError("Unable to fetch server status: " + (err && err.message ? err.message : "network error"));
          })
          .finally(function () {
            inFlight = false;
          });
      }

      if (refreshBtn) refreshBtn.addEventListener("click", tick);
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
    maxPlayers: options.maxPlayers || process.env.MC_MAX_PLAYERS || "20",
    opsCount: opsList.length,
    whitelistCount: whitelistList.length,
    playitConfigured,
    playitAddress,
  };

  const activeImports = new Set();
  const rconHost = options.rconHost || mcHost;
  const rconPort = Number(options.rconPort ?? process.env.MC_RCON_PORT ?? 25575);
  const rconPassword = String(options.rconPassword ?? process.env.RCON_PASSWORD ?? "");
  const sendRcon = options.sendRcon || sendRconCommand;
  const selectedVersionFile = path.join(dataDir, ".pockets-selected-version");
  const runningVersionFile = path.join(dataDir, ".pockets-running-version");
  const selectedLevelFile = path.join(dataDir, ".pockets-selected-level");
  const runningLevelFile = path.join(dataDir, ".pockets-running-level");
  const envLevelFile = path.join(dataDir, ".pockets-env-level");
  const newWorldFile = path.join(dataDir, ".pockets-new-world");
  const noWorldFile = path.join(dataDir, ".pockets-no-world");
  const playitPauseFile = path.join(dataDir, ".pockets-playit-paused");
  const startupLogFile = path.join(dataDir, ".pockets-startup.log");
  const prevStartupLogFile = path.join(dataDir, ".pockets-prev-startup.log");

  async function readNoWorldState() {
    try {
      const raw = await fs.promises.readFile(noWorldFile, "utf8");
      const lines = raw.split(/\r?\n/);
      return {
        previousWorld: (lines[0] || "").trim() || null,
        previousWorldVersion: (lines[1] || "").trim() || null,
        targetVersion: (lines[2] || "").trim() || null,
      };
    } catch (_err) {
      return null;
    }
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
    await fs.promises.writeFile(tmp, content, "utf8");
    await fs.promises.rename(tmp, filePath);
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
    if (parsed.phase !== "online" && !error) {
      const prev = await readLogTail(prevStartupLogFile);
      if (prev) {
        const prevParsed = parseStartupLog(prev.text);
        if (prevParsed.error) {
          error = prevParsed.error;
          if (lines.length <= 2 && prevParsed.lines.length > 0) {
            lines = prevParsed.lines;
          }
        }
      }
    }
    return { ...parsed, error, updatedAt: current.updatedAt, lines: includeLines ? lines.slice(-8) : [] };
  }

  async function readTrimmed(file) {
    try {
      return (await fs.promises.readFile(file, "utf8")).trim();
    } catch (_err) {
      return "";
    }
  }

  async function getVersionState() {
    const [want, runningRaw, envLevelRaw, selectedLevelRaw, runningLevelRaw, noWorldReason] = await Promise.all([
      readTrimmed(selectedVersionFile),
      readTrimmed(runningVersionFile),
      readTrimmed(envLevelFile),
      readTrimmed(selectedLevelFile),
      readTrimmed(runningLevelFile),
      readNoWorldState(),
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

  function getEffectiveServerVersion(versionState) {
    const target = versionState && versionState.selectedVersion ? versionState.selectedVersion : config.version;
    if (/^(latest|snapshot)$/i.test(String(target || "").trim()) && cachedStatus && cachedStatus.online && cachedStatus.version) {
      return cachedStatus.version;
    }
    return target || "";
  }

  function decorateWorldVersion(world, versionState) {
    const serverVersion = getEffectiveServerVersion(versionState);
    const mcVersion = world && world.mcVersion ? world.mcVersion : null;
    const versionRelation = mcVersion ? compareMcVersions(mcVersion, serverVersion) : "unknown";
    let matchingVersion = null;
    if (mcVersion && versionState && Array.isArray(versionState.options)) {
      matchingVersion = versionState.options.find((opt) => compareMcVersions(mcVersion, opt) === "match") || null;
    }
    return {
      ...world,
      versionRelation,
      matchingVersionId: matchingVersion,
      matchingVersion,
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
    if (cachedStatus && now - cachedAt < STATUS_CACHE_TTL_MS) {
      return Promise.resolve(cachedStatus);
    }
    if (pendingPing) return pendingPing;

    pendingPing = pingMinecraftServer({ host: mcHost, port: mcPort, timeoutMs: pingTimeoutMs })
      .then((status) => {
        rememberPlayers(status);
        cachedStatus = status;
        cachedAt = Date.now();
        pendingPing = null;
        return status;
      })
      .catch((err) => {
        pendingPing = null;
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
        sendJson(401, { error: "Wrong password." });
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
      try {
        const parsed = JSON.parse((await readSmallBody(req, MAX_SESSION_BODY_BYTES)) || "{}");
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
      const incompatibleWorld = Boolean(
        candidateMeta && candidateMeta.mcVersion && compareMcVersions(candidateMeta.mcVersion, wanted) === "newer"
      );

      try {
        await fs.promises.mkdir(dataDir, { recursive: true });
        await writeFileAtomic(selectedVersionFile, `${wanted}\n`);
        await fs.promises.rm(prevStartupLogFile, { force: true }).catch(() => {});
        if (incompatibleWorld) {
          await writeFileAtomic(noWorldFile, `${candidateLevel}\n${candidateMeta.mcVersion}\n${wanted}\n`);
        } else {
          await fs.promises.rm(noWorldFile, { force: true }).catch(() => {});
        }
      } catch (err) {
        sendJson(500, { error: `Could not save the selected version: ${err instanceof Error ? err.message : "unknown error"}` });
        return;
      }

      if (incompatibleWorld) {
        let restarting = false;
        let message = `Switched target version to Minecraft ${wanted} with no world selected because "${candidateLevel}" (${candidateMeta.mcVersion}) is newer than ${wanted}. Pick a compatible world or create a new one below to start.`;
        if (!beforeState.noWorld && config.eulaAccepted && rconPassword) {
          try {
            await sendRcon({ host: rconHost, port: rconPort, password: rconPassword, command: "stop" });
            restarting = true;
            cachedStatus = null;
            message = `Stopping "${candidateLevel}" (${candidateMeta.mcVersion}) and pausing on Minecraft ${wanted}. Select a compatible world or create a new one below to start.`;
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

    if (pathname === "/api/worlds") {
      if (method === "GET" || method === "HEAD") {
        const versionState = await getVersionState();
        const worldsInfo = await listWorlds(dataDir, versionState.runningLevel, versionState.selectedLevel);
        const serverVersion = getEffectiveServerVersion(versionState);
        sendJson(200, {
          ok: true,
          canRestart: versionState.canRestart,
          selectedVersion: versionState.selectedVersion,
          selectedVersionId: versionState.selected,
          versionOptions: versionState.options,
          noWorld: versionState.noWorld,
          noWorldReason: versionState.noWorldReason,
          serverVersion,
          ...worldsInfo,
          worlds: worldsInfo.worlds.map((w) => decorateWorldVersion(w, versionState)),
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
        await fs.promises.mkdir(dataDir, { recursive: true });
        await writeFileAtomic(envLevelFile, `${config.level}\n`);
        await writeFileAtomic(newWorldFile, `${safeName}\n${levelType}\n${seed}\n`);
        if (wantedVersion) {
          await writeFileAtomic(selectedVersionFile, `${wantedVersion}\n`);
        }
        await writeFileAtomic(selectedLevelFile, `${safeName}\n`);
        await fs.promises.rm(noWorldFile, { force: true }).catch(() => {});
        await fs.promises.rm(prevStartupLogFile, { force: true }).catch(() => {});
      } catch (err) {
        sendJson(500, { error: `Could not queue new world: ${err instanceof Error ? err.message : "unknown error"}` });
        return;
      }

      const afterState = await getVersionState();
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
      try {
        safeName = validateWorldName(parsed && parsed.name);
        if (parsed && typeof parsed.version === "string" && parsed.version.trim()) {
          wantedVersion = parsed.version.trim();
          if (!config.versionOptions.includes(wantedVersion)) {
            throw new WorldImportError(400, "That version is not in the VERSION list in Pockets Runtime variables.");
          }
        }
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
      const versionChanges = Boolean(wantedVersion && wantedVersion !== beforeState.selected);
      const versionRunningMatches = !wantedVersion || !beforeState.running || beforeState.running === wantedVersion;
      if (
        !beforeState.noWorld &&
        beforeState.runningLevel === safeName &&
        beforeState.selectedLevel === safeName &&
        !versionChanges &&
        versionRunningMatches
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

      try {
        await fs.promises.mkdir(dataDir, { recursive: true });
        await writeFileAtomic(envLevelFile, `${config.level}\n`);
        await fs.promises.rm(newWorldFile, { force: true }).catch(() => {});
        await fs.promises.rm(noWorldFile, { force: true }).catch(() => {});
        await fs.promises.rm(prevStartupLogFile, { force: true }).catch(() => {});
        if (wantedVersion) {
          await writeFileAtomic(selectedVersionFile, `${wantedVersion}\n`);
        }
        await writeFileAtomic(selectedLevelFile, `${safeName}\n`);
      } catch (err) {
        sendJson(500, { error: `Could not switch world: ${err instanceof Error ? err.message : "unknown error"}` });
        return;
      }

      const afterState = await getVersionState();
      if (beforeState.noWorld) {
        cachedStatus = null;
        sendJson(200, {
          ok: true,
          level: safeName,
          restarting: config.eulaAccepted,
          message: config.eulaAccepted
            ? `Starting world "${safeName}" on Minecraft ${afterState.selectedVersion}. This can take a minute or two.`
            : `Saved. World "${safeName}" on Minecraft ${afterState.selectedVersion} will be used next time the server starts.`,
          version: afterState,
        });
        return;
      }
      if (beforeState.runningLevel === safeName && (!wantedVersion || beforeState.running === wantedVersion)) {
        sendJson(200, {
          ok: true,
          level: safeName,
          restarting: false,
          message: `Keeping currently active world "${safeName}".`,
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
        restarting,
        message,
        version: afterState,
      });
      return;
    }

    if (pathname === "/api/worlds/import") {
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
        if (activeImports.has(safeName)) {
          throw new WorldImportError(409, `An import for "${safeName}" is already in progress.`);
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

      activeImports.add(safeName);
      let tempZipPath = null;
      try {
        const { zipPath } = await streamRequestToTempZip(req, dataDir, maxUploadBytes);
        tempZipPath = zipPath;
        const result = await importWorldFromZip({
          zipPath,
          dataDir,
          worldName: safeName,
          activeLevel,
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
        rawName = decodeURIComponent(pathname.slice("/api/worlds/".length));
      } catch (_err) {
        sendCompressed(req, res, 400, "application/json; charset=utf-8", JSON.stringify({ error: "Invalid world name encoding." }));
        return;
      }

      try {
        const { active, protectedSet } = await getProtectedLevels();
        if (protectedSet.has(rawName) && rawName !== active) {
          throw new WorldImportError(409, `"${rawName}" is queued for the next start. Switch to another world first.`);
        }
        const result = await deleteWorld(dataDir, rawName, active);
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

    if (pathname === "/brand/pockets-edition-dark.svg") {
      sendCompressed(req, res, 200, "image/svg+xml; charset=utf-8", POCKETS_EDITION_DARK_SVG);
      return;
    }

    if (pathname === "/brand/pockets-edition-light.svg") {
      sendCompressed(req, res, 200, "image/svg+xml; charset=utf-8", POCKETS_EDITION_LIGHT_SVG);
      return;
    }

    if (pathname === "/api/status") {
      const [minecraft, version, playitPaused] = await Promise.all([
        getMinecraftStatus(),
        getVersionState(),
        isPlayitPaused(),
      ]);
      sendCompressed(
        req,
        res,
        200,
        "application/json; charset=utf-8",
        JSON.stringify({
          ok: true,
          setupRequired: !config.eulaAccepted,
          address: getRequestHost(req),
          config,
          version,
          playitPaused,
          minecraft,
        })
      );
      return;
    }

    if (pathname === "/") {
      const [versionState, playitPaused] = await Promise.all([getVersionState(), isPlayitPaused()]);
      const html = renderDashboardHtml(config, getRequestHost(req), {
        passwordConfigured: sessionAuth.configured,
        unlocked: sessionAuth.isUnlocked(req),
        versionState,
        effectiveVersion: getEffectiveServerVersion(versionState),
        playitPaused,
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
    return {
      host: typeof addr === "object" && addr ? addr.address : host,
      port: typeof addr === "object" && addr ? addr.port : port,
    };
  }

  async function stop() {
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

module.exports = { createApp, escapeHtml, renderDashboardHtml, isSameOriginWrite, parseStartupLog };
