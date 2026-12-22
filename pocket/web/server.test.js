"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const net = require("node:net");
const os = require("node:os");
const path = require("node:path");
const zlib = require("node:zlib");
const {
  classifyProtocolPrefix,
  encodeVarInt,
  decodeVarInt,
  encodeMcString,
  packMcPacket,
  buildHandshakePacket,
  extractMotdText,
  sanitizeFavicon,
  pingMinecraftServer,
} = require("./mc-protocol");
const { createApp, escapeHtml, isSameOriginWrite, renderDashboardHtml } = require("./server");
const { sendRconCommand, encodePacket } = require("./rcon");
const { createSkinCache, normalizePlayerId, isValidSkinPng } = require("./avatars");
const {
  WorldImportError,
  validateWorldName,
  validateLevelType,
  validateWorldSeed,
  parseLevelDatMetadata,
  compareMcVersions,
  importWorldFromZip,
  listWorlds,
  deleteWorld,
} = require("./worlds");

function crc32(buf) {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    crc ^= buf[i];
    for (let j = 0; j < 8; j += 1) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function buildTestZip(entries) {
  const localParts = [];
  const cdParts = [];
  let offset = 0;

  for (const item of entries) {
    const nameBuf = Buffer.from(item.name, "utf8");
    const rawData = Buffer.isBuffer(item.data) ? item.data : Buffer.from(item.data || "", "utf8");
    const method = item.deflate ? 8 : 0;
    const compData = method === 8 ? zlib.deflateRawSync(rawData) : rawData;
    const checksum = crc32(rawData);

    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4);
    lfh.writeUInt16LE(0x0800, 6);
    lfh.writeUInt16LE(method, 8);
    lfh.writeUInt32LE(checksum, 14);
    lfh.writeUInt32LE(compData.length, 18);
    lfh.writeUInt32LE(rawData.length, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    lfh.writeUInt16LE(0, 28);

    localParts.push(lfh, nameBuf, compData);

    const cdh = Buffer.alloc(46);
    cdh.writeUInt32LE(0x02014b50, 0);
    cdh.writeUInt16LE((3 << 8) | 20, 4);
    cdh.writeUInt16LE(20, 6);
    cdh.writeUInt16LE(0x0800, 8);
    cdh.writeUInt16LE(method, 10);
    cdh.writeUInt32LE(checksum, 16);
    cdh.writeUInt32LE(compData.length, 20);
    cdh.writeUInt32LE(rawData.length, 24);
    cdh.writeUInt16LE(nameBuf.length, 28);
    cdh.writeUInt32LE(item.extAttr || 0, 38);
    cdh.writeUInt32LE(offset, 42);

    cdParts.push(cdh, nameBuf);
    offset += lfh.length + nameBuf.length + compData.length;
  }

  const cdBuf = Buffer.concat(cdParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);

  return Buffer.concat([...localParts, cdBuf, eocd]);
}

function buildTestLevelDat({ versionName = "1.21.4", dataVersion = 4189, snapshot = 0, gzip = true } = {}) {
  const nbtStr = (s) => {
    const b = Buffer.from(s, "utf8");
    const len = Buffer.alloc(2);
    len.writeUInt16BE(b.length, 0);
    return Buffer.concat([len, b]);
  };
  const tag = (type, name, payload) => Buffer.concat([Buffer.from([type]), nbtStr(name), payload]);
  const intBuf = (n) => {
    const b = Buffer.alloc(4);
    b.writeInt32BE(n, 0);
    return b;
  };
  const longBuf = (n) => {
    const b = Buffer.alloc(8);
    b.writeBigInt64BE(BigInt(n), 0);
    return b;
  };

  // Include assorted NBT tag types before Version to exercise skipPayload thoroughly.
  const listOfStrings = Buffer.concat([Buffer.from([8]), intBuf(2), nbtStr("vanilla"), nbtStr("fabric")]);
  const intArray = Buffer.concat([intBuf(2), intBuf(10), intBuf(20)]);
  const nestedCompound = Buffer.concat([tag(1, "Flag", Buffer.from([1])), Buffer.from([0])]);
  const versionCompound = Buffer.concat([
    tag(3, "Id", intBuf(dataVersion)),
    tag(8, "Name", nbtStr(versionName)),
    tag(1, "Snapshot", Buffer.from([snapshot ? 1 : 0])),
    Buffer.from([0]),
  ]);
  const dataCompound = Buffer.concat([
    tag(8, "LevelName", nbtStr("Test World")),
    tag(4, "RandomSeed", longBuf(123456)),
    tag(9, "DataPacks", listOfStrings),
    tag(11, "SpawnInts", intArray),
    tag(10, "GameRules", nestedCompound),
    tag(10, "Version", versionCompound),
    Buffer.from([0]),
  ]);
  const root = Buffer.concat([tag(10, "", Buffer.concat([tag(10, "Data", dataCompound), Buffer.from([0])]))]);
  return gzip ? zlib.gzipSync(root) : root;
}

function fakeSkinPng(height = 64) {
  const buf = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
  buf.writeUInt32BE(13, 8);
  buf.write("IHDR", 12, "ascii");
  buf.writeUInt32BE(64, 16);
  buf.writeUInt32BE(height, 20);
  return buf;
}

const FAKE_SKIN_PNG = fakeSkinPng();
const mojangCalls = [];
const rconCalls = [];

function texturesProfile(skinUrl) {
  const value = Buffer.from(JSON.stringify({ textures: { SKIN: { url: skinUrl } } })).toString("base64");
  return { properties: [{ name: "textures", value }] };
}

async function fakeMojangFetch(url) {
  mojangCalls.push(String(url));
  const u = new URL(url);
  if (u.hostname === "sessionserver.mojang.com" && u.pathname.endsWith("/8667ba71b85a4004af54457a9734eed7")) {
    return new Response(JSON.stringify(texturesProfile("http://textures.minecraft.net/texture/abc123")), { status: 200 });
  }
  if (u.hostname === "sessionserver.mojang.com" && u.pathname.endsWith("/deadbeefdeadbeefdeadbeefdeadbeef")) {
    return new Response(JSON.stringify(texturesProfile("https://evil.example/skin.png")), { status: 200 });
  }
  if (u.href === "https://textures.minecraft.net/texture/abc123") {
    return new Response(FAKE_SKIN_PNG, { status: 200 });
  }
  return new Response("", { status: 204 });
}

function startMockMinecraftServer(payloadObj) {
  const server = net.createServer((socket) => {
    let buf = Buffer.alloc(0);
    socket.on("data", (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      const packetLen = decodeVarInt(buf, 0);
      if (!packetLen) return;
      if (buf.length < packetLen.length + packetLen.value) return;

      const jsonStr = JSON.stringify(payloadObj);
      const responsePacket = packMcPacket(0x00, encodeMcString(jsonStr));
      socket.write(responsePacket);
      socket.end();
    });
  });

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve({
        server,
        port: addr.port,
        close: () => new Promise((r) => server.close(() => r())),
      });
    });
  });
}

test("classifyProtocolPrefix distinguishes HTTP methods from Minecraft handshakes", () => {
  assert.equal(classifyProtocolPrefix(Buffer.from("GET /health HTTP/1.1\r\n")), "http");
  assert.equal(classifyProtocolPrefix(Buffer.from("HEAD / HTTP/1.1\r\n")), "http");
  assert.equal(classifyProtocolPrefix(Buffer.from("POST /api HTTP/1.1\r\n")), "http");
  assert.equal(classifyProtocolPrefix(Buffer.from("GE")), "more");

  const handshake = buildHandshakePacket("localhost", 25565, 1);
  assert.equal(classifyProtocolPrefix(handshake), "mc");

  // Edge case: Minecraft packet whose length byte is 0x47 ('G') still has packet ID 0x00 next.
  assert.equal(classifyProtocolPrefix(Buffer.from([0x47, 0x00, 0x01, 0x02])), "mc");
  // Legacy 1.6 Server List Ping
  assert.equal(classifyProtocolPrefix(Buffer.from([0xfe, 0x01])), "mc");
});

test("VarInt round-trip and MOTD/favicon helpers sanitize output", () => {
  for (const n of [0, 1, 127, 128, 255, 767, 25565, 2097151]) {
    const enc = encodeVarInt(n);
    const dec = decodeVarInt(enc, 0);
    assert.deepEqual(dec, { value: n, length: enc.length });
  }

  assert.equal(
    extractMotdText({ text: "\u00a7aHello ", extra: [{ text: "\u00a7lWorld" }] }),
    "Hello World"
  );
  assert.equal(sanitizeFavicon("data:image/png;base64,iVBORw0KGgo="), "data:image/png;base64,iVBORw0KGgo=");
  assert.equal(sanitizeFavicon("javascript:alert(1)"), null);
  assert.equal(escapeHtml("<script>alert('x')</script>"), "&lt;script&gt;alert(&#39;x&#39;)&lt;/script&gt;");
});

test("world importer extracts nested Java worlds, skips junk, and enforces safety checks", async () => {
  const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "mc-worlds-test-"));
  const dataDir = path.join(tmpDir, "data");
  await fs.promises.mkdir(path.join(dataDir, "world"), { recursive: true });
  await fs.promises.writeFile(path.join(dataDir, "world", "level.dat"), "active-world");

  try {
    assert.equal(validateWorldName("castle-world_1"), "castle-world_1");
    assert.throws(() => validateWorldName("../escape"), WorldImportError);
    assert.throws(() => validateWorldName("mods"), WorldImportError);
    assert.equal(validateLevelType(""), "DEFAULT");
    assert.equal(validateLevelType("flat"), "FLAT");
    assert.equal(validateLevelType("LARGEBIOMES"), "LARGEBIOMES");
    assert.equal(validateLevelType("amplified"), "AMPLIFIED");
    assert.throws(() => validateLevelType("custom-hack"), WorldImportError);
    assert.equal(validateWorldSeed(""), "");
    assert.equal(validateWorldSeed("  123456789  "), "123456789");
    assert.throws(() => validateWorldSeed("bad\nseed"), WorldImportError);
    assert.throws(() => validateWorldSeed("x".repeat(129)), WorldImportError);

    // level.dat NBT version parsing & version comparisons
    const gzipLevelDat = buildTestLevelDat({ versionName: "1.21.5", dataVersion: 4325, snapshot: 0, gzip: true });
    assert.deepEqual(parseLevelDatMetadata(gzipLevelDat), {
      mcVersion: "1.21.5",
      dataVersion: 4325,
      isSnapshot: false,
    });
    const rawLevelDat = buildTestLevelDat({ versionName: "24w45a", dataVersion: 4170, snapshot: 1, gzip: false });
    assert.deepEqual(parseLevelDatMetadata(rawLevelDat), {
      mcVersion: "24w45a",
      dataVersion: 4170,
      isSnapshot: true,
    });
    assert.equal(parseLevelDatMetadata(Buffer.from("not-nbt-data")), null);
    assert.equal(parseLevelDatMetadata(gzipLevelDat.subarray(0, 10)), null);
    assert.equal(compareMcVersions("1.21.5", "1.21.4"), "newer");
    assert.equal(compareMcVersions("1.21.11", "1.21.4"), "newer");
    assert.equal(compareMcVersions("1.20.6", "1.21.4"), "older");
    assert.equal(compareMcVersions("1.21.4", "Paper 1.21.4"), "match");
    assert.equal(compareMcVersions("1.21", "1.21.0"), "match");
    assert.equal(compareMcVersions("24w45a", "1.21.4"), "unknown");
    assert.equal(compareMcVersions("1.21.4", "LATEST"), "unknown");
    assert.equal(
      isSameOriginWrite({
        headers: { host: "192.168.1.5:8080", origin: "http://192.168.1.5:8080", "sec-fetch-site": "same-origin" },
      }),
      true
    );
    assert.equal(
      isSameOriginWrite({
        headers: { host: "192.168.1.5:8080", origin: "https://evil.example", "sec-fetch-site": "cross-site" },
      }),
      false
    );

    const javaZipPath = path.join(tmpDir, "castle.zip");
    await fs.promises.writeFile(
      javaZipPath,
      buildTestZip([
        { name: "CastleWorld/level.dat", data: "nbt-level-data", deflate: true },
        { name: "CastleWorld/region/r.0.0.mca", data: "region-chunk-bytes", deflate: true },
        { name: "CastleWorld/DIM-1/region/r.0.0.mca", data: "nether-bytes", deflate: false },
        { name: "CastleWorld/session.lock", data: "stale-lock" },
        { name: "__MACOSX/CastleWorld/._level.dat", data: "mac-junk" },
      ])
    );

    const imported = await importWorldFromZip({
      zipPath: javaZipPath,
      dataDir,
      worldName: "castle-world",
      activeLevel: "world",
    });
    assert.equal(imported.name, "castle-world");
    assert.equal(imported.filesExtracted, 3);
    assert.equal(fs.existsSync(path.join(dataDir, "castle-world", "session.lock")), false);

    const listed = await listWorlds(dataDir, "world");
    assert.equal(listed.canImport, true);
    assert.equal(listed.worlds.length, 2);
    assert.equal(listed.worlds[0].name, "world");
    assert.equal(listed.worlds[1].name, "castle-world");
    assert.equal(listed.worlds[1].hasNether, true);
    assert.equal(listed.worlds[1].regionFiles, 1);

    // Reject Bedrock world archives with guidance
    const bedrockZipPath = path.join(tmpDir, "bedrock.zip");
    await fs.promises.writeFile(
      bedrockZipPath,
      buildTestZip([
        { name: "BedrockWorld/level.dat", data: "bedrock" },
        { name: "BedrockWorld/levelname.txt", data: "My Bedrock World" },
        { name: "BedrockWorld/db/CURRENT", data: "MANIFEST-000001" },
      ])
    );
    await assert.rejects(
      () => importWorldFromZip({ zipPath: bedrockZipPath, dataDir, worldName: "bedrock-test", activeLevel: "world" }),
      (err) => err instanceof WorldImportError && /Bedrock/i.test(err.message)
    );

    // Reject zip-slip traversal and symlinks
    const evilZipPath = path.join(tmpDir, "evil.zip");
    await fs.promises.writeFile(
      evilZipPath,
      buildTestZip([
        { name: "level.dat", data: "ok" },
        { name: "../../outside.txt", data: "pwned" },
      ])
    );
    await assert.rejects(
      () => importWorldFromZip({ zipPath: evilZipPath, dataDir, worldName: "evil-test", activeLevel: "world" }),
      (err) => err instanceof WorldImportError && err.statusCode === 400
    );

    const symlinkZipPath = path.join(tmpDir, "symlink.zip");
    await fs.promises.writeFile(
      symlinkZipPath,
      buildTestZip([
        { name: "level.dat", data: "ok" },
        { name: "link", data: "/etc/passwd", extAttr: (0o120777 << 16) >>> 0 },
      ])
    );
    await assert.rejects(
      () => importWorldFromZip({ zipPath: symlinkZipPath, dataDir, worldName: "symlink-test", activeLevel: "world" }),
      (err) => err instanceof WorldImportError && /symlink/i.test(err.message)
    );

    // Reject oversized extraction budget
    await assert.rejects(
      () =>
        importWorldFromZip({
          zipPath: javaZipPath,
          dataDir,
          worldName: "tiny-budget",
          activeLevel: "world",
          maxExtractedBytes: 10,
        }),
      (err) => err instanceof WorldImportError && err.statusCode === 413
    );

    // Delete inactive world succeeds; active world protected
    await assert.rejects(
      () => deleteWorld(dataDir, "world", "world"),
      (err) => err instanceof WorldImportError && err.statusCode === 409
    );
    const del = await deleteWorld(dataDir, "castle-world", "world");
    assert.equal(del.deleted, "castle-world");
  } finally {
    await fs.promises.rm(tmpDir, { recursive: true, force: true });
  }
});

test("initial startup UI shows EULA setup and playit.gg instructions before variables are configured", async () => {
  const app = createApp({
    host: "127.0.0.1",
    port: 0,
    mcHost: "127.0.0.1",
    mcPort: 1,
    eula: "",
    playitConfigured: "",
    playitAddress: "",
  });

  const { port } = await app.start();

  try {
    const healthRes = await fetch(`http://127.0.0.1:${port}/health`);
    assert.equal(healthRes.status, 200);
    const healthBody = await healthRes.json();
    assert.equal(healthBody.ok, true);
    assert.equal(healthBody.setupRequired, true);

    const statusRes = await fetch(`http://127.0.0.1:${port}/api/status`);
    assert.equal(statusRes.status, 200);
    const statusBody = await statusRes.json();
    assert.equal(statusBody.setupRequired, true);
    assert.equal(statusBody.minecraft.online, false);

    const htmlRes = await fetch(`http://127.0.0.1:${port}/`);
    assert.equal(htmlRes.status, 200);
    const html = await htmlRes.text();
    assert.match(html, /\/brand\/pockets-edition-dark\.svg/);
    assert.match(html, /Complete setup in Pockets Runtime variables/);
    assert.match(html, /Invite friends outside your network with playit\.gg/);
    assert.match(html, /Local Only/);
    assert.match(html, /aria-label="Copy local address"/);
    assert.doesNotMatch(html, /id="copy-playit-btn"/);
    assert.match(html, /PLAYIT_SECRET_KEY/);
    assert.match(html, /Changes disabled/);

    const noPwDelete = await fetch(`http://127.0.0.1:${port}/api/worlds/some-world`, { method: "DELETE" });
    assert.equal(noPwDelete.status, 403);
    const noPwUnlock = await fetch(`http://127.0.0.1:${port}/api/session`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ password: "" }),
    });
    assert.equal(noPwUnlock.status, 403);

    const brandRes = await fetch(`http://127.0.0.1:${port}/brand/pockets-edition-dark.svg`);
    assert.equal(brandRes.status, 200);
    assert.match(brandRes.headers.get("content-type"), /image\/svg\+xml/);
    assert.match(await brandRes.text(), /Pockets/);
  } finally {
    await app.stop();
  }
});

test("Join Server pairs each address with its own copy button and handles a missing public address", () => {
  const config = { eulaAccepted: true, playitConfigured: true, whitelistCount: 0 };
  const host = "localhost:18806";
  const missing = renderDashboardHtml(config, host);
  assert.match(missing, /Add <code>PLAYIT_ADDRESS<\/code>/);
  assert.doesNotMatch(missing, /id="copy-playit-btn"/);

  const html = renderDashboardHtml({ ...config, playitAddress: "friends.joinmc.link" }, host);
  const joinCard = html.match(/<section class="card" id="join-card">([\s\S]*?)<\/section>/);
  assert.ok(joinCard, "Both join addresses should be grouped in one card");
  assert.match(joinCard[1], /id="server-address"[^>]*>localhost:18806<\/div>\s*<button id="copy-btn"[^>]*aria-label="Copy local address"/);
  assert.match(joinCard[1], /id="playit-address"[^>]*>friends\.joinmc\.link<\/div>\s*<button id="copy-playit-btn"[^>]*aria-label="Copy public address"/);
  assert.match(joinCard[1], /WHITELIST[\s\S]*before sharing publicly/);

  const detectedHtml = renderDashboardHtml(
    { eulaAccepted: true, version: "latest", versionOptions: ["latest", "1.21.5"] },
    host,
    { effectiveVersion: "26.4.1" }
  );
  assert.match(detectedHtml, /Create New World on <span id="new-world-version">26\.4\.1<\/span>/);
});

test("configured server shows playit tunnel info, live status, and multiplexes Minecraft TCP on the same port", async () => {
  const mockMc = await startMockMinecraftServer({
    version: { name: "1.21.4", protocol: 769 },
    players: {
      max: 20,
      online: 3,
      sample: [
        { name: "Steve", id: "8667ba71-b85a-4004-af54-457a9734eed7" },
        { name: "Alex", id: "ec561538f3fd461daff5086b22154bce" },
      ],
    },
    description: { text: "\u00a72Test Realm" },
  });

  const tmpDataDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "mc-web-data-"));
  await fs.promises.mkdir(path.join(tmpDataDir, "world"), { recursive: true });
  await fs.promises.writeFile(path.join(tmpDataDir, "world", "level.dat"), "active-world");

  const app = createApp({
    host: "127.0.0.1",
    port: 0,
    dataDir: tmpDataDir,
    mcHost: "127.0.0.1",
    mcPort: mockMc.port,
    eula: "TRUE",
    type: "PAPER",
    version: "1.21.4,1.20.6,1.19.4",
    memory: "2G",
    mode: "survival",
    difficulty: "hard",
    maxPlayers: "20",
    level: "world",
    ops: "Steve",
    whitelist: "Steve,Alex",
    playitSecretKey: "super-secret-agent-key-never-leak",
    playitAddress: "friends.joinmc.link",
    dashboardPassword: "creeper-dad-42",
    rconPassword: "rcon-test-pw",
    sendRcon: async (args) => {
      rconCalls.push(args);
      return "";
    },
    fetch: fakeMojangFetch,
  });

  const { port } = await app.start();

  try {
    // 1. Health endpoint
    const healthRes = await fetch(`http://127.0.0.1:${port}/health`);
    assert.equal(healthRes.status, 200);
    const healthBody = await healthRes.json();
    assert.equal(healthBody.ok, true);
    assert.equal(healthBody.setupRequired, false);

    // 2. HTML dashboard (no X-Frame-Options blocking Pockets Preview/Launcher)
    const htmlRes = await fetch(`http://127.0.0.1:${port}/`);
    assert.equal(htmlRes.status, 200);
    assert.equal(htmlRes.headers.get("x-frame-options"), null);
    const html = await htmlRes.text();
    assert.match(html, /Minecraft Java Server/);
    assert.match(html, /PAPER/);
    assert.match(html, /Tunnel Enabled/);
    assert.match(html, /friends\.joinmc\.link/);
    assert.match(html, /Whitelist enabled \(2 players\)/);
    assert.match(html, /id="players-card"/);
    assert.match(html, /Who&#39;s Online/);
    assert.match(html, /<svg class="campfire"/);
    assert.doesNotMatch(html, /Complete setup in Pockets Runtime variables/);
    assert.doesNotMatch(html, /super-secret-agent-key-never-leak/);
    assert.match(html, /Worlds &amp; Import/);
    assert.match(html, /id="world-create-form"/);
    assert.match(html, /id="new-world-version-select"/);
    assert.match(html, /Create New World on <span id="new-world-version">1\.21\.4<\/span>/);
    assert.match(html, /id="tunnel-toggle-btn"/);
    assert.match(html, /Pause Tunnel/);
    assert.match(html, /id="new-world-name"/);
    assert.match(html, /id="new-world-type"/);
    assert.match(html, /id="new-world-seed"/);
    assert.match(html, /class="dashboard-grid"/);
    assert.match(html, /grid-template-columns:\s*repeat\(2,/);
    assert.match(html, /grid-template-columns:\s*repeat\(3,/);
    assert.doesNotMatch(html, /max-width:\s*780px/);

    // Verify rendered inline <script> parses cleanly without syntax errors
    const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
    assert.ok(scriptMatch, "Dashboard HTML should contain an inline script");
    assert.doesNotThrow(() => new Function(scriptMatch[1]), "Inline dashboard script must be valid JavaScript");

    // 3. Favicon
    const favRes = await fetch(`http://127.0.0.1:${port}/favicon.svg`);
    assert.equal(favRes.status, 200);
    assert.match(favRes.headers.get("content-type"), /image\/svg\+xml/);

    // 4. Live status API
    const statusRes = await fetch(`http://127.0.0.1:${port}/api/status`);
    assert.equal(statusRes.status, 200);
    const statusBody = await statusRes.json();
    assert.equal(statusBody.setupRequired, false);
    assert.equal(statusBody.version.selected, "1.21.4");
    assert.equal(statusBody.version.selectedLevel, "world");
    assert.equal(statusBody.minecraft.online, true);
    assert.equal(statusBody.minecraft.version, "1.21.4");
    assert.equal(statusBody.minecraft.motd, "Test Realm");
    assert.equal(statusBody.minecraft.playersOnline, 3);
    assert.deepEqual(statusBody.minecraft.playerSample, [
      { name: "Steve", id: "8667ba71b85a4004af54457a9734eed7" },
      { name: "Alex", id: "ec561538f3fd461daff5086b22154bce" },
    ]);

    // 4b. Player avatars: skins are proxied only for players the server reported
    const steveSkin = await fetch(`http://127.0.0.1:${port}/api/avatar/8667ba71b85a4004af54457a9734eed7`);
    assert.equal(steveSkin.status, 200);
    assert.equal(steveSkin.headers.get("content-type"), "image/png");
    assert.ok(Buffer.from(await steveSkin.arrayBuffer()).equals(FAKE_SKIN_PNG));
    const alexSkin = await fetch(`http://127.0.0.1:${port}/api/avatar/ec561538-f3fd-461d-aff5-086b22154bce`);
    assert.equal(alexSkin.status, 404, "Players without a skin fall back to the default face");
    const strangerSkin = await fetch(`http://127.0.0.1:${port}/api/avatar/069a79f444e94726a5befca90e38aaf5`);
    assert.equal(strangerSkin.status, 404, "Unknown players must not be proxied");
    const badSkin = await fetch(`http://127.0.0.1:${port}/api/avatar/..%2Fetc`);
    assert.equal(badSkin.status, 404);
    const defaultFace = await fetch(`http://127.0.0.1:${port}/avatar-default.svg`);
    assert.equal(defaultFace.status, 200);
    assert.equal(mojangCalls.filter((u) => u.includes("8667ba71")).length, 1);
    await fetch(`http://127.0.0.1:${port}/api/avatar/8667ba71b85a4004af54457a9734eed7`);
    assert.equal(mojangCalls.filter((u) => u.includes("8667ba71")).length, 1, "Skins are cached");
    assert.equal(statusBody.config.playitConfigured, true);
    assert.equal(statusBody.config.playitAddress, "friends.joinmc.link");
    assert.equal(statusBody.config.whitelistCount, 2);
    assert.doesNotMatch(JSON.stringify(statusBody), /super-secret-agent-key-never-leak/);

    // 5. Reject non-GET/HEAD writes on read-only endpoints
    const postRes = await fetch(`http://127.0.0.1:${port}/api/status`, { method: "POST" });
    assert.equal(postRes.status, 405);

    // 6. List, upload, and delete worlds via HTTP API
    const worldsBefore = await (await fetch(`http://127.0.0.1:${port}/api/worlds`)).json();
    assert.equal(worldsBefore.ok, true);
    assert.equal(worldsBefore.activeLevel, "world");
    assert.equal(worldsBefore.worlds.length, 1);

    const uploadZip = buildTestZip([
      { name: "KidWorld/level.dat", data: buildTestLevelDat({ versionName: "1.21.5", dataVersion: 4325 }), deflate: true },
      { name: "KidWorld/region/r.0.0.mca", data: "kid-region", deflate: true },
    ]);
    // Changes require the dashboard password; status stays public.
    assert.match(html, /Changes locked/);
    assert.match(html, /<body class="locked">/);
    assert.match(html, /Switch Minecraft Version<\/div>/);
    assert.match(html, /data-version="1\.20\.6"/);
    assert.match(html, /data-version="1\.19\.4"/);
    assert.doesNotMatch(html, /chip-world/);
    assert.match(html, /Switch &amp; Restart/);
    const lockedVersion = await fetch(`http://127.0.0.1:${port}/api/version`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ version: "1.20.6" }),
    });
    assert.equal(lockedVersion.status, 401);
    assert.doesNotMatch(html, /creeper-dad-42/);
    const lockedImport = await fetch(`http://127.0.0.1:${port}/api/worlds/import?name=kids-world`, {
      method: "POST",
      headers: { "Content-Type": "application/zip" },
      body: uploadZip,
    });
    assert.equal(lockedImport.status, 401);
    const lockedDelete = await fetch(`http://127.0.0.1:${port}/api/worlds/world`, { method: "DELETE" });
    assert.equal(lockedDelete.status, 401);
    const lockedCreate = await fetch(`http://127.0.0.1:${port}/api/worlds`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "fresh-world" }),
    });
    assert.equal(lockedCreate.status, 401);
    const lockedSelect = await fetch(`http://127.0.0.1:${port}/api/worlds/select`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: "world" }),
    });
    assert.equal(lockedSelect.status, 401);
    const lockedPlayit = await fetch(`http://127.0.0.1:${port}/api/playit`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ paused: true }),
    });
    assert.equal(lockedPlayit.status, 401);

    const wrongUnlock = await fetch(`http://127.0.0.1:${port}/api/session`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ password: "nope" }),
    });
    assert.equal(wrongUnlock.status, 401);
    assert.equal(wrongUnlock.headers.get("set-cookie"), null);

    const crossOriginUnlock = await fetch(`http://127.0.0.1:${port}/api/session`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: "https://evil.example" },
      body: JSON.stringify({ password: "creeper-dad-42" }),
    });
    assert.equal(crossOriginUnlock.status, 403);

    const unlockRes = await fetch(`http://127.0.0.1:${port}/api/session`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ password: "creeper-dad-42" }),
    });
    assert.equal(unlockRes.status, 200);
    const setCookie = unlockRes.headers.get("set-cookie");
    assert.match(setCookie, /HttpOnly/);
    assert.match(setCookie, /SameSite=Lax/);
    const cookie = setCookie.split(";")[0];

    const sessionState = await (await fetch(`http://127.0.0.1:${port}/api/session`, { headers: { Cookie: cookie } })).json();
    assert.deepEqual(sessionState, { passwordConfigured: true, unlocked: true });
    const unlockedHtml = await (await fetch(`http://127.0.0.1:${port}/`, { headers: { Cookie: cookie } })).text();
    assert.match(unlockedHtml, /<body class="">/);
    assert.match(unlockedHtml, /lock-box unlocked/);

    const forged = await fetch(`http://127.0.0.1:${port}/api/worlds/world`, {
      method: "DELETE",
      headers: { Cookie: `mc_dash_session=${Date.now() + 60000}.forged` },
    });
    assert.equal(forged.status, 401);

    const importRes = await fetch(`http://127.0.0.1:${port}/api/worlds/import?name=kids-world`, {
      method: "POST",
      headers: { "Content-Type": "application/zip", Cookie: cookie },
      body: uploadZip,
    });
    assert.equal(importRes.status, 201);
    const importBody = await importRes.json();
    assert.equal(importBody.world.mcVersion, "1.21.5");
    assert.equal(importBody.world.versionRelation, "newer");
    assert.equal(importBody.world.matchingVersion, null);

    const delRes = await fetch(`http://127.0.0.1:${port}/api/worlds/kids-world`, {
      method: "DELETE",
      headers: { Cookie: cookie },
    });
    assert.equal(delRes.status, 200);

    // Version picker: VERSION lists Minecraft versions independently of worlds
    await fs.promises.writeFile(path.join(tmpDataDir, ".pockets-running-version"), "1.21.4");
    await fs.promises.mkdir(path.join(tmpDataDir, "world-1-20-6"), { recursive: true });
    await fs.promises.writeFile(
      path.join(tmpDataDir, "world-1-20-6", "level.dat"),
      buildTestLevelDat({ versionName: "1.20.6", dataVersion: 3839 })
    );

    const worldsWithVersions = await (await fetch(`http://127.0.0.1:${port}/api/worlds`)).json();
    const oldWorldEntry = worldsWithVersions.worlds.find((w) => w.name === "world-1-20-6");
    assert.equal(oldWorldEntry.mcVersion, "1.20.6");
    assert.equal(oldWorldEntry.versionRelation, "older");
    assert.equal(oldWorldEntry.matchingVersionId, "1.20.6");
    assert.equal(oldWorldEntry.matchingVersion, "1.20.6");

    const versionBefore = await (await fetch(`http://127.0.0.1:${port}/api/version`)).json();
    assert.deepEqual(versionBefore.options, ["1.21.4", "1.20.6", "1.19.4"]);
    assert.equal(versionBefore.selected, "1.21.4");
    assert.equal(versionBefore.selectedVersion, "1.21.4");
    assert.equal(versionBefore.selectedLevel, "world");

    const badVersion = await fetch(`http://127.0.0.1:${port}/api/version`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify({ version: "9.9.9" }),
    });
    assert.equal(badVersion.status, 400);
    assert.equal(rconCalls.length, 0);

    const switchRes = await fetch(`http://127.0.0.1:${port}/api/version`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify({ version: "1.20.6" }),
    });
    assert.equal(switchRes.status, 200);
    const switchBody = await switchRes.json();
    assert.equal(switchBody.restarting, true);
    assert.equal(switchBody.selected, "1.20.6");
    assert.equal(switchBody.selectedVersion, "1.20.6");
    // Switching version does not invent or switch world folders
    assert.equal(switchBody.selectedLevel, "world");
    assert.match(switchBody.message, /Minecraft 1\.20\.6/);
    assert.equal(rconCalls.length, 1);
    assert.equal(rconCalls[0].command, "stop");
    assert.equal(rconCalls[0].password, "rcon-test-pw");
    assert.equal(
      (await fs.promises.readFile(path.join(tmpDataDir, ".pockets-selected-version"), "utf8")).trim(),
      "1.20.6"
    );
    const versionAfter = await (await fetch(`http://127.0.0.1:${port}/api/version`)).json();
    assert.equal(versionAfter.selected, "1.20.6");
    assert.equal(versionAfter.selectedLevel, "world");

    // Create a brand-new world from the dashboard (queues generation config & restarts via RCON)
    const badSeedRes = await fetch(`http://127.0.0.1:${port}/api/worlds`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify({ name: "bad-seed-world", seed: "line1\nline2" }),
    });
    assert.equal(badSeedRes.status, 400);

    const dupWorldRes = await fetch(`http://127.0.0.1:${port}/api/worlds`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify({ name: "world" }),
    });
    assert.equal(dupWorldRes.status, 409);

    const createRes = await fetch(`http://127.0.0.1:${port}/api/worlds`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify({ name: "creative-flat", levelType: "FLAT", seed: "pockets-seed", version: "1.21.4" }),
    });
    assert.equal(createRes.status, 201);
    const createBody = await createRes.json();
    assert.equal(createBody.ok, true);
    assert.equal(createBody.restarting, true);
    assert.deepEqual(createBody.world, {
      name: "creative-flat",
      levelType: "FLAT",
      seed: "pockets-seed",
      version: "1.21.4",
    });
    assert.equal(createBody.version.selectedLevel, "creative-flat");
    assert.equal(rconCalls.length, 2);
    assert.equal(
      (await fs.promises.readFile(path.join(tmpDataDir, ".pockets-selected-level"), "utf8")).trim(),
      "creative-flat"
    );
    assert.equal(
      await fs.promises.readFile(path.join(tmpDataDir, ".pockets-new-world"), "utf8"),
      "creative-flat\nFLAT\npockets-seed\n"
    );

    const worldsWhileCreating = await (await fetch(`http://127.0.0.1:${port}/api/worlds`)).json();
    assert.equal(worldsWhileCreating.activeLevel, "world");
    assert.equal(worldsWhileCreating.selectedLevel, "creative-flat");

    // Switch to an existing world clears pending new-world config and restarts via RCON
    const missingSelect = await fetch(`http://127.0.0.1:${port}/api/worlds/select`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify({ name: "does-not-exist" }),
    });
    assert.equal(missingSelect.status, 404);

    const selectRes = await fetch(`http://127.0.0.1:${port}/api/worlds/select`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify({ name: "world-1-20-6" }),
    });
    assert.equal(selectRes.status, 200);
    const selectBody = await selectRes.json();
    assert.equal(selectBody.ok, true);
    assert.equal(selectBody.restarting, true);
    assert.equal(selectBody.version.selectedLevel, "world-1-20-6");
    assert.equal(rconCalls.length, 3);
    assert.equal(fs.existsSync(path.join(tmpDataDir, ".pockets-new-world")), false);

    // Queued world is protected from deletion while selected for next start
    const delQueued = await fetch(`http://127.0.0.1:${port}/api/worlds/world-1-20-6`, {
      method: "DELETE",
      headers: { Cookie: cookie },
    });
    assert.equal(delQueued.status, 409);

    // Switching back to the already-running world cancels the queued switch without another restart
    const keepActiveRes = await fetch(`http://127.0.0.1:${port}/api/worlds/select`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify({ name: "world" }),
    });
    assert.equal(keepActiveRes.status, 200);
    const keepActiveBody = await keepActiveRes.json();
    assert.equal(keepActiveBody.restarting, false);
    assert.equal(keepActiveBody.version.selectedLevel, "world");
    assert.equal(rconCalls.length, 3);

    // Switching version keeps the selected world intact (versions and worlds are separate)
    const switchVersionBack = await fetch(`http://127.0.0.1:${port}/api/version`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify({ version: "1.19.4" }),
    });
    assert.equal(switchVersionBack.status, 200);
    const switchVersionBackBody = await switchVersionBack.json();
    assert.equal(switchVersionBackBody.selected, "1.19.4");
    assert.equal(switchVersionBackBody.selectedLevel, "world");

    // Switching world with a matching version in VERSION switches both version and world together
    const matchedSwitch = await fetch(`http://127.0.0.1:${port}/api/worlds/select`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify({ name: "world-1-20-6", version: "1.20.6" }),
    });
    assert.equal(matchedSwitch.status, 200);
    const matchedBody = await matchedSwitch.json();
    assert.equal(matchedBody.restarting, true);
    assert.equal(matchedBody.version.selected, "1.20.6");
    assert.equal(matchedBody.version.selectedLevel, "world-1-20-6");
    assert.equal(
      (await fs.promises.readFile(path.join(tmpDataDir, ".pockets-selected-version"), "utf8")).trim(),
      "1.20.6"
    );
    assert.equal(
      (await fs.promises.readFile(path.join(tmpDataDir, ".pockets-selected-level"), "utf8")).trim(),
      "world-1-20-6"
    );

    // Pause and resume playit.gg tunnel from the dashboard
    const pauseRes = await fetch(`http://127.0.0.1:${port}/api/playit`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify({ paused: true }),
    });
    assert.equal(pauseRes.status, 200);
    assert.deepEqual(await pauseRes.json(), { ok: true, paused: true });
    assert.equal(fs.existsSync(path.join(tmpDataDir, ".pockets-playit-paused")), true);
    const pausedStatus = await (await fetch(`http://127.0.0.1:${port}/api/status`)).json();
    assert.equal(pausedStatus.playitPaused, true);
    const pausedHtml = await (await fetch(`http://127.0.0.1:${port}/`)).text();
    assert.match(pausedHtml, /Tunnel Paused/);
    assert.match(pausedHtml, /Resume Tunnel/);

    const resumeRes = await fetch(`http://127.0.0.1:${port}/api/playit`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify({ paused: false }),
    });
    assert.equal(resumeRes.status, 200);
    assert.deepEqual(await resumeRes.json(), { ok: true, paused: false });
    assert.equal(fs.existsSync(path.join(tmpDataDir, ".pockets-playit-paused")), false);

    // Switching version when active world is NEWER pauses with no world selected instead of crash-looping
    await fs.promises.writeFile(
      path.join(tmpDataDir, "world", "level.dat"),
      buildTestLevelDat({ versionName: "26.4.1", dataVersion: 5000 })
    );
    await fs.promises.writeFile(path.join(tmpDataDir, ".pockets-selected-level"), "world\n");
    await fs.promises.writeFile(path.join(tmpDataDir, ".pockets-running-level"), "world");
    await fs.promises.writeFile(path.join(tmpDataDir, ".pockets-running-version"), "1.21.4");
    const downgradeSwitch = await fetch(`http://127.0.0.1:${port}/api/version`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify({ version: "1.20.6" }),
    });
    assert.equal(downgradeSwitch.status, 200);
    const downgradeBody = await downgradeSwitch.json();
    assert.equal(downgradeBody.noWorld, true);
    assert.equal(downgradeBody.selected, "1.20.6");
    assert.equal(downgradeBody.selectedLevel, "");
    assert.equal(downgradeBody.noWorldReason.previousWorld, "world");
    assert.equal(downgradeBody.noWorldReason.previousWorldVersion, "26.4.1");
    assert.equal(fs.existsSync(path.join(tmpDataDir, ".pockets-no-world")), true);

    const noWorldHtml = await (await fetch(`http://127.0.0.1:${port}/`)).text();
    assert.match(noWorldHtml, /Select a World/);
    assert.match(noWorldHtml, /needs-world/);
    assert.match(noWorldHtml, /id="no-world-banner"[^>]*visible/);

    const pausedStartup = await (await fetch(`http://127.0.0.1:${port}/api/startup`)).json();
    assert.equal(pausedStartup.phase, "paused");
    assert.equal(pausedStartup.noWorld, true);

    // Selecting a compatible world clears no-world standby and wakes mc without requiring RCON
    const rconCountBeforeWake = rconCalls.length;
    const wakeSelect = await fetch(`http://127.0.0.1:${port}/api/worlds/select`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify({ name: "world-1-20-6" }),
    });
    assert.equal(wakeSelect.status, 200);
    const wakeBody = await wakeSelect.json();
    assert.equal(wakeBody.restarting, true);
    assert.equal(wakeBody.version.noWorld, false);
    assert.equal(wakeBody.version.selectedLevel, "world-1-20-6");
    assert.equal(fs.existsSync(path.join(tmpDataDir, ".pockets-no-world")), false);
    assert.equal(rconCalls.length, rconCountBeforeWake, "Waking from standby uses the pause file instead of RCON");

    // Previous crash error is surfaced in /api/startup while a restart loop is in early preparing phase
    await fs.promises.writeFile(
      path.join(tmpDataDir, ".pockets-prev-startup.log"),
      "[init] Starting...\n[Server thread/ERROR]: Failed to start the minecraft server\n"
    );
    await fs.promises.writeFile(
      path.join(tmpDataDir, ".pockets-startup.log"),
      "[pockets] Using Minecraft VERSION=1.20.6 LEVEL=world-1-20-6 (available: 1.21.4,1.20.6,1.19.4)\n"
    );
    const crashStartup = await (await fetch(`http://127.0.0.1:${port}/api/startup`, { headers: { Cookie: cookie } })).json();
    assert.match(crashStartup.error, /Failed to start the minecraft server/);

    // Startup progress: phase is public, raw console lines only when unlocked
    await fs.promises.writeFile(
      path.join(tmpDataDir, ".pockets-startup.log"),
      "[pockets] Using Minecraft VERSION=1.20.6 LEVEL=world-1-20-6 (available: 1.21.4,1.20.6,1.19.4)\n[mc-image-helper] INFO : Downloading server 10%\n"
    );
    const startupPublic = await (await fetch(`http://127.0.0.1:${port}/api/startup`)).json();
    assert.equal(startupPublic.phase, "downloading");
    assert.equal(startupPublic.version, "1.20.6");
    assert.deepEqual(startupPublic.lines, []);
    const startupAdmin = await (await fetch(`http://127.0.0.1:${port}/api/startup`, { headers: { Cookie: cookie } })).json();
    assert.equal(startupAdmin.lines.length, 2);
    assert.match(html, /id="startup-card"/);

    const lockRes = await fetch(`http://127.0.0.1:${port}/api/session`, { method: "DELETE", headers: { Cookie: cookie } });
    assert.equal(lockRes.status, 200);
    assert.match(lockRes.headers.get("set-cookie"), /Max-Age=0/);

    // 7. Minecraft Java Edition TCP ping directly through the SAME web entrypoint port!
    const muxPing = await pingMinecraftServer({ host: "127.0.0.1", port, timeoutMs: 2500 });
    assert.equal(muxPing.online, true);
    assert.equal(muxPing.version, "1.21.4");
    assert.equal(muxPing.motd, "Test Realm");
    assert.equal(muxPing.playersOnline, 3);
  } finally {
    await app.stop();
    await mockMc.close();
    await fs.promises.rm(tmpDataDir, { recursive: true, force: true });
  }
});

test("skin cache validates ids, texture hosts, and PNG dimensions", async () => {
  assert.equal(normalizePlayerId("8667BA71-B85A-4004-AF54-457A9734EED7"), "8667ba71b85a4004af54457a9734eed7");
  assert.equal(normalizePlayerId("00000000-0000-0000-0000-000000000000"), null);
  assert.equal(normalizePlayerId("../../etc/passwd"), null);
  assert.equal(isValidSkinPng(fakeSkinPng(64)), true);
  assert.equal(isValidSkinPng(fakeSkinPng(32)), true);
  assert.equal(isValidSkinPng(fakeSkinPng(128)), false);
  assert.equal(isValidSkinPng(Buffer.from("<svg></svg>")), false);

  const calls = [];
  const cache = createSkinCache({
    fetch: async (url) => {
      calls.push(String(url));
      return fakeMojangFetch(url);
    },
  });
  assert.ok((await cache.get("8667ba71b85a4004af54457a9734eed7")).equals(FAKE_SKIN_PNG));
  assert.equal(await cache.get("deadbeefdeadbeefdeadbeefdeadbeef"), null, "Non-Mojang texture hosts are rejected");
  assert.ok(!calls.some((u) => u.includes("evil.example")));
  // Offline-mode (version 3) UUIDs never hit the network.
  const before = calls.length;
  assert.equal(await cache.get("1234567812343234a234123456789abc"), null);
  assert.equal(calls.length, before);
});

test("RCON client logs in and sends a command, rejecting bad passwords", async () => {
  const received = [];
  const server = net.createServer((socket) => {
    let buf = Buffer.alloc(0);
    socket.on("data", (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      while (buf.length >= 4) {
        const len = buf.readInt32LE(0);
        if (buf.length < 4 + len) return;
        const id = buf.readInt32LE(4);
        const type = buf.readInt32LE(8);
        const body = buf.toString("utf8", 12, 4 + len - 2);
        buf = buf.subarray(4 + len);
        received.push({ type, body });
        if (type === 3) {
          socket.write(encodePacket(body === "good-pw" ? id : -1, 2, ""));
        } else if (type === 2) {
          socket.write(encodePacket(id, 0, `ran ${body}`));
        }
      }
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address();
  try {
    const reply = await sendRconCommand({ host: "127.0.0.1", port, password: "good-pw", command: "list" });
    assert.equal(reply, "ran list");
    assert.deepEqual(received.map((p) => p.type), [3, 2]);
    await assert.rejects(
      () => sendRconCommand({ host: "127.0.0.1", port, password: "bad-pw", command: "stop" }),
      /login failed/
    );
  } finally {
    await new Promise((r) => server.close(r));
  }
});

test("startup log parser reports download, world loading, errors, and online phases", async () => {
  const { parseStartupLog } = require("./server");
  const base = "[pockets] Using Minecraft VERSION=1.21.5 (available: LATEST,1.21.5)\n[init] Resolving type given VANILLA\n";
  assert.equal(parseStartupLog(base).phase, "preparing");
  assert.equal(parseStartupLog(base).version, "1.21.5");

  const dl = parseStartupLog(base + "[mc-image-helper] 20:10:46.731 INFO  : Downloading server.jar 42%\n");
  assert.equal(dl.phase, "downloading");
  assert.equal(dl.percent, 42);

  const world = parseStartupLog(
    base +
      "[init] Starting the Minecraft server...\n[20:11:02] [Server thread/INFO]: Preparing level \"world\"\n[20:11:03] [Worker-Main-1/INFO]: Preparing spawn area: 63%\n"
  );
  assert.equal(world.phase, "world");
  assert.equal(world.percent, 63);

  const online = parseStartupLog(
    base + "[20:11:09] [Server thread/INFO]: Done (6.512s)! For help, type \"help\"\n[20:12:00] [Server thread/INFO]: Steve[/192.168.18.40:51234] logged in\n"
  );
  assert.equal(online.phase, "online");
  assert.ok(online.lines.every((l) => !l.includes("192.168.18.40")), "player IPs are redacted");

  const stopping = parseStartupLog(base + "[20:11:09] [Server thread/INFO]: Done (6.5s)!\n[20:20:00] [Server thread/INFO]: Stopping server\n");
  assert.equal(stopping.phase, "stopping");

  const failed = parseStartupLog(base + "[init] [ERROR] Failed to install vanilla Minecraft version latest,1.21.5\n");
  assert.match(failed.error, /Failed to install/);
});
