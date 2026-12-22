"use strict";

// Fetches and caches Minecraft skin textures so the dashboard can render player
// faces without the browser talking to third-party avatar services.
// The browser crops the 8x8 face + hat layer from the skin PNG with CSS.

const UUID_RE = /^[0-9a-f]{32}$/;
const NIL_UUID = "0".repeat(32);
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const ALLOWED_TEXTURE_HOSTS = new Set(["textures.minecraft.net"]);
const MAX_SKIN_BYTES = 128 * 1024;
const MAX_PROFILE_BYTES = 64 * 1024;

function normalizePlayerId(value) {
  if (typeof value !== "string") return null;
  const id = value.trim().toLowerCase().replace(/-/g, "");
  if (!UUID_RE.test(id) || id === NIL_UUID) return null;
  return id;
}

// Offline-mode servers derive version-3 UUIDs from the username; Mojang has no
// profile for those, so skip the network round-trip.
function isOfflineModeId(id) {
  return id.charAt(12) === "3";
}

async function readBodyCapped(res, maxBytes) {
  const declared = Number(res.headers.get("content-length") || 0);
  if (declared > maxBytes) throw new Error("Response too large");
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length > maxBytes) throw new Error("Response too large");
  return buf;
}

function isValidSkinPng(buf) {
  if (buf.length < 24 || !buf.subarray(0, 8).equals(PNG_SIGNATURE)) return false;
  if (buf.toString("ascii", 12, 16) !== "IHDR") return false;
  const width = buf.readUInt32BE(16);
  const height = buf.readUInt32BE(20);
  return width === 64 && (height === 64 || height === 32);
}

function extractSkinUrl(profile) {
  const props = profile && Array.isArray(profile.properties) ? profile.properties : [];
  const textures = props.find((p) => p && p.name === "textures" && typeof p.value === "string");
  if (!textures) return null;
  const decoded = JSON.parse(Buffer.from(textures.value, "base64").toString("utf8"));
  const raw = decoded && decoded.textures && decoded.textures.SKIN && decoded.textures.SKIN.url;
  if (typeof raw !== "string") return null;
  const url = new URL(raw);
  if (!ALLOWED_TEXTURE_HOSTS.has(url.hostname)) return null;
  url.protocol = "https:";
  return url.toString();
}

function createSkinCache(options = {}) {
  const fetchImpl = options.fetch || globalThis.fetch;
  const sessionBase = options.sessionBase || "https://sessionserver.mojang.com";
  const ttlMs = options.ttlMs ?? 6 * 60 * 60 * 1000;
  const negativeTtlMs = options.negativeTtlMs ?? 10 * 60 * 1000;
  const transientTtlMs = options.transientTtlMs ?? 60 * 1000;
  const timeoutMs = options.timeoutMs ?? 5000;
  const maxEntries = options.maxEntries ?? 256;

  const entries = new Map(); // id -> { png: Buffer|null, expiresAt }
  const pending = new Map();

  function remember(id, png, transient = false) {
    entries.delete(id);
    entries.set(id, { png, expiresAt: Date.now() + (png ? ttlMs : transient ? transientTtlMs : negativeTtlMs) });
    while (entries.size > maxEntries) {
      entries.delete(entries.keys().next().value);
    }
  }

  // Returns a PNG buffer, null when the player has no usable skin, or throws on
  // transient failures (timeouts, rate limits, 5xx) so they are retried sooner.
  async function load(id) {
    if (isOfflineModeId(id)) return null;
    const profileRes = await fetchImpl(`${sessionBase}/session/minecraft/profile/${id}`, {
      signal: AbortSignal.timeout(timeoutMs),
      headers: { Accept: "application/json" },
    });
    if (profileRes.status === 429 || profileRes.status >= 500) throw new Error(`Session server HTTP ${profileRes.status}`);
    if (profileRes.status !== 200) return null;
    const profile = JSON.parse((await readBodyCapped(profileRes, MAX_PROFILE_BYTES)).toString("utf8"));
    const skinUrl = extractSkinUrl(profile);
    if (!skinUrl) return null;

    const skinRes = await fetchImpl(skinUrl, { signal: AbortSignal.timeout(timeoutMs) });
    if (skinRes.status === 429 || skinRes.status >= 500) throw new Error(`Texture server HTTP ${skinRes.status}`);
    if (skinRes.status !== 200) return null;
    const png = await readBodyCapped(skinRes, MAX_SKIN_BYTES);
    return isValidSkinPng(png) ? png : null;
  }

  async function get(rawId) {
    const id = normalizePlayerId(rawId);
    if (!id) return null;

    const cached = entries.get(id);
    if (cached && cached.expiresAt > Date.now()) return cached.png;
    if (pending.has(id)) return pending.get(id);

    const job = load(id)
      .then(
        (png) => ({ png, transient: false }),
        () => ({ png: null, transient: true })
      )
      .then(({ png, transient }) => {
        // Keep a stale skin rather than dropping to the fallback on a transient failure.
        if (!png && cached && cached.png) {
          remember(id, cached.png);
          return cached.png;
        }
        remember(id, png, transient);
        return png;
      })
      .finally(() => pending.delete(id));
    pending.set(id, job);
    return job;
  }

  return { get };
}

module.exports = { normalizePlayerId, createSkinCache, isValidSkinPng, extractSkinUrl };
