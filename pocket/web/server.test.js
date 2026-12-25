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
const {
  createApp,
  escapeHtml,
  isSameOriginWrite,
  renderDashboardHtml,
  parseServerProperties,
  parsePlayerListJson,
  parseLiveLogLine,
  classifyHost,
  normalizeLanAddress,
  normalizeMotdInput,
  normalizePlayerMessageInput,
  buildPlayerMessageCommands,
} = require("./server");
const { sendRconCommand, encodePacket } = require("./rcon");
const { createSkinCache, normalizePlayerId, isValidSkinPng } = require("./avatars");
const {
  WorldImportError,
  validateWorldName,
  validateLevelType,
  validateWorldSeed,
  parseLevelDatMetadata,
  compareMcVersions,
  parseZipCentralDirectory,
  importWorldFromZip,
  listWorlds,
  deleteWorld,
  copyWorld,
} = require("./worlds");
const {
  sanitizeDatapackFilename,
  validateExistingDatapackName,
  isSafeForRconPackName,
  parsePackMcmeta,
  parseRconDatapackList,
  parseDatapackLogErrors,
  installDatapackFromZip,
  listWorldDatapacks,
  deleteWorldDatapack,
  copyWorldDatapack,
} = require("./datapacks");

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
    assert.equal(listed.worlds[1].sizeBytes, null);
    const sized = await listWorlds(dataDir, "world", "world", { includeSize: true });
    assert.equal(sized.worlds.find((w) => w.name === "world").sizeBytes, "active-world".length);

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
    // Backup copy creates an independent world without session.lock and rejects conflicts
    await fs.promises.writeFile(path.join(dataDir, "castle-world", "session.lock"), "lock");
    const copied = await copyWorld(dataDir, "castle-world", "castle-backup", "world");
    assert.deepEqual(copied, { source: "castle-world", backup: "castle-backup" });
    assert.equal(fs.existsSync(path.join(dataDir, "castle-backup", "level.dat")), true);
    assert.equal(fs.existsSync(path.join(dataDir, "castle-backup", "session.lock")), false);
    await assert.rejects(
      () => copyWorld(dataDir, "castle-world", "castle-backup", "world"),
      (err) => err instanceof WorldImportError && err.statusCode === 409
    );
    await assert.rejects(
      () => copyWorld(dataDir, "world", "world-backup", "world"),
      (err) => err instanceof WorldImportError && err.statusCode === 409
    );
    await deleteWorld(dataDir, "castle-backup", "world");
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
    assert.match(html, /Accept the Minecraft EULA to start/);
    assert.match(html, /<body class="locked setup show-lock">/);
    assert.match(html, /Invite friends outside your network with playit\.gg/);
    assert.match(html, /Local only/);
    assert.match(html, /aria-label="Copy local address"/);
    assert.doesNotMatch(html, /id="copy-playit-btn"/);
    assert.match(html, /PLAYIT_SECRET_KEY/);
    assert.match(html, /Changes disabled/);

    const proxied = await fetch(`http://127.0.0.1:${port}/`, {
      headers: { "X-Forwarded-Host": "192.168.1.42:18793", "X-Forwarded-Proto": "https" },
    });
    assert.doesNotMatch(await proxied.text(), /192\.168\.1\.42:18793|id="addr-tab-local"/);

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
  assert.match(joinCard[1], /Anyone with the public address can join[\s\S]*Turn on whitelist/);
  // Addresses sit behind one segmented control, defaulting to the public tunnel when it's available.
  assert.match(joinCard[1], /data-addr-tab="public" aria-controls="addr-panel-public" aria-selected="true"/);
  assert.match(joinCard[1], /data-addr-tab="local" aria-controls="addr-panel-local" aria-selected="false"/);
  assert.match(joinCard[1], /id="addr-panel-local" role="tabpanel" aria-labelledby="addr-tab-local" hidden/);

  // The hero shares the single best address: public, then a saved LAN address, then this host.
  assert.match(missing, /id="hero-address">localhost:18806<\/span>/);
  assert.match(html, /id="hero-address-label">Join address · Public<\/div>\s*<span class="addr" id="hero-address">friends\.joinmc\.link<\/span>/);
  assert.doesNotMatch(html, /mobile-bar/);
  assert.match(html, /id="hero-lan" hidden>/);
  const bothHero = renderDashboardHtml({ ...config, playitAddress: "friends.joinmc.link" }, host, { lanAddress: "192.168.1.42:18806" });
  assert.match(bothHero, /id="hero-address">friends\.joinmc\.link<\/span>/);
  assert.match(bothHero, /id="hero-lan">[\s\S]*?id="hero-lan-address">192\.168\.1\.42:18806<\/span>/);
  const pausedHero = renderDashboardHtml({ ...config, playitAddress: "friends.joinmc.link" }, host, { playitPaused: true });
  assert.match(pausedHero, /id="hero-address">localhost:18806<\/span>/);

  const detectedHtml = renderDashboardHtml(
    { eulaAccepted: true, version: "latest", versionOptions: ["latest", "1.21.5"] },
    host,
    { effectiveVersion: "26.4.1", lanAddress: "192.168.1.42:18806" }
  );
  assert.match(detectedHtml, /Create new world on <span id="new-world-version">26\.4\.1<\/span>/);
  assert.match(detectedHtml, /This device/);
  assert.match(detectedHtml, /Home network · LAN/);
  assert.match(detectedHtml, /id="lan-address"[^>]*>192\.168\.1\.42:18806<\/div>/);
  assert.match(detectedHtml, /Join address · Home Wi-Fi<\/div>\s*<span class="addr" id="hero-address">192\.168\.1\.42:18806<\/span>/);

  assert.equal(classifyHost("docker-minecraft-server.localhost:18806"), "device");
  assert.equal(classifyHost("192.168.1.42:18806"), "lan");
  assert.equal(classifyHost("macbook.local:18806"), "lan");
  assert.equal(normalizeLanAddress("http://192.168.1.42:18806/", "18806"), "192.168.1.42:18806");
  assert.equal(normalizeLanAddress("192.168.1.42", "18806"), "192.168.1.42:18806");
  assert.equal(normalizeLanAddress("", "18806"), "");
  assert.throws(() => normalizeLanAddress("bad host/name", "18806"));

  const lanViewHtml = renderDashboardHtml(
    { eulaAccepted: true, version: "latest" },
    "192.168.1.42:18806"
  );
  assert.match(lanViewHtml, /Same network · LAN/);
});

test("dashboard proxies never become join addresses and Public shows playit setup even when locked", () => {
  const config = { eulaAccepted: true };
  for (const host of ["pockets.example.ts.net:18793", "dashboard.example.org:8080", "pockets.localhost:18786"]) {
    for (const unlocked of [false, true]) {
      const html = renderDashboardHtml(config, host, { passwordConfigured: true, unlocked });
      assert.ok(!html.includes(host));
      assert.doesNotMatch(html, /id="addr-tab-local"|id="server-address"|window\.location\.host/);
      assert.match(html, /class="hero-addrs" hidden/);
      assert.match(html, /id="addr-tab-lan"[^>]+aria-selected="true"/);
      assert.match(html, /id="addr-tab-public"[^>]*>Public<\/button>/);
      const panel = html.match(/id="addr-panel-public"[^>]*>([\s\S]*?)<\/ol>/)?.[1];
      assert.match(panel, /playit\.gg[\s\S]*Docker[\s\S]*Minecraft Java[\s\S]*127\.0\.0\.1:25565/);
      assert.match(panel, /PLAYIT_SECRET_KEY[\s\S]*PLAYIT_ADDRESS[\s\S]*WHITELIST/);
      assert.doesNotMatch(panel, /<details|copy-playit-btn/);
    }
  }
});

test("behind a proxy the header clears and restores invites on tunnel and LAN changes", () => {
  const config = { eulaAccepted: true, playitConfigured: true, playitAddress: "friends.joinmc.link" };
  const host = "pockets.example.ts.net:18793";
  const lan = "192.168.1.42:18806";
  const paused = renderDashboardHtml(config, host, { playitPaused: true });
  assert.match(paused, /class="hero-addrs" hidden/);
  assert.match(paused, /id="addr-tab-public"[^>]+aria-selected="true"/);
  const saved = renderDashboardHtml(config, host, { playitPaused: true, lanAddress: lan });
  assert.match(saved, /id="hero-address">192\.168\.1\.42:18806<\/span>/);

  const script = paused.match(/<script>([\s\S]*?)<\/script>/)[1];
  const label = {};
  const context = {
    window: { isSecureContext: false }, crypto: {},
    document: {
      body: { classList: { contains: () => false } },
      getElementById: id => id === "playit-address" ? { textContent: config.playitAddress } : null,
    },
    playersInvite: { querySelector: () => label },
    heroJoin: { parentElement: {}, dataset: {} }, heroAddrEl: {}, heroAddrLabel: {},
    addrEl: null, savedLanAddress: "", tunnelToggleBtn: { getAttribute: () => "true" },
  };
  require("node:vm").runInNewContext(script.slice(script.indexOf("var inviteAddress ="),
    script.indexOf('bindCopyButton(document.getElementById("hero-copy-btn")')), context);
  function checkInvite(address) {
    context.syncHeroAddress();
    assert.equal(context.heroJoin.parentElement.hidden, !address);
    assert.equal(context.heroAddrEl.textContent, address);
    assert.equal(context.inviteAddress, address);
    assert.equal(label.textContent, address ? "Copy invite address" : "Set up sharing");
  }
  checkInvite("");
  context.tunnelToggleBtn.getAttribute = () => "false";
  checkInvite(config.playitAddress);
  context.tunnelToggleBtn.getAttribute = () => "true";
  checkInvite("");
  context.savedLanAddress = lan;
  checkInvite(lan);
  context.savedLanAddress = "";
  checkInvite("");
});

test("dashboard prioritises joining when locked and managing worlds when unlocked", () => {
  const config = { eulaAccepted: true, playitConfigured: true, playitAddress: "friends.joinmc.link" };
  const host = "192.168.1.42:18806";
  for (const unlocked of [false, true]) {
    const html = renderDashboardHtml(config, host, { passwordConfigured: true, unlocked, lanAddress: host });
    const grid = html.slice(html.indexOf('<div class="dashboard-grid">'), html.indexOf('<footer'));
    const cards = Array.from(grid.matchAll(/<section [^>]*id="([^"]+)"/g), (m) => m[1]);
    assert.deepEqual(cards, unlocked
      ? ["worlds-card", "server-settings-card", "players-card", "join-card", "access-card"]
      : ["join-card", "worlds-card", "server-settings-card", "players-card", "access-card"]);
    // The local tab can double as the LAN tab, but the header should still show both addresses.
    assert.match(html, /data-local-kind="lan"/);
    assert.match(html, /id="hero-lan">[\s\S]*id="hero-lan-address">192\.168\.1\.42:18806/);
    assert.match(html, /id="hero-address">friends\.joinmc\.link/);
  }
});

test("sharing never treats a device-only address as a saved LAN invite", () => {
  for (const address of ["localhost", "minecraft.localhost:8080", "127.0.0.1:8080", "127.0.0.2", "[::1]:8080", "0.0.0.0"]) {
    assert.equal(classifyHost(address), "device");
    assert.throws(() => normalizeLanAddress(address), /only works on this device/);
  }
  assert.equal(normalizeLanAddress("minecraft.local", "18806"), "minecraft.local:18806");
});

test("presence remembers the last real player to leave, across restarts", async () => {
  const payload = {
    version: { name: "1.21.4", protocol: 769 },
    players: { max: 10, online: 1, sample: [{ name: "Steve", id: "8667ba71-b85a-4004-af54-457a9734eed7" }] },
    description: { text: "Presence" },
  };
  const mockMc = await startMockMinecraftServer(payload);
  const tmpDataDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "mc-web-presence-"));
  const options = {
    host: "127.0.0.1",
    port: 0,
    dataDir: tmpDataDir,
    mcHost: "127.0.0.1",
    mcPort: mockMc.port,
    eula: "TRUE",
    ops: "steve",
    statusCacheTtlMs: 0,
    presenceIntervalMs: 0,
  };
  const getStatus = async (port) => (await fetch(`http://127.0.0.1:${port}/api/status`)).json();

  let app = createApp(options);
  let { port } = await app.start();
  try {
    let body = await getStatus(port);
    assert.deepEqual(body.presence.online.map((p) => [p.name, p.op]), [["Steve", true]]);
    assert.equal(body.presence.lastSeen, null);

    // A partial sample (more online than listed) must not end anyone's session.
    payload.players = { max: 10, online: 3, sample: [] };
    body = await getStatus(port);
    assert.equal(body.presence.online.length, 1);

    payload.players = { max: 10, online: 0, sample: [] };
    body = await getStatus(port);
    assert.equal(body.presence.online.length, 0);
    assert.equal(body.presence.lastSeen.name, "Steve");
    assert.ok(!Number.isNaN(Date.parse(body.presence.lastSeen.at)));

    // Decorative sample text is shown while present but never remembered as a player.
    payload.players = { max: 10, online: 1, sample: [{ name: "Welcome to the server!", id: "00000000-0000-0000-0000-000000000000" }] };
    await getStatus(port);
    payload.players = { max: 10, online: 0, sample: [] };
    body = await getStatus(port);
    assert.equal(body.presence.lastSeen.name, "Steve");
  } finally {
    await app.stop();
  }

  const lastSeenFile = path.join(tmpDataDir, ".pockets-last-seen.json");
  for (let i = 0; i < 50 && !fs.existsSync(lastSeenFile); i += 1) {
    await new Promise((r) => setTimeout(r, 20));
  }
  app = createApp(options);
  ({ port } = await app.start());
  try {
    const body = await getStatus(port);
    assert.equal(body.presence.lastSeen.name, "Steve");
  } finally {
    await app.stop();
    await mockMc.close();
    await fs.promises.rm(tmpDataDir, { recursive: true, force: true });
  }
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
    const settings = html.match(/<table class="settings-table"[^>]*>([\s\S]*?)<\/table>/)[1];
    assert.equal((settings.match(/<th scope="row">/g) || []).length, 5);
    assert.match(settings, /Server type<\/th><td>PAPER<\/td>/);
    assert.doesNotMatch(html, /setting-chip/);
    assert.match(html, /Public access on/);
    assert.match(html, /friends\.joinmc\.link/);
    assert.match(html, /Whitelist enabled \(2 players\)/);
    assert.match(html, /id="players-card"/);
    assert.match(html, /Who&#39;s online/);
    assert.match(html, /<svg class="campfire"/);
    assert.doesNotMatch(html, /Accept the Minecraft EULA to start/);
    assert.doesNotMatch(html, /super-secret-agent-key-never-leak/);
    assert.match(html, /Worlds &amp; versions/);
    assert.match(html, /id="world-create-form"/);
    assert.match(html, /id="switch-dialog"/);
    assert.match(html, /id="upgrade-backup-check"/);
    assert.match(html, /id="new-world-version-select"/);
    assert.match(html, /Create new world on <span id="new-world-version">1\.21\.4<\/span>/);
    assert.match(html, /id="tunnel-toggle-btn"/);
    assert.match(html, /id="tunnel-toggle-btn"[^>]*aria-label="Pause public access">Pause</);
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
    // Presence: session start per sampled player plus operator badges.
    assert.deepEqual(statusBody.presence.online.map((p) => [p.name, p.op]), [["Steve", true], ["Alex", false]]);
    assert.ok(statusBody.presence.online.every((p) => !Number.isNaN(Date.parse(p.since))));
    assert.equal(statusBody.presence.lastSeen, null);
    assert.match(html, /id="hero-address">friends\.joinmc\.link<\/span>/);
    assert.match(html, /id="quick-import-btn"/);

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
    assert.match(html, /Unlock to manage this server/);
    assert.match(html, /<body class="locked">/);
    const worldCard = html.match(/id="worlds-card">([\s\S]*?)<\/section>/)[1];
    assert.match(worldCard, /id="version-chips"/);
    assert.match(worldCard, /data-version="" aria-pressed="true">Auto/);
    assert.match(worldCard, /data-world-tab="saved" aria-pressed="true"/);
    assert.doesNotMatch(html, /id="version-apply-btn"/);
    assert.match(html, /data-version="1\.20\.6"/);
    assert.match(html, /data-version="1\.19\.4"/);
    assert.doesNotMatch(html, /chip-world/);
    assert.match(html, /Switch &amp; restart/);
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

    const worldsWithVersions = await (await fetch(`http://127.0.0.1:${port}/api/worlds`, { headers: { Cookie: cookie } })).json();
    const oldWorldEntry = worldsWithVersions.worlds.find((w) => w.name === "world-1-20-6");
    assert.equal(oldWorldEntry.mcVersion, "1.20.6");
    assert.equal(oldWorldEntry.versionRelation, "older");
    assert.equal(oldWorldEntry.matchingVersionId, "1.20.6");
    assert.equal(oldWorldEntry.matchingVersion, "1.20.6");
    assert.deepEqual(oldWorldEntry.relations, { "1.21.4": "older", "1.20.6": "match", "1.19.4": "newer" });
    assert.equal(worldsWithVersions.runningVersion, "1.21.4");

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

    const worldsWhileCreating = await (await fetch(`http://127.0.0.1:${port}/api/worlds`, { headers: { Cookie: cookie } })).json();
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
    assert.match(pausedHtml, /class="card tunnel-paused" id="join-card"/);
    assert.match(pausedHtml, /Public access is paused/);
    assert.match(pausedHtml, /id="tunnel-toggle-btn"[^>]*>Resume</);
    assert.doesNotMatch(pausedHtml, /Anyone with this address can join/);

    const resumeRes = await fetch(`http://127.0.0.1:${port}/api/playit`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify({ paused: false }),
    });
    assert.equal(resumeRes.status, 200);
    assert.deepEqual(await resumeRes.json(), { ok: true, paused: false });
    assert.equal(fs.existsSync(path.join(tmpDataDir, ".pockets-playit-paused")), false);

    // Save and clear LAN address directly from the dashboard (strips http:// and trailing slash)
    const lockedLan = await fetch(`http://127.0.0.1:${port}/api/lan`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ address: "http://192.168.1.42:18806/" }),
    });
    assert.equal(lockedLan.status, 401);
    const saveLan = await fetch(`http://127.0.0.1:${port}/api/lan`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify({ address: "http://192.168.1.42:18806/" }),
    });
    assert.equal(saveLan.status, 200);
    assert.deepEqual(await saveLan.json(), { ok: true, lanAddress: "192.168.1.42:18806" });
    const lanStatus = await (await fetch(`http://127.0.0.1:${port}/api/status`)).json();
    assert.equal(lanStatus.lanAddress, "192.168.1.42:18806");
    const clearLan = await fetch(`http://127.0.0.1:${port}/api/lan`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify({ address: "" }),
    });
    assert.equal(clearLan.status, 200);
    assert.deepEqual(await clearLan.json(), { ok: true, lanAddress: "" });

    // Switching to 1.20.6 when active world is NEWER (26.4.1) auto-selects the exact matching 1.20.6 world
    await fs.promises.writeFile(
      path.join(tmpDataDir, "world", "level.dat"),
      buildTestLevelDat({ versionName: "26.4.1", dataVersion: 5000 })
    );
    await fs.promises.writeFile(path.join(tmpDataDir, ".pockets-selected-level"), "world\n");
    await fs.promises.writeFile(path.join(tmpDataDir, ".pockets-running-level"), "world");
    await fs.promises.writeFile(path.join(tmpDataDir, ".pockets-running-version"), "1.21.4");
    const autoMatchSwitch = await fetch(`http://127.0.0.1:${port}/api/version`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify({ version: "1.20.6" }),
    });
    assert.equal(autoMatchSwitch.status, 200);
    const autoMatchBody = await autoMatchSwitch.json();
    assert.equal(autoMatchBody.noWorld, false);
    assert.equal(autoMatchBody.autoSelectedWorld, "world-1-20-6");
    assert.equal(autoMatchBody.selected, "1.20.6");
    assert.equal(autoMatchBody.selectedLevel, "world-1-20-6");

    // Switching to 1.19.4 when NO 1.19.4 world exists pauses cleanly with Select a World
    await fs.promises.writeFile(path.join(tmpDataDir, ".pockets-selected-level"), "world\n");
    await fs.promises.writeFile(path.join(tmpDataDir, ".pockets-running-level"), "world");
    await fs.promises.writeFile(path.join(tmpDataDir, ".pockets-running-version"), "1.21.4");
    const downgradeSwitch = await fetch(`http://127.0.0.1:${port}/api/version`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify({ version: "1.19.4" }),
    });
    assert.equal(downgradeSwitch.status, 200);
    const downgradeBody = await downgradeSwitch.json();
    assert.equal(downgradeBody.noWorld, true);
    assert.equal(downgradeBody.selected, "1.19.4");
    assert.equal(downgradeBody.selectedLevel, "");
    assert.equal(downgradeBody.noWorldReason.previousWorld, "world");
    assert.equal(downgradeBody.noWorldReason.previousWorldVersion, "26.4.1");
    assert.equal(fs.existsSync(path.join(tmpDataDir, ".pockets-no-world")), true);

    const noWorldHtml = await (await fetch(`http://127.0.0.1:${port}/`)).text();
    assert.match(noWorldHtml, /Select a world/);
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
      body: JSON.stringify({ name: "world-1-20-6", version: "1.20.6" }),
    });
    assert.equal(wakeSelect.status, 200);
    const wakeBody = await wakeSelect.json();
    assert.equal(wakeBody.restarting, true);
    assert.equal(wakeBody.version.noWorld, false);
    assert.equal(wakeBody.version.selectedLevel, "world-1-20-6");
    assert.equal(fs.existsSync(path.join(tmpDataDir, ".pockets-no-world")), false);
    assert.equal(rconCalls.length, rconCountBeforeWake, "Waking from standby uses the pause file instead of RCON");

    // Switching UP from 1.20.6 (with 1.20.6 world active) -> 1.21.4 also pauses to prevent accidental one-way upgrade
    await fs.promises.writeFile(path.join(tmpDataDir, ".pockets-running-level"), "world-1-20-6");
    await fs.promises.writeFile(path.join(tmpDataDir, ".pockets-running-version"), "1.20.6");
    const upgradePauseRes = await fetch(`http://127.0.0.1:${port}/api/version`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify({ version: "1.21.4" }),
    });
    assert.equal(upgradePauseRes.status, 200);
    const upgradePauseBody = await upgradePauseRes.json();
    assert.equal(upgradePauseBody.noWorld, true);
    assert.equal(upgradePauseBody.selected, "1.21.4");
    assert.equal(upgradePauseBody.noWorldReason.previousWorld, "world-1-20-6");
    assert.equal(upgradePauseBody.noWorldReason.mismatchKind, "older");

    // Intentional upgrade with backupName creates a playable copy before starting on the newer version
    const upgradeWithBackup = await fetch(`http://127.0.0.1:${port}/api/worlds/select`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify({ name: "world-1-20-6", backupName: "world-1-20-6-backup-1-20-6" }),
    });
    assert.equal(upgradeWithBackup.status, 200);
    const upgradeWithBackupBody = await upgradeWithBackup.json();
    assert.equal(upgradeWithBackupBody.backup, "world-1-20-6-backup-1-20-6");
    assert.equal(upgradeWithBackupBody.version.noWorld, false);
    assert.equal(fs.existsSync(path.join(tmpDataDir, "world-1-20-6-backup-1-20-6", "level.dat")), true);
    assert.match(upgradeWithBackupBody.message, /Backup saved as "world-1-20-6-backup-1-20-6"/);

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
          if (body === "save-off" || body === "stop") socket.end();
          else socket.write(encodePacket(id, 0, `ran ${body}`));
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
    const connection = { host: "127.0.0.1", port, password: "good-pw" };
    await assert.rejects(sendRconCommand({ ...connection, command: "save-off" }), {
      message: /before the command reply/, commandSent: true,
    });
    assert.equal(await sendRconCommand({ ...connection, command: "stop" }), "");
    await assert.rejects(
      () => sendRconCommand({ host: "127.0.0.1", port, password: "bad-pw", command: "stop" }),
      { message: /login failed/, commandSent: false }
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

  const reinstall = parseStartupLog(
    base + "[mc-image-helper] 09:19:57.994 INFO  : Reinstalling Minecraft due to version change from 26.4.1 to 1.21.5\n"
  );
  assert.equal(reinstall.phase, "downloading");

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
  assert.equal(failed.failed, true);
  // Output after an error shows the server moved on, so it is no longer a failed start.
  const recovered = parseStartupLog(base + "[init] [ERROR] Failed to load a setting\n[init] Starting the Minecraft server...\n");
  assert.equal(recovered.failed, false);
});

test("older worlds are marked for Upgrade on uncached latest when a newer world or pinned version exists", async () => {
  const tmpDataDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "mc-latest-upgrade-"));
  await fs.promises.mkdir(path.join(tmpDataDir, "world"), { recursive: true });
  await fs.promises.writeFile(path.join(tmpDataDir, "world", "level.dat"), buildTestLevelDat({ versionName: "26.4.1" }));
  await fs.promises.mkdir(path.join(tmpDataDir, "world-1215"), { recursive: true });
  await fs.promises.writeFile(path.join(tmpDataDir, "world-1215", "level.dat"), buildTestLevelDat({ versionName: "1.21.5" }));

  const app = createApp({
    dashboardPassword: "pw",
    host: "127.0.0.1",
    port: 0,
    dataDir: tmpDataDir,
    mcHost: "127.0.0.1",
    mcPort: 1,
    eula: "TRUE",
    version: "latest,1.21.5",
    level: "world",
  });
  const { port } = await app.start();
  try {
    const visitor = await (await fetch(`http://127.0.0.1:${port}/api/worlds`)).json();
    assert.deepEqual(visitor.worlds.map((w) => w.name), ["world"], "visitors only see the current world");
    const session = await fetch(`http://127.0.0.1:${port}/api/session`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ password: "pw" }),
    });
    const Cookie = session.headers.get("set-cookie").split(";")[0];
    const res = await (await fetch(`http://127.0.0.1:${port}/api/worlds`, { headers: { Cookie } })).json();
    const w1215 = res.worlds.find((w) => w.name === "world-1215");
    const wLatest = res.worlds.find((w) => w.name === "world");
    assert.equal(w1215.versionRelation, "older");
    assert.equal(w1215.matchingVersionId, "1.21.5");
    assert.notEqual(wLatest.versionRelation, "older");
  } finally {
    await app.stop();
    await fs.promises.rm(tmpDataDir, { recursive: true, force: true });
  }
});

test("switch previews protect saves and an explicit pause never starts a different matching world", async (t) => {
  const dataDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "mc-switch-"));
  const stops = [];
  const app = createApp({
    host: "127.0.0.1", port: 0, dataDir, level: "home", eula: "true",
    dashboardPassword: "test", rconPassword: "test", version: "1.20.6,latest,1.21.4,snapshot",
    sendRcon: async ({ command }) => stops.push(command),
  });
  const { port } = await app.start();
  t.after(async () => {
    await app.stop();
    await fs.promises.rm(dataDir, { recursive: true, force: true });
  });
  const write = (key, value) => fs.promises.writeFile(path.join(dataDir, ".pockets-" + key), value);
  await write("latest-version", "1.21.4");
  await write("running-version", "1.20.6");
  await write("running-level", "home");
  for (const [name, versionName] of [["home", "1.20.6"], ["other", "1.21.4"]]) {
    await fs.promises.mkdir(path.join(dataDir, name));
    await fs.promises.writeFile(path.join(dataDir, name, "level.dat"), buildTestLevelDat({ versionName }));
  }
  const base = `http://127.0.0.1:${port}/api/`;
  const headers = { "Content-Type": "application/json" };
  const post = (route, payload) => fetch(base + route, { method: "POST", headers, body: JSON.stringify(payload) });
  const session = await post("session", { password: "test" });
  headers.Cookie = session.headers.get("set-cookie").split(";")[0];

  const data = await (await fetch(base + "worlds", { headers })).json();
  assert.equal(data.resolvedVersions.latest, "1.21.4");
  assert.equal(data.resolvedVersions.snapshot, "snapshot");
  const other = data.worlds.find((w) => w.name === "other");
  assert.deepEqual(other.relations, { "1.20.6": "newer", latest: "match", "1.21.4": "match", snapshot: "unknown" });
  const preview = { saved: other.mcVersion, activeLevel: data.activeLevel, paused: false, target: "1.20.6" };
  const downgrade = await post("worlds/select", { name: "other", version: "1.20.6", preview });
  assert.equal(downgrade.status, 409);
  const stale = await post("worlds/select", { name: "other", version: "latest", preview });
  assert.equal(stale.status, 409);
  const wrongWorld = await post("version", { version: "1.21.4", pauseForUpgrade: "other" });
  assert.equal(wrongWorld.status, 409);
  assert.deepEqual(stops, []);

  const pause = await post("version", { version: "1.21.4", pauseForUpgrade: "home" });
  assert.equal((await pause.json()).noWorld, true);
  assert.deepEqual(stops, ["stop"]);
  const upgrade = {
    name: "home", version: "1.21.4", backupName: "home-backup",
    preview: { saved: "1.20.6", activeLevel: "", paused: true, target: "1.21.4" },
  };
  assert.equal((await post("worlds/select", upgrade)).status, 409);
  assert.equal(fs.existsSync(path.join(dataDir, "home-backup")), false);
  await write("running-level", "");
  await write("running-version", "1.21.4");
  const result = await (await post("worlds/select", upgrade)).json();
  assert.equal(result.backup, "home-backup");
  assert.equal(result.version.selectedLevel, "home");
  assert.equal(result.version.selectedVersion, "1.21.4");
  assert.equal(result.version.noWorld, false);
  assert.deepEqual(stops, ["stop"]);
});

test("live setting parsers handle server.properties, player lists, and log commands without chat spoofing", () => {
  assert.deepEqual(
    parseServerProperties([
      "#Minecraft server properties",
      "difficulty=3",
      "gamemode=1",
      "max-players=12",
      "white-list=true",
    ].join("\n")),
    { difficulty: "hard", mode: "creative", maxPlayers: "12", whitelistEnabled: true, motd: null }
  );
  assert.deepEqual(
    parseServerProperties("difficulty=peaceful\ngamemode=adventure\nwhite-list=false\nmax-players=invalid\n"),
    { difficulty: "peaceful", mode: "adventure", maxPlayers: null, whitelistEnabled: false, motd: null }
  );
  assert.equal(parseServerProperties("motd=\\u00a7aCastle\\: Home\\nSecond line").motd, "Castle: Home\nSecond line");

  const ops = parsePlayerListJson(JSON.stringify([
    { uuid: "8667ba71-b85a-4004-af54-457a9734eed7", name: "Steve", level: 4 },
    { uuid: "8667ba71b85a4004af54457a9734eed7", name: "Steve", level: 4 },
    { uuid: "ec561538-f3fd-461d-aff5-086b22154bce", name: "Alex", level: 4 },
  ]));
  assert.equal(ops.count, 2);
  assert.equal(ops.names.has("steve"), true);
  assert.equal(ops.uuids.has("8667ba71b85a4004af54457a9734eed7"), true);
  assert.equal(parsePlayerListJson("[]").count, 0);
  assert.equal(parsePlayerListJson(""), null);

  assert.deepEqual(
    parseLiveLogLine("[18:20:01] [Server thread/INFO]: [Steve: The difficulty has been set to Hard]"),
    { type: "difficulty", value: "hard" }
  );
  assert.deepEqual(
    parseLiveLogLine("[18:20:05 INFO]: The default game mode is now Creative Mode"),
    { type: "mode", value: "creative" }
  );
  assert.deepEqual(
    parseLiveLogLine("[18:20:06] [Server thread/INFO] [minecraft/MinecraftServer]: [Rcon: The difficulty has been set to Peaceful]"),
    { type: "difficulty", value: "peaceful" }
  );
  assert.deepEqual(
    parseLiveLogLine("[18:25:00] [Server thread/INFO]: Stopping the server"),
    { type: "reset" }
  );
  // Chat messages and /say must not spoof server command output.
  assert.equal(
    parseLiveLogLine("[18:20:02] [Async Chat Thread - #0/INFO]: <Steve> The difficulty has been set to Hard"),
    null
  );
  assert.equal(
    parseLiveLogLine("[18:20:03] [Server thread/INFO]: <Steve> The difficulty has been set to Hard"),
    null
  );
  assert.equal(
    parseLiveLogLine("[18:20:04] [Server thread/INFO]: [Steve] The difficulty has been set to Hard"),
    null
  );
});

test("in-game ops, whitelist, difficulty, and game mode changes reflect live in status, badges, and HTML", async (t) => {
  const dataDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "mc-live-settings-"));
  const mockMc = await startMockMinecraftServer({
    version: { name: "1.21.4", protocol: 769 },
    players: {
      max: 16,
      online: 1,
      sample: [{ name: "Steve", id: "8667ba71-b85a-4004-af54-457a9734eed7" }],
    },
    description: { text: "Live settings test" },
  });
  const mcPort = mockMc.port;

  const app = createApp({
    host: "127.0.0.1",
    port: 0,
    dataDir,
    mcHost: "127.0.0.1",
    mcPort,
    eula: "true",
    mode: "survival",
    difficulty: "normal",
    maxPlayers: "20",
    ops: "",
    whitelist: "",
    playitSecretKey: "secret-key",
    playitAddress: "play.example.test",
    statusCacheTtlMs: 0,
    presenceIntervalMs: 0,
  });
  const { port } = await app.start();
  t.after(async () => {
    await app.stop();
    await mockMc.close();
    await fs.promises.rm(dataDir, { recursive: true, force: true });
  });

  // Baseline before in-game changes: defaults from Pockets env vars, maxPlayers from live ping.
  const initialStatus = await (await fetch(`http://127.0.0.1:${port}/api/status`)).json();
  assert.equal(initialStatus.config.mode, "survival");
  assert.equal(initialStatus.config.difficulty, "normal");
  assert.equal(initialStatus.config.maxPlayers, "16");
  assert.equal(initialStatus.config.opsCount, 0);
  assert.equal(initialStatus.config.whitelistEnabled, false);
  assert.equal(initialStatus.config.whitelistCount, 0);
  assert.equal(initialStatus.presence.online[0].op, false);

  // Simulate in-game /op, /whitelist on + add, /difficulty hard, and /defaultgamemode creative.
  await fs.promises.writeFile(
    path.join(dataDir, "ops.json"),
    JSON.stringify([{ uuid: "8667ba71-b85a-4004-af54-457a9734eed7", name: "Steve", level: 4 }])
  );
  await fs.promises.writeFile(
    path.join(dataDir, "whitelist.json"),
    JSON.stringify([
      { uuid: "8667ba71-b85a-4004-af54-457a9734eed7", name: "Steve" },
      { uuid: "ec561538-f3fd-461d-aff5-086b22154bce", name: "Alex" },
    ])
  );
  await fs.promises.writeFile(
    path.join(dataDir, "server.properties"),
    "difficulty=normal\ngamemode=survival\nmax-players=16\nwhite-list=true\n"
  );
  await fs.promises.mkdir(path.join(dataDir, "logs"), { recursive: true });
  const latestLog = path.join(dataDir, "logs", "latest.log");
  await fs.promises.writeFile(
    latestLog,
    [
      "[18:00:00] [Server thread/INFO]: Starting minecraft server version 1.21.4",
      "[18:05:10] [Server thread/INFO]: [Steve: The difficulty has been set to Hard]",
      "[18:05:12] [Server thread/INFO]: [Steve: The default game mode is now Creative Mode]",
      "",
    ].join("\n")
  );

  const liveStatus = await (await fetch(`http://127.0.0.1:${port}/api/status`)).json();
  assert.equal(liveStatus.config.difficulty, "hard");
  assert.equal(liveStatus.config.difficultyOverridden, true);
  assert.equal(liveStatus.config.mode, "creative");
  assert.equal(liveStatus.config.modeOverridden, true);
  assert.equal(liveStatus.config.opsCount, 1);
  assert.equal(liveStatus.config.whitelistEnabled, true);
  assert.equal(liveStatus.config.whitelistCount, 2);
  assert.equal(liveStatus.presence.online[0].op, true);

  const html = await (await fetch(`http://127.0.0.1:${port}/`)).text();
  assert.match(html, /<option value="creative" selected>/);
  assert.match(html, /<option value="hard" selected>/);
  assert.match(html, /id="tunnel-whitelist-text">Whitelist enabled \(2 players\)<\/span>/);
  // Locked status and HTML must never expose offline player lists.
  assert.equal(liveStatus.access, undefined);
  assert.doesNotMatch(html, /data-player="Alex"/);

  // Simulate /deop Steve, /whitelist off, and server stop (which resets transient in-game difficulty/mode).
  await fs.promises.writeFile(path.join(dataDir, "ops.json"), "[]");
  await fs.promises.writeFile(
    path.join(dataDir, "server.properties"),
    "difficulty=normal\ngamemode=survival\nmax-players=16\nwhite-list=false\n"
  );
  await fs.promises.appendFile(latestLog, "[18:10:00] [Server thread/INFO]: Stopping the server\n");

  const afterStop = await (await fetch(`http://127.0.0.1:${port}/api/status`)).json();
  assert.equal(afterStop.config.difficulty, "normal");
  assert.equal(afterStop.config.difficultyOverridden, false);
  assert.equal(afterStop.config.mode, "survival");
  assert.equal(afterStop.config.modeOverridden, false);
  assert.equal(afterStop.config.opsCount, 0);
  assert.equal(afterStop.config.whitelistEnabled, false);
  assert.equal(afterStop.presence.online[0].op, false);
});

test("unlocked dashboard controls update difficulty, mode, whitelist, and ops via RCON and persist settings", async (t) => {
  const dataDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "mc-ui-controls-"));
  const mockMc = await startMockMinecraftServer({
    version: { name: "1.21.4", protocol: 769 },
    players: {
      max: 20,
      online: 1,
      sample: [{ name: "Steve", id: "8667ba71-b85a-4004-af54-457a9734eed7" }],
    },
    description: { text: "Controls test" },
  });
  const rconCalls = [];
  let opsEntries = [];
  let wlEntries = [];
  let wlOn = false;
  let rconOnline = true;

  const syncMockFiles = async () => {
    await fs.promises.writeFile(path.join(dataDir, "ops.json"), JSON.stringify(opsEntries));
    await fs.promises.writeFile(path.join(dataDir, "whitelist.json"), JSON.stringify(wlEntries));
    await fs.promises.writeFile(
      path.join(dataDir, "server.properties"),
      `difficulty=normal\ngamemode=survival\nmax-players=20\nwhite-list=${wlOn ? "true" : "false"}\n`
    );
  };
  await syncMockFiles();

  const app = createApp({
    host: "127.0.0.1",
    port: 0,
    dataDir,
    mcHost: "127.0.0.1",
    mcPort: mockMc.port,
    eula: "true",
    dashboardPassword: "secret",
    rconPassword: "rcon-secret",
    mode: "survival",
    difficulty: "normal",
    statusCacheTtlMs: 0,
    presenceIntervalMs: 0,
    sendRcon: async ({ command }) => {
      if (!rconOnline) throw new Error("ECONNREFUSED");
      rconCalls.push(command);
      if (command === "whitelist on") {
        wlOn = true;
        await syncMockFiles();
        return "Whitelist is now turned on";
      }
      if (command === "whitelist off") {
        wlOn = false;
        await syncMockFiles();
        return "Whitelist is now turned off";
      }
      if (command === "whitelist add GhostUser") {
        return "That player does not exist";
      }
      if (command.startsWith("whitelist add ")) {
        const name = command.slice("whitelist add ".length);
        wlEntries.push({ uuid: "ec561538-f3fd-461d-aff5-086b22154bce", name });
        await syncMockFiles();
        return `Added ${name} to the whitelist`;
      }
      if (command.startsWith("whitelist remove ")) {
        const name = command.slice("whitelist remove ".length);
        wlEntries = wlEntries.filter((e) => e.name.toLowerCase() !== name.toLowerCase());
        await syncMockFiles();
        return `Removed ${name} from the whitelist`;
      }
      if (command.startsWith("op ")) {
        const name = command.slice("op ".length);
        opsEntries.push({ uuid: "8667ba71-b85a-4004-af54-457a9734eed7", name, level: 4 });
        await syncMockFiles();
        return `Made ${name} a server operator`;
      }
      if (command.startsWith("deop ")) {
        const name = command.slice("deop ".length);
        opsEntries = opsEntries.filter((e) => e.name.toLowerCase() !== name.toLowerCase());
        await syncMockFiles();
        return `Made ${name} no longer a server operator`;
      }
      return "OK";
    },
  });
  const { port } = await app.start();
  t.after(async () => {
    await app.stop();
    await mockMc.close();
    await fs.promises.rm(dataDir, { recursive: true, force: true });
  });

  const base = `http://127.0.0.1:${port}/api/`;
  // Locked mutations are rejected.
  const lockedRes = await fetch(base + "settings", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ difficulty: "hard" }),
  });
  assert.equal(lockedRes.status, 401);

  // Unlock session.
  const headers = { "Content-Type": "application/json" };
  const session = await fetch(base + "session", {
    method: "POST",
    headers,
    body: JSON.stringify({ password: "secret" }),
  });
  assert.equal(session.status, 200);
  headers.Cookie = session.headers.get("set-cookie").split(";")[0];

  const post = (route, payload) => fetch(base + route, { method: "POST", headers, body: JSON.stringify(payload) });

  // Prime presence with online Steve.
  const beforeStatus = await (await fetch(base + "status", { headers })).json();
  assert.deepEqual(beforeStatus.access, { ops: [], whitelist: [] });
  assert.equal(beforeStatus.presence.online[0].op, false);

  // Update difficulty & game mode via /api/settings.
  const badDiff = await post("settings", { difficulty: "nightmare" });
  assert.equal(badDiff.status, 400);

  const setDiff = await post("settings", { difficulty: "hard" });
  assert.equal(setDiff.status, 200);
  const setDiffBody = await setDiff.json();
  assert.equal(setDiffBody.appliedLive, true);
  assert.equal(setDiffBody.config.difficulty, "hard");
  assert.equal(setDiffBody.config.difficultyOverridden, false);
  assert.equal((await fs.promises.readFile(path.join(dataDir, ".pockets-selected-difficulty"), "utf8")).trim(), "hard");

  const setMode = await post("settings", { mode: "creative" });
  assert.equal(setMode.status, 200);
  assert.equal((await setMode.json()).config.mode, "creative");
  assert.equal((await fs.promises.readFile(path.join(dataDir, ".pockets-selected-mode"), "utf8")).trim(), "creative");

  // Manage whitelist & operators via /api/access.
  const badPlayer = await post("access", { action: "op-add", player: "Steve; stop" });
  assert.equal(badPlayer.status, 400);

  const missingPlayer = await post("access", { action: "whitelist-add", player: "GhostUser" });
  assert.equal(missingPlayer.status, 400);

  const addWl = await post("access", { action: "whitelist-add", player: "Alex" });
  assert.equal(addWl.status, 200);
  assert.deepEqual((await addWl.json()).access.whitelist, ["Alex"]);

  const toggleOn = await post("access", { action: "whitelist-toggle", enabled: true });
  assert.equal(toggleOn.status, 200);
  const toggleOnBody = await toggleOn.json();
  assert.equal(toggleOnBody.config.whitelistEnabled, true);
  assert.equal(toggleOnBody.config.whitelistCount, 1);

  const addOp = await post("access", { action: "op-add", player: "Steve" });
  assert.equal(addOp.status, 200);
  const addOpBody = await addOp.json();
  assert.equal(addOpBody.config.opsCount, 1);
  assert.deepEqual(addOpBody.access.ops, ["Steve"]);
  assert.equal(addOpBody.presence.online[0].op, true);

  // Unlocked SSR includes chips; removing updates immediately.
  const unlockedHtml = await (await fetch(`http://127.0.0.1:${port}/`, { headers })).text();
  assert.match(unlockedHtml, /data-access-remove="whitelist" data-player="Alex"/);
  assert.match(unlockedHtml, /data-access-remove="op" data-player="Steve"/);

  const rmOp = await post("access", { action: "op-remove", player: "Steve" });
  assert.equal(rmOp.status, 200);
  assert.equal((await rmOp.json()).presence.online[0].op, false);

  const rmWl = await post("access", { action: "whitelist-remove", player: "Alex" });
  assert.equal(rmWl.status, 200);
  assert.deepEqual((await rmWl.json()).access.whitelist, []);

  // When server RCON is offline, settings still persist for next boot while access returns 409.
  rconOnline = false;
  const offlineDiff = await post("settings", { difficulty: "peaceful" });
  assert.equal(offlineDiff.status, 200);
  assert.equal((await offlineDiff.json()).appliedLive, false);
  assert.equal((await fs.promises.readFile(path.join(dataDir, ".pockets-selected-difficulty"), "utf8")).trim(), "peaceful");

  const offlineAccess = await post("access", { action: "whitelist-toggle", enabled: false });
  assert.equal(offlineAccess.status, 409);

  assert.deepEqual(rconCalls, [
    "difficulty hard",
    "defaultgamemode creative",
    "whitelist add GhostUser",
    "whitelist add Alex",
    "whitelist on",
    "op Steve",
    "deop Steve",
    "whitelist remove Alex",
  ]);
});

test("worlds download as a zip the importer accepts, and the running world is copied with saving paused", async (t) => {
  const dataDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "mc-export-"));
  // One file above the in-memory limit exercises the streamed path.
  const large = Buffer.alloc(17 * 1024 * 1024, "minecraft");
  for (const name of ["world", "castle"]) {
    await fs.promises.mkdir(path.join(dataDir, name, "region"), { recursive: true });
    await fs.promises.writeFile(path.join(dataDir, name, "level.dat"), buildTestLevelDat({ versionName: "1.21.4" }));
    await fs.promises.writeFile(path.join(dataDir, name, "session.lock"), "lock");
    await fs.promises.writeFile(path.join(dataDir, name, "region", "r.0.0.mca"), "region-bytes");
    await fs.promises.writeFile(path.join(dataDir, name, "region", "r.1.0.mca"), large);
  }
  const commands = [];
  const app = createApp({
    host: "127.0.0.1", port: 0, dataDir, mcHost: "127.0.0.1", mcPort: 1, eula: "true",
    dashboardPassword: "pw", rconPassword: "r", presenceIntervalMs: 0,
    sendRcon: async ({ command }) => {
      commands.push(command);
      return "";
    },
  });
  const { port } = await app.start();
  t.after(async () => {
    await app.stop();
    await fs.promises.rm(dataDir, { recursive: true, force: true });
  });
  const base = `http://127.0.0.1:${port}/api/`;
  const post = (route, headers = {}, body = "{}") =>
    fetch(base + route, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body });

  assert.equal((await post("worlds/castle/export")).status, 401);
  const session = await post("session", {}, JSON.stringify({ password: "pw" }));
  const auth = { Cookie: session.headers.get("set-cookie").split(";")[0] };
  assert.equal((await post("worlds/castle/export", { ...auth, "Sec-Fetch-Site": "cross-site" })).status, 403);
  assert.equal((await post("worlds/missing/export", auth)).status, 404);
  assert.equal((await post("worlds/..%2F..%2Fetc/export", auth)).status, 400);

  for (const name of ["castle", "world"]) {
    commands.length = 0;
    const { url } = await (await post(`worlds/${name}/export`, auth)).json();
    assert.deepEqual(commands, name === "world" ? ["save-off", "save-all flush", "save-on"] : []);
    assert.equal((await fetch(`http://127.0.0.1:${port}${url}`)).status, 401);
    const res = await fetch(`http://127.0.0.1:${port}${url}`, { headers: auth });
    assert.equal(res.headers.get("content-type"), "application/zip");
    assert.match(res.headers.get("content-disposition"), new RegExp(`filename="${name}-\\d{4}-\\d\\d-\\d\\d\\.zip"`));
    const zipPath = path.join(dataDir, `${name}.zip`);
    await fs.promises.writeFile(zipPath, Buffer.from(await res.arrayBuffer()));
    assert.equal((await fetch(`http://127.0.0.1:${port}${url}`, { headers: auth })).status, 404, "links work once");

    await importWorldFromZip({ zipPath, dataDir, worldName: `${name}-copy`, activeLevel: "world" });
    const copy = path.join(dataDir, `${name}-copy`);
    assert.equal(await fs.promises.readFile(path.join(copy, "region", "r.0.0.mca"), "utf8"), "region-bytes");
    assert.ok(large.equals(await fs.promises.readFile(path.join(copy, "region", "r.1.0.mca"))));
    assert.equal(fs.existsSync(path.join(copy, "session.lock")), false);
  }
  assert.equal(fs.existsSync(path.join(dataDir, ".world-exports")), false, "temporary copies are removed");

});

test("saving is turned back on if the dashboard stopped while copying a running world", async () => {
  const dataDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "mc-export-recover-"));
  await fs.promises.mkdir(path.join(dataDir, ".world-exports", "leftover"), { recursive: true });
  const commands = [];
  const app = createApp({
    host: "127.0.0.1", port: 0, dataDir, mcHost: "127.0.0.1", mcPort: 1, eula: "true", rconPassword: "r",
    presenceIntervalMs: 0, sendRcon: async ({ command }) => { commands.push(command); return ""; },
  });
  await app.start();
  try {
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.deepEqual(commands, ["save-on"]);
    assert.equal(fs.existsSync(path.join(dataDir, ".world-exports")), false);
  } finally {
    await app.stop();
    await fs.promises.rm(dataDir, { recursive: true, force: true });
  }
});

test("the message of the day names the server unless it is a default", () => {
  const title = (motd) => renderDashboardHtml({ eulaAccepted: true, motd }, "localhost:1").match(/<h1[^>]*>([^<]*)</)[1];
  assert.equal(title("Castle Club\nWelcome"), "Castle Club");
  assert.equal(title("A Minecraft Server powered by Pockets"), "Minecraft Java Server");
  assert.equal(title(""), "Minecraft Java Server");

  const enabledHtml = renderDashboardHtml({ eulaAccepted: true, motd: "Oakridge SMP" }, "localhost:1");
  assert.match(enabledHtml, /class="motd-row">[\s\S]*?<p id="motd"[^>]*>[\s\S]*?id="motd-edit-btn"[^>]*admin-only/);
  assert.match(enabledHtml, /id="motd-dialog"/);
  assert.match(enabledHtml, /worldNotice\.dataset\.startupWarn/);
  const setupHtml = renderDashboardHtml({ eulaAccepted: false }, "localhost:1");
  assert.doesNotMatch(setupHtml, /id="motd-edit-btn"/);
});

test("the header and MOTD editor agree before and after polling and preserve unchanged messages", async () => {
  const stock = "A Minecraft Server powered by Pockets";
  const fallback = "Minecraft Java Server";
  for (const [motd, title, subtitle] of [
    [stock, fallback, stock],
    ["A Minecraft Server", fallback, "A Minecraft Server"],
    ["Castle Club", "Castle Club", ""],
    ["Castle Club\nWelcome", "Castle Club", "Welcome"],
    [stock + "\nWelcome", stock, "Welcome"],
    ["", fallback, ""],
  ]) {
    const html = renderDashboardHtml({ eulaAccepted: true, motd }, "localhost:18806");
    assert.equal(html.match(/<h1 id="server-name">([^<]*)/)[1], title);
    assert.equal(html.match(/<p id="motd" class="motd">([^<]*)/)[1], subtitle);

    const script = html.match(/<script>([\s\S]*?)<\/script>/)[1];
    const sent = [];
    const context = {
      document: { getElementById: () => ({ focus() {}, select() {}, showModal() {}, close() {} }) },
      lastOnline: true, pendingSwitch: null, setInlineNotice() {},
      fetch: async (url, opts) => {
        sent.push(JSON.parse(opts.body));
        return { ok: true, json: async () => ({}) };
      },
    };
    const handlers = script.slice(script.indexOf("function motdFields("), script.indexOf("function setPageTitle("))
      + script.slice(script.indexOf("function openMotdEditor("), script.indexOf("if (motdEditBtn) motdEditBtn.addEventListener"));
    require("node:vm").runInNewContext(handlers, context);
    assert.equal(context.applyServerName(motd), subtitle);
    assert.equal(context.serverNameEl.textContent, title);
    context.openMotdEditor();
    assert.equal(context.motdLine1.value, title);
    assert.equal(context.motdLine2.value, subtitle);
    await context.submitMotd(false);
    assert.deepEqual(sent.pop(), { motd, restart: false });

    if (motd === stock) {
      context.motdLine1.value = "Forest SMP";
      await context.submitMotd(true);
      assert.deepEqual(sent.pop(), { motd: "Forest SMP\n" + stock, restart: true });
      context.motdLine1.value = "";
      context.motdLine2.value = "Welcome";
      await context.submitMotd(false);
      assert.equal(sent.pop().motd, fallback + "\nWelcome");
      context.motdLine2.value = "";
      await context.submitMotd(false);
      assert.equal(sent.pop().motd, "");
    }
  }
});

test("normalizeMotdInput validates and normalizes single and two-line messages", () => {
  assert.equal(normalizeMotdInput("  Oakridge SMP  "), "Oakridge SMP");
  assert.equal(normalizeMotdInput("Oakridge SMP\r\n  Cozy survival  \r\n"), "Oakridge SMP\nCozy survival");
  assert.equal(normalizeMotdInput("   \n  "), "");
  assert.equal(normalizeMotdInput("Line\x00One\nLine\x07Two"), "LineOne\nLineTwo");
  assert.throws(() => normalizeMotdInput(42), /string/i);
  assert.throws(() => normalizeMotdInput("One\nTwo\nThree"), /two lines/i);
  assert.throws(() => normalizeMotdInput("a".repeat(121)), /120 characters/i);
});

test("unlocked dashboard updates message of the day via /api/motd with optional restart and env override", async (t) => {
  const dataDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "mc-motd-"));
  await fs.promises.writeFile(
    path.join(dataDir, "server.properties"),
    "motd=Original Realm\n",
    "utf8"
  );

  let fakeMcMotd = "Original Realm";
  const fakeMc = net.createServer((socket) => {
    let buffer = Buffer.alloc(0);
    socket.on("data", (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      if (buffer.length > 5 && buffer.includes(Buffer.from([0x01, 0x00]))) {
        const statusJson = JSON.stringify({
          version: { name: "1.21.5", protocol: 770 },
          players: { max: 20, online: 0, sample: [] },
          description: { text: fakeMcMotd },
        });
        const strBuf = Buffer.from(statusJson, "utf8");
        const payload = Buffer.concat([encodeVarInt(strBuf.length), strBuf]);
        socket.write(packMcPacket(0x00, payload));
        socket.end();
      }
    });
  });
  await new Promise((resolve) => fakeMc.listen(0, "127.0.0.1", resolve));
  const mcPort = fakeMc.address().port;

  const rconCalls = [];
  let rconOnline = true;
  const app = createApp({
    host: "127.0.0.1",
    port: 0,
    dataDir,
    mcHost: "127.0.0.1",
    mcPort,
    eula: "true",
    motd: "Env Default Realm",
    dashboardPassword: "pw",
    rconPassword: "rcon",
    statusCacheTtlMs: 0,
    presenceIntervalMs: 0,
    sendRcon: async ({ command }) => {
      if (!rconOnline) throw new Error("RCON offline");
      rconCalls.push(command);
      return "Stopping the server";
    },
  });
  const { port } = await app.start();
  t.after(async () => {
    await app.stop();
    await new Promise((resolve) => fakeMc.close(resolve));
    await fs.promises.rm(dataDir, { recursive: true, force: true });
  });

  const base = `http://127.0.0.1:${port}/api/`;
  const post = (route, body, headers = {}) =>
    fetch(base + route, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...headers },
      body: JSON.stringify(body),
    });

  // Auth, method, and CSRF checks
  assert.equal((await fetch(base + "motd")).status, 405);
  assert.equal((await post("motd", { motd: "Blocked" })).status, 401);

  const unlock = await post("session", { password: "pw" });
  assert.equal(unlock.status, 200);
  const auth = { Cookie: unlock.headers.get("set-cookie").split(";")[0] };
  assert.equal((await post("motd", { motd: "Blocked" }, { ...auth, "Sec-Fetch-Site": "cross-site" })).status, 403);
  assert.equal((await post("motd", { motd: "One\nTwo\nThree" }, auth)).status, 400);

  // Populate live status cache before saving for later
  const initStatus = await (await fetch(base + "status")).json();
  assert.equal(initStatus.config.motd, "Original Realm");
  assert.equal(initStatus.config.motdPendingRestart, false);

  // Save for later (restart: false) persists file without calling RCON stop
  const saveLater = await post("motd", { motd: "Oakridge SMP\nCozy survival", restart: false }, auth);
  assert.equal(saveLater.status, 200);
  const laterBody = await saveLater.json();
  assert.equal(laterBody.restarting, false);
  assert.equal(laterBody.configuredMotd, "Oakridge SMP\nCozy survival");
  assert.equal(laterBody.config.motdPendingRestart, true);
  assert.deepEqual(rconCalls, []);
  assert.equal(
    await fs.promises.readFile(path.join(dataDir, ".pockets-selected-motd"), "utf8"),
    "Oakridge SMP\nCozy survival\n"
  );
  assert.equal(
    await fs.promises.readFile(path.join(dataDir, ".pockets-env-motd"), "utf8"),
    "Env Default Realm\n"
  );

  // Save & restart triggers RCON stop and clears stale previous startup errors
  await fs.promises.writeFile(path.join(dataDir, ".pockets-prev-startup.log"), "[ERROR] Old failure\n", "utf8");
  const saveRestart = await post("motd", { motd: "Castle Club\nSeason 2", restart: true }, auth);
  assert.equal(saveRestart.status, 200);
  const restartBody = await saveRestart.json();
  assert.equal(restartBody.restarting, true);
  assert.equal(restartBody.configuredMotd, "Castle Club\nSeason 2");
  assert.deepEqual(rconCalls, ["stop"]);
  assert.equal(fs.existsSync(path.join(dataDir, ".pockets-prev-startup.log")), false);

  // Once server restarts with new MOTD, pending restart clears
  fakeMcMotd = "Castle Club\nSeason 2";
  const afterRestart = await (await fetch(base + "status")).json();
  assert.equal(afterRestart.config.motd, "Castle Club\nSeason 2");
  assert.equal(afterRestart.config.motdPendingRestart, false);

  // Empty MOTD clears the dashboard override (falls back to env/default)
  rconOnline = false;
  const resetRes = await post("motd", { motd: "   ", restart: true }, auth);
  assert.equal(resetRes.status, 200);
  const resetBody = await resetRes.json();
  assert.equal(resetBody.restarting, false);
  assert.equal(resetBody.configuredMotd, "Env Default Realm");
  assert.equal(fs.existsSync(path.join(dataDir, ".pockets-selected-motd")), false);

  // Changing MOTD env var supersedes a saved dashboard override
  await fs.promises.writeFile(path.join(dataDir, ".pockets-selected-motd"), "Old Override\n", "utf8");
  await fs.promises.writeFile(path.join(dataDir, ".pockets-env-motd"), "Old Env\n", "utf8");
  const envOverrideApp = createApp({
    host: "127.0.0.1",
    port: 0,
    dataDir,
    mcHost: "127.0.0.1",
    mcPort: 1,
    eula: "true",
    motd: "New Env MOTD",
    presenceIntervalMs: 0,
  });
  const envPort = (await envOverrideApp.start()).port;
  t.after(() => envOverrideApp.stop());
  const envStatus = await (await fetch(`http://127.0.0.1:${envPort}/api/status`)).json();
  assert.equal(envStatus.config.configuredMotd, "New Env MOTD");
  assert.equal(envStatus.config.motd, "New Env MOTD");
});

test("default Pockets Minecraft server-icon.png is a valid 64x64 PNG synced with docker-compose.yml", async (t) => {
  const iconPath = path.join(__dirname, "brand", "server-icon.png");
  const iconBytes = await fs.promises.readFile(iconPath);

  // Valid PNG signature + 64x64 IHDR dimensions required by Minecraft Java Edition.
  assert.ok(iconBytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])));
  assert.equal(iconBytes.subarray(12, 16).toString("ascii"), "IHDR");
  assert.equal(iconBytes.readUInt32BE(16), 64);
  assert.equal(iconBytes.readUInt32BE(20), 64);
  assert.ok(iconBytes.length < 32 * 1024);

  // Embedded base64 in docker-compose.yml matches brand/server-icon.png byte-for-byte.
  const composePath = path.resolve(__dirname, "..", "..", "docker-compose.yml");
  const compose = await fs.promises.readFile(composePath, "utf8");
  const blockMatch = compose.match(
    /if \[ -z "\$\$\{ICON:-\}" \] && \[ ! -s \/data\/server-icon\.png \]; then([\s\S]*?)\n            fi/
  );
  assert.ok(blockMatch, "docker-compose.yml should install /data/server-icon.png");
  const chunks = [...blockMatch[1].matchAll(/'([A-Za-z0-9+/=]+)'/g)].map((m) => m[1]);
  assert.ok(chunks.length > 0);
  const embedded = Buffer.from(chunks.join(""), "base64");
  assert.ok(embedded.equals(iconBytes), "embedded server-icon.png base64 should match brand/server-icon.png");

  // Entrypoint snippet installs icon when missing, preserves custom icons, and respects ICON env var.
  const { execFileSync } = require("node:child_process");
  const dataDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "mc-icon-test-"));
  t.after(() => fs.promises.rm(dataDir, { recursive: true, force: true }));
  const snippet = blockMatch[0]
    .replace(/\$\$/g, "$")
    .replace(/\/data\//g, `${dataDir}/`);

  execFileSync("/bin/sh", ["-c", snippet], { env: { PATH: process.env.PATH } });
  const installed = await fs.promises.readFile(path.join(dataDir, "server-icon.png"));
  assert.ok(installed.equals(iconBytes));

  // Existing custom icon is preserved.
  const custom = Buffer.from("custom-icon-bytes");
  await fs.promises.writeFile(path.join(dataDir, "server-icon.png"), custom);
  execFileSync("/bin/sh", ["-c", snippet], { env: { PATH: process.env.PATH } });
  assert.ok((await fs.promises.readFile(path.join(dataDir, "server-icon.png"))).equals(custom));

  // Setting ICON skips installing the default icon.
  await fs.promises.rm(path.join(dataDir, "server-icon.png"));
  execFileSync("/bin/sh", ["-c", snippet], { env: { PATH: process.env.PATH, ICON: "https://example.com/icon.png" } });
  assert.equal(fs.existsSync(path.join(dataDir, "server-icon.png")), false);

  // /api/status flags the default Pockets icon so the web dashboard keeps its original grass-block icon.
  const app = createApp({
    host: "127.0.0.1",
    port: 0,
    dataDir,
    mcHost: "127.0.0.1",
    mcPort: 1,
    eula: "true",
    presenceIntervalMs: 0,
  });
  const port = (await app.start()).port;
  t.after(() => app.stop());

  await fs.promises.writeFile(path.join(dataDir, "server-icon.png"), iconBytes);
  const defaultRes = await (await fetch(`http://127.0.0.1:${port}/api/status`)).json();
  assert.equal(defaultRes.defaultServerIcon, true);

  await fs.promises.writeFile(path.join(dataDir, "server-icon.png"), custom);
  const customRes = await (await fetch(`http://127.0.0.1:${port}/api/status`)).json();
  assert.equal(customRes.defaultServerIcon, false);
});

function buildLevelDatWithDataPacks({ versionName = "1.21.5", enabled = ["vanilla"], disabled = [] } = {}) {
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
  const strList = (items) => Buffer.concat([Buffer.from([8]), intBuf(items.length), ...items.map(nbtStr)]);
  const dpCompound = Buffer.concat([
    tag(9, "Enabled", strList(enabled)),
    tag(9, "Disabled", strList(disabled)),
    Buffer.from([0]),
  ]);
  const versionCompound = Buffer.concat([
    tag(3, "Id", intBuf(4325)),
    tag(8, "Name", nbtStr(versionName)),
    Buffer.from([0]),
  ]);
  const dataCompound = Buffer.concat([
    tag(8, "LevelName", nbtStr("Datapack World")),
    tag(10, "DataPacks", dpCompound),
    tag(10, "Version", versionCompound),
    Buffer.from([0]),
  ]);
  const root = Buffer.concat([tag(10, "", Buffer.concat([tag(10, "Data", dataCompound), Buffer.from([0])]))]);
  return zlib.gzipSync(root);
}

test("datapack helpers validate pack.mcmeta, auto-unwrap nested zips, warn on mismatches, and parse RCON/log output", async (t) => {
  // Filename sanitization & validation
  assert.equal(sanitizeDatapackFilename("My Cool Pack (v2).zip"), "My-Cool-Pack-v2.zip");
  assert.equal(sanitizeDatapackFilename("folder/sub/laser_sword"), "laser_sword.zip");
  assert.equal(validateExistingDatapackName("cool_pack.zip"), "cool_pack.zip");
  assert.throws(() => validateExistingDatapackName("../evil.zip"), WorldImportError);
  assert.throws(() => validateExistingDatapackName(".hidden.zip"), WorldImportError);
  assert.equal(isSafeForRconPackName("cool_pack.zip"), true);
  assert.equal(isSafeForRconPackName('bad"pack.zip'), false);

  // pack.mcmeta parsing (classic, text component, supported_formats, 1.21.9+ min/max_format, BOM)
  const classic = parsePackMcmeta(
    '\uFEFF{"pack":{"pack_format":48,"supported_formats":[48,71],"description":{"text":"§aSuper ","extra":[{"text":"Swords"}]}}}'
  );
  assert.equal(classic.packFormat, 48);
  assert.equal(classic.minFormat, 48);
  assert.equal(classic.maxFormat, 71);
  assert.equal(classic.description, "Super Swords");

  const modern = parsePackMcmeta('{"pack":{"min_format":[88,0],"max_format":[94,0],"description":"Modern Pack"}}');
  assert.equal(modern.minFormat, 88);
  assert.equal(modern.maxFormat, 94);
  assert.equal(modern.description, "Modern Pack");

  assert.throws(() => parsePackMcmeta("{not json"), WorldImportError);
  assert.throws(() => parsePackMcmeta('{"pack":{}}'), WorldImportError);

  // RCON list parsing & log error extraction
  const enabledSet = parseRconDatapackList(
    "There are 3 data pack(s) enabled: [vanilla (built-in)], [file/swords.zip (world)], [file/my_dir (world)]"
  );
  assert.deepEqual([...enabledSet].sort(), ["my_dir", "swords.zip"]);
  const availSet = parseRconDatapackList("There are 1 more data pack(s) available: [file/disabled_pack.zip (world)]");
  assert.deepEqual([...availSet], ["disabled_pack.zip"]);

  const logChunk = [
    "[12:00:01] [Server thread/INFO]: Reloading!",
    "[12:00:01] [Server thread/ERROR]: Failed to load function custom:boom",
    "[12:00:01] [Server thread/WARN]: Couldn't parse recipe custom:bad_sword: Missing key result",
    "[12:00:02] [Server thread/INFO]: Done!",
  ].join("\n");
  const errors = parseDatapackLogErrors(logChunk);
  assert.equal(errors.length, 2);
  assert.match(errors[0], /Failed to load function custom:boom/);
  assert.match(errors[1], /Couldn't parse recipe custom:bad_sword/);

  // level.dat DataPacks parsing
  const levelMeta = parseLevelDatMetadata(
    buildLevelDatWithDataPacks({
      versionName: "1.21.5",
      enabled: ["vanilla", "file/active_pack.zip"],
      disabled: ["file/off_pack.zip"],
    })
  );
  assert.equal(levelMeta.mcVersion, "1.21.5");
  assert.deepEqual(levelMeta.datapacks, {
    enabled: ["vanilla", "file/active_pack.zip"],
    disabled: ["file/off_pack.zip"],
  });

  // Install, auto-unwrap, reject wrong zip types, and verify warnings
  const dataDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "mc-dp-unit-"));
  t.after(() => fs.promises.rm(dataDir, { recursive: true, force: true }));
  await fs.promises.mkdir(path.join(dataDir, "world"), { recursive: true });
  await fs.promises.writeFile(
    path.join(dataDir, "world", "level.dat"),
    buildLevelDatWithDataPacks({ versionName: "1.21.5", enabled: ["vanilla", "file/nested.zip"], disabled: ["file/legacy.zip"] })
  );

  // Nested zip auto-unwraps so pack.mcmeta sits at the archive root
  const nestedZipPath = path.join(dataDir, "tmp-nested.zip");
  await fs.promises.writeFile(
    nestedZipPath,
    buildTestZip([
      { name: "outer-folder/pack.mcmeta", data: '{"pack":{"pack_format":71,"description":"Nested pack"}}', deflate: true },
      { name: "outer-folder/data/demo/function/hi.mcfunction", data: "say hi\n", deflate: true },
    ])
  );
  const nestedRes = await installDatapackFromZip({
    zipPath: nestedZipPath,
    dataDir,
    worldName: "world",
    filename: "nested.zip",
  });
  assert.equal(nestedRes.unwrapped, true);
  assert.equal(nestedRes.warnings.length, 0);
  const installedZip = path.join(dataDir, "world", "datapacks", "nested.zip");
  const fh = await fs.promises.open(installedZip, "r");
  try {
    const stat = await fh.stat();
    const entries = await parseZipCentralDirectory(fh, stat.size);
    assert.ok(entries.some((e) => e.path === "pack.mcmeta"), "unwrapped zip must have pack.mcmeta at root");
    assert.ok(entries.some((e) => e.path === "data/demo/function/hi.mcfunction"));
  } finally {
    await fh.close();
  }

  // Legacy plural folders + older pack_format + worldgen trigger warnings
  const legacyZipPath = path.join(dataDir, "tmp-legacy.zip");
  await fs.promises.writeFile(
    legacyZipPath,
    buildTestZip([
      { name: "pack.mcmeta", data: '{"pack":{"pack_format":26,"description":"Old worldgen"}}' },
      { name: "data/demo/functions/tick.mcfunction", data: "say old\n" },
      { name: "data/demo/worldgen/biome/candy.json", data: "{}" },
    ])
  );
  const legacyRes = await installDatapackFromZip({
    zipPath: legacyZipPath,
    dataDir,
    worldName: "world",
    filename: "legacy.zip",
  });
  assert.equal(legacyRes.unwrapped, false);
  assert.equal(legacyRes.hasWorldgen, true);
  assert.equal(legacyRes.requiresRestart, true);
  assert.equal(legacyRes.hasLegacyFolders, true);
  assert.equal(legacyRes.warnings.length, 3);

  // Reject resource pack (assets/ only)
  const rpPath = path.join(dataDir, "tmp-rp.zip");
  await fs.promises.writeFile(
    rpPath,
    buildTestZip([
      { name: "pack.mcmeta", data: '{"pack":{"pack_format":46,"description":"Textures"}}' },
      { name: "assets/minecraft/textures/item/stick.png", data: "png" },
    ])
  );
  await assert.rejects(
    () => installDatapackFromZip({ zipPath: rpPath, dataDir, worldName: "world", filename: "rp.zip" }),
    (err) => err instanceof WorldImportError && err.statusCode === 400 && /Resource Pack/i.test(err.message)
  );

  // Reject world save
  const savePath = path.join(dataDir, "tmp-save.zip");
  await fs.promises.writeFile(
    savePath,
    buildTestZip([{ name: "myworld/level.dat", data: buildTestLevelDat() }])
  );
  await assert.rejects(
    () => installDatapackFromZip({ zipPath: savePath, dataDir, worldName: "world", filename: "save.zip" }),
    (err) => err instanceof WorldImportError && err.statusCode === 400 && /world save/i.test(err.message)
  );

  // Reject Fabric mod
  const modPath = path.join(dataDir, "tmp-mod.zip");
  await fs.promises.writeFile(
    modPath,
    buildTestZip([{ name: "fabric.mod.json", data: '{"id":"demo"}' }])
  );
  await assert.rejects(
    () => installDatapackFromZip({ zipPath: modPath, dataDir, worldName: "world", filename: "mod.zip" }),
    (err) => err instanceof WorldImportError && err.statusCode === 400 && /mod or plugin/i.test(err.message)
  );

  // List reads saved enabled/disabled state from level.dat
  const listed = await listWorldDatapacks({ dataDir, worldName: "world" });
  assert.equal(listed.datapacks.length, 2);
  const byName = Object.fromEntries(listed.datapacks.map((p) => [p.name, p]));
  assert.equal(byName["nested.zip"].enabled, true);
  assert.equal(byName["nested.zip"].stateSource, "saved");
  assert.equal(byName["legacy.zip"].enabled, false);
  assert.equal(byName["legacy.zip"].stateSource, "saved");

  // Delete cleans up file
  const delRes = await deleteWorldDatapack({ dataDir, worldName: "world", packName: "legacy.zip" });
  assert.equal(delRes.deleted, "legacy.zip");
  assert.equal(delRes.hasWorldgen, true);
  assert.equal(fs.existsSync(path.join(dataDir, "world", "datapacks", "legacy.zip")), false);
});

test("datapack log capture ignores successful toggle messages but keeps real diagnostics", () => {
  const confirmations = [
    "[15:18:52] [Server thread/INFO]: System chat: [Rcon: Disabling data pack [file/smoke.zip (world)]]",
    "[15:18:53] [Server thread/INFO]: System chat: [Rcon: Enabling data pack [file/smoke.zip (world)]]",
    "[15:18:54] [Server thread/INFO]: [Rcon: Enabled data pack [file/other.zip (world)]]",
    "Disabled data pack [file/other.zip (world)]",
  ];
  assert.deepEqual(parseDatapackLogErrors(confirmations.join("\n")), []);
  const errors = parseDatapackLogErrors([
    ...confirmations,
    "[15:18:55] [Server thread/WARN]: Data pack smoke.zip has incompatible metadata",
    "[15:18:56] [Server thread/INFO]: Failed to load function smoke:broken",
    "[15:18:56] [Server thread/INFO]: Enabling data pack [file/broken.zip (world)] failed",
    "[15:18:57] [Server thread/ERROR]: Failed to reload data packs",
  ].join("\n"));
  assert.deepEqual(errors, [
    "Data pack smoke.zip has incompatible metadata",
    "Failed to load function smoke:broken",
    "Enabling data pack [file/broken.zip (world)] failed",
    "Failed to reload data packs",
  ]);
});

test("unlocked dashboard manages datapacks via API with live RCON reload, toggle, copy, download, and log errors", async (t) => {
  const dataDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "mc-dp-api-"));
  t.after(() => fs.promises.rm(dataDir, { recursive: true, force: true }));

  await fs.promises.mkdir(path.join(dataDir, "world", "datapacks"), { recursive: true });
  await fs.promises.mkdir(path.join(dataDir, "sandbox"), { recursive: true });
  await fs.promises.mkdir(path.join(dataDir, "logs"), { recursive: true });
  await fs.promises.writeFile(path.join(dataDir, "world", "level.dat"), buildLevelDatWithDataPacks({ versionName: "1.21.5" }));
  await fs.promises.writeFile(path.join(dataDir, "sandbox", "level.dat"), buildLevelDatWithDataPacks({ versionName: "1.21.5" }));
  await fs.promises.writeFile(path.join(dataDir, ".pockets-running-level"), "world", "utf8");
  const latestLog = path.join(dataDir, "logs", "latest.log");
  await fs.promises.writeFile(latestLog, "[10:00:00] [Server thread/INFO]: Done (2.0s)!\n", "utf8");

  // Also place an unpacked folder datapack in world/datapacks to verify directory listing + zip download
  const dirPack = path.join(dataDir, "world", "datapacks", "unpacked_pack");
  await fs.promises.mkdir(path.join(dirPack, "data", "demo", "function"), { recursive: true });
  await fs.promises.writeFile(path.join(dirPack, "pack.mcmeta"), '{"pack":{"pack_format":71,"description":"Folder pack"}}');
  await fs.promises.writeFile(path.join(dirPack, "data", "demo", "function", "go.mcfunction"), "say go\n");

  const rconCommands = [];
  const enabledPacks = new Set(["unpacked_pack"]);
  const availablePacks = new Set();
  let appendReloadError = false;

  const app = createApp({
    host: "127.0.0.1",
    port: 0,
    dataDir,
    mcHost: "127.0.0.1",
    mcPort: 1,
    eula: "true",
    version: "1.21.5",
    level: "world",
    dashboardPassword: "pw",
    rconPassword: "rcon",
    datapackLogSettleMs: 0,
    presenceIntervalMs: 0,
    sendRcon: async ({ command }) => {
      rconCommands.push(command);
      if (command === "datapack list enabled") {
        const items = ["[vanilla (built-in)]", ...[...enabledPacks].map((n) => `[file/${n} (world)]`)];
        return `There are ${items.length} data pack(s) enabled: ${items.join(", ")}`;
      }
      if (command === "datapack list available") {
        if (!availablePacks.size) return "There are no more data packs available";
        const items = [...availablePacks].map((n) => `[file/${n} (world)]`);
        return `There are ${items.length} more data pack(s) available: ${items.join(", ")}`;
      }
      if (command === "reload") {
        if (appendReloadError) {
          await fs.promises.appendFile(
            latestLog,
            "[10:01:00] [Server thread/ERROR]: Failed to load function ai:broken\n",
            "utf8"
          );
          appendReloadError = false;
        }
        return "Reloading!";
      }
      const m = command.match(/^datapack (enable|disable) "file\/(.+)"$/);
      if (m) {
        const [, op, name] = m;
        const action = op === "disable" ? "Disabling" : "Enabling";
        await fs.promises.appendFile(latestLog,
          `[10:01:01] [Server thread/INFO]: System chat: [Rcon: ${action} data pack [file/${name} (world)]]\n`);
        if (op === "disable") {
          enabledPacks.delete(name);
          availablePacks.add(name);
          return `Disabled data pack [file/${name} (world)]`;
        }
        availablePacks.delete(name);
        enabledPacks.add(name);
        return `Enabled data pack [file/${name} (world)]`;
      }
      return "";
    },
  });
  const port = (await app.start()).port;
  t.after(() => app.stop());
  const base = `http://127.0.0.1:${port}/api/`;

  // Locked requests are rejected
  assert.equal((await fetch(base + "worlds/world/datapacks")).status, 401);

  const unlock = await fetch(base + "session", {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: `http://127.0.0.1:${port}` },
    body: JSON.stringify({ password: "pw" }),
  });
  assert.equal(unlock.status, 200);
  const auth = { Cookie: unlock.headers.get("set-cookie").split(";")[0], Origin: `http://127.0.0.1:${port}` };

  // Cross-site write blocked
  const xsite = await fetch(base + "worlds/world/datapacks/reload", {
    method: "POST",
    headers: { ...auth, "Sec-Fetch-Site": "cross-site" },
  });
  assert.equal(xsite.status, 403);

  // Upload a datapack to the active world -> reloads and captures latest.log error
  const aiZip = buildTestZip([
    { name: "pack.mcmeta", data: '{"pack":{"pack_format":71,"description":"AI Addition"}}', deflate: true },
    { name: "data/ai/function/broken.mcfunction", data: "invalid_cmd\n", deflate: true },
  ]);
  enabledPacks.add("ai-pack.zip");
  appendReloadError = true;
  const uploadRes = await fetch(base + "worlds/world/datapacks?filename=ai%20pack.zip", {
    method: "POST",
    headers: { ...auth, "Content-Type": "application/zip" },
    body: aiZip,
  });
  assert.equal(uploadRes.status, 201);
  const uploadBody = await uploadRes.json();
  assert.equal(uploadBody.ok, true);
  assert.equal(uploadBody.datapack.name, "ai-pack.zip");
  assert.equal(uploadBody.reloaded, true);
  assert.equal(uploadBody.reloadErrors.length, 1);
  assert.match(uploadBody.reloadErrors[0], /Failed to load function ai:broken/);

  // Re-uploading without overwrite returns 409 { exists: true }
  const dupRes = await fetch(base + "worlds/world/datapacks?filename=ai-pack.zip", {
    method: "POST",
    headers: { ...auth, "Content-Type": "application/zip" },
    body: aiZip,
  });
  assert.equal(dupRes.status, 409);
  const dupBody = await dupRes.json();
  assert.equal(dupBody.exists, true);
  assert.equal(dupBody.name, "ai-pack.zip");

  // Re-uploading with overwrite=true replaces in place
  const updRes = await fetch(base + "worlds/world/datapacks?filename=ai-pack.zip&overwrite=true", {
    method: "POST",
    headers: { ...auth, "Content-Type": "application/zip" },
    body: aiZip,
  });
  assert.equal(updRes.status, 200);
  const updBody = await updRes.json();
  assert.equal(updBody.datapack.replaced, true);

  // List worlds includes datapackCount
  const worldsRes = await (await fetch(base + "worlds", { headers: auth })).json();
  const activeWorld = worldsRes.worlds.find((w) => w.name === "world");
  assert.equal(activeWorld.datapackCount, 2);

  // List datapacks returns live RCON status
  const listRes = await (await fetch(base + "worlds/world/datapacks", { headers: auth })).json();
  assert.equal(listRes.active, true);
  assert.equal(listRes.rconAvailable, true);
  assert.equal(listRes.datapacks.length, 2);

  // Toggle disable & enable on active world
  const disRes = await fetch(base + "worlds/world/datapacks/ai-pack.zip/toggle", {
    method: "POST",
    headers: { ...auth, "Content-Type": "application/json" },
    body: JSON.stringify({ enabled: false }),
  });
  assert.equal(disRes.status, 200);
  const disabled = await disRes.json();
  assert.equal(disabled.enabled, false);
  assert.deepEqual(disabled.reloadErrors, []);
  assert.ok(rconCommands.includes('datapack disable "file/ai-pack.zip"'));

  const enRes = await fetch(base + "worlds/world/datapacks/ai-pack.zip/toggle", {
    method: "POST",
    headers: { ...auth, "Content-Type": "application/json" },
    body: JSON.stringify({ enabled: true }),
  });
  assert.equal(enRes.status, 200);
  const enabled = await enRes.json();
  assert.equal(enabled.enabled, true);
  assert.deepEqual(enabled.reloadErrors, []);

  // Copy datapack to inactive world
  const copyRes = await fetch(base + "worlds/world/datapacks/ai-pack.zip/copy", {
    method: "POST",
    headers: { ...auth, "Content-Type": "application/json" },
    body: JSON.stringify({ targetWorld: "sandbox" }),
  });
  assert.equal(copyRes.status, 200);
  assert.equal(fs.existsSync(path.join(dataDir, "sandbox", "datapacks", "ai-pack.zip")), true);

  // Toggle on inactive world is rejected cleanly with 409
  const inactiveToggle = await fetch(base + "worlds/sandbox/datapacks/ai-pack.zip/toggle", {
    method: "POST",
    headers: { ...auth, "Content-Type": "application/json" },
    body: JSON.stringify({ enabled: false }),
  });
  assert.equal(inactiveToggle.status, 409);

  // Download both .zip pack and unpacked folder pack as valid zip files
  const dlZip = await fetch(base + "worlds/world/datapacks/ai-pack.zip/download", { headers: auth });
  assert.equal(dlZip.status, 200);
  assert.equal(dlZip.headers.get("content-type"), "application/zip");
  const dlZipBuf = Buffer.from(await dlZip.arrayBuffer());
  assert.equal(dlZipBuf[0], 0x50);
  assert.equal(dlZipBuf[1], 0x4b);

  const dlDir = await fetch(base + "worlds/world/datapacks/unpacked_pack/download", { headers: auth });
  assert.equal(dlDir.status, 200);
  const dlDirPath = path.join(dataDir, "downloaded-dir.zip");
  await fs.promises.writeFile(dlDirPath, Buffer.from(await dlDir.arrayBuffer()));
  const dlFh = await fs.promises.open(dlDirPath, "r");
  try {
    const dlEntries = await parseZipCentralDirectory(dlFh, (await dlFh.stat()).size);
    assert.ok(dlEntries.some((e) => e.path === "pack.mcmeta"));
    assert.ok(dlEntries.some((e) => e.path === "data/demo/function/go.mcfunction"));
  } finally {
    await dlFh.close();
  }

  // Manual reload endpoint
  const reloadRes = await fetch(base + "worlds/world/datapacks/reload", { method: "POST", headers: auth });
  assert.equal(reloadRes.status, 200);
  assert.equal((await reloadRes.json()).reloaded, true);

  // Delete pack on active world triggers reload
  const delRes = await fetch(base + "worlds/world/datapacks/ai-pack.zip", { method: "DELETE", headers: auth });
  assert.equal(delRes.status, 200);
  const delBody = await delRes.json();
  assert.equal(delBody.deleted, "ai-pack.zip");
  assert.equal(delBody.reloaded, true);
  assert.equal(fs.existsSync(path.join(dataDir, "world", "datapacks", "ai-pack.zip")), false);
});

test("docker-compose.yml and Containerfiles use fully qualified image names for Podman compatibility", async () => {
  const repoRoot = path.resolve(__dirname, "..", "..");
  const hasExplicitRegistry = (ref) => {
    const firstSegment = ref.split("/")[0] || "";
    return firstSegment.includes(".") || firstSegment.includes(":") || firstSegment === "localhost";
  };

  const compose = await fs.promises.readFile(path.join(repoRoot, "docker-compose.yml"), "utf8");
  const composeImages = [...compose.matchAll(/^\s+image:\s*["']?([^\s"']+)["']?/gm)].map((m) => m[1]);
  assert.ok(composeImages.length > 0, "docker-compose.yml should declare at least one image");
  for (const img of composeImages) {
    assert.ok(
      hasExplicitRegistry(img),
      `docker-compose.yml image "${img}" must include an explicit registry (e.g. docker.io/) for Podman`
    );
  }

  for (const rel of ["pocket/web/Containerfile", "pocket/playit/Containerfile"]) {
    const content = await fs.promises.readFile(path.join(repoRoot, rel), "utf8");
    const fromRefs = [...content.matchAll(/^FROM\s+(?:--\S+\s+)*([^\s]+)/gim)].map((m) => m[1]);
    assert.ok(fromRefs.length > 0, `${rel} should declare a FROM image`);
    for (const ref of fromRefs) {
      if (ref.toLowerCase() === "scratch") continue;
      assert.ok(
        hasExplicitRegistry(ref),
        `${rel} FROM image "${ref}" must include an explicit registry (e.g. docker.io/) for Podman`
      );
    }
  }
});

test("normalizePlayerMessageInput and buildPlayerMessageCommands sanitize input and build safe RCON commands", () => {
  assert.deepEqual(normalizePlayerMessageInput({ message: "  Restarting\nin\t1 minute!\x07  " }), {
    message: "Restarting in 1 minute!",
    target: "",
    style: "chat",
  });
  assert.deepEqual(
    normalizePlayerMessageInput({ message: "Check spawn", target: " Steve_1 ", style: "BANNER" }),
    { message: "Check spawn", target: "Steve_1", style: "banner" }
  );

  assert.throws(() => normalizePlayerMessageInput({ message: "   " }), /Enter a message/);
  assert.throws(() => normalizePlayerMessageInput({ message: 123 }), /Enter a message/);
  assert.throws(() => normalizePlayerMessageInput({ message: "a".repeat(257) }), /at most 256/);
  assert.throws(() => normalizePlayerMessageInput({ message: "hi", target: "@a" }), /1–16/);
  assert.throws(() => normalizePlayerMessageInput({ message: "hi", target: "Steve; stop" }), /1–16/);
  assert.throws(() => normalizePlayerMessageInput({ message: "hi", style: "actionbar" }), /chat or banner/);

  const broadcastCmds = buildPlayerMessageCommands({ message: "Hey @e \"all\"", target: "", style: "chat" });
  assert.equal(broadcastCmds.length, 1);
  assert.ok(broadcastCmds[0].startsWith("tellraw @a "));
  assert.deepEqual(JSON.parse(broadcastCmds[0].slice("tellraw @a ".length)), [
    { text: "[Server] ", color: "gold" },
    { text: 'Hey @e "all"', color: "white" },
  ]);

  const whisperCmds = buildPlayerMessageCommands({ message: "Dinner is ready", target: "Alex", style: "chat" });
  assert.equal(whisperCmds.length, 1);
  assert.ok(whisperCmds[0].startsWith("tellraw Alex "));
  assert.deepEqual(JSON.parse(whisperCmds[0].slice("tellraw Alex ".length)), [
    { text: "[Server → you] ", color: "gray", italic: true },
    { text: "Dinner is ready", color: "gray", italic: true },
  ]);

  const bannerCmds = buildPlayerMessageCommands({ message: "Switching worlds soon", target: "", style: "banner" });
  assert.equal(bannerCmds.length, 3);
  assert.ok(bannerCmds[0].startsWith("tellraw @a "));
  assert.equal(
    bannerCmds[1],
    `title @a subtitle ${JSON.stringify({ text: "Switching worlds soon", color: "white" })}`
  );
  assert.equal(
    bannerCmds[2],
    `title @a title ${JSON.stringify({ text: "Server", color: "gold" })}`
  );
});

test("unlocked dashboard sends chat and banner messages to players via /api/message", async (t) => {
  const dataDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "mc-msg-"));
  const rconCalls = [];
  let rconMode = "ok";

  const app = createApp({
    host: "127.0.0.1",
    port: 0,
    dataDir,
    mcHost: "127.0.0.1",
    mcPort: 1,
    eula: "true",
    dashboardPassword: "secret",
    rconPassword: "rcon-secret",
    presenceIntervalMs: 0,
    sendRcon: async ({ command }) => {
      if (rconMode === "offline") throw new Error("ECONNREFUSED");
      rconCalls.push(command);
      if (rconMode === "no-players" && command.startsWith("tellraw ")) {
        return "No player was found";
      }
      if (rconMode === "title-fail" && command.startsWith("title ")) {
        throw new Error("Unknown command: title");
      }
      return "";
    },
  });
  const { port } = await app.start();
  t.after(async () => {
    await app.stop();
    await fs.promises.rm(dataDir, { recursive: true, force: true });
  });

  const origin = `http://127.0.0.1:${port}`;

  // Method check, cross-origin check, and locked auth check.
  const getRes = await fetch(`${origin}/api/message`);
  assert.equal(getRes.status, 405);

  const crossOriginRes = await fetch(`${origin}/api/message`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: "https://evil.example" },
    body: JSON.stringify({ message: "hi" }),
  });
  assert.equal(crossOriginRes.status, 403);

  const lockedRes = await fetch(`${origin}/api/message`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: origin },
    body: JSON.stringify({ message: "hi" }),
  });
  assert.equal(lockedRes.status, 401);

  // Unlock dashboard session.
  const login = await fetch(`${origin}/api/session`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: origin },
    body: JSON.stringify({ password: "secret" }),
  });
  assert.equal(login.status, 200);
  const cookie = login.headers.get("set-cookie").split(";")[0];
  const headers = { "Content-Type": "application/json", Origin: origin, Cookie: cookie };
  const postMessage = (body) =>
    fetch(`${origin}/api/message`, { method: "POST", headers, body: JSON.stringify(body) });

  // Dashboard HTML includes the hidden admin-only message composer and valid inline script.
  const html = await (await fetch(`${origin}/`, { headers: { Cookie: cookie } })).text();
  assert.match(html, /id="player-message-form"[^>]*class="player-message-form admin-only"[^>]*hidden/);
  const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(scriptMatch, "dashboard should include inline script");
  assert.doesNotThrow(() => new Function(scriptMatch[1]));

  // Validation errors.
  assert.equal((await postMessage({ message: "   " })).status, 400);
  assert.equal((await postMessage({ message: "hello", target: "bad name!" })).status, 400);
  assert.equal((await postMessage({ message: "hello", style: "popup" })).status, 400);

  // Broadcast chat to everyone.
  const broadcast = await postMessage({ message: "Restarting in 1 min" });
  assert.equal(broadcast.status, 200);
  const broadcastBody = await broadcast.json();
  assert.equal(broadcastBody.ok, true);
  assert.equal(broadcastBody.target, null);
  assert.equal(broadcastBody.style, "chat");
  assert.equal(broadcastBody.bannerSent, false);
  assert.equal(broadcastBody.message, "Sent to everyone in chat.");

  // Whisper to a specific player.
  const whisper = await postMessage({ message: "Come to spawn", target: "Steve", style: "chat" });
  assert.equal(whisper.status, 200);
  const whisperBody = await whisper.json();
  assert.equal(whisperBody.target, "Steve");
  assert.equal(whisperBody.message, "Sent to Steve.");

  // Banner announcement to everyone (chat + subtitle + title).
  const banner = await postMessage({ message: "World switch in 30s", style: "banner" });
  assert.equal(banner.status, 200);
  const bannerBody = await banner.json();
  assert.equal(bannerBody.style, "banner");
  assert.equal(bannerBody.bannerSent, true);
  assert.equal(bannerBody.message, "Shown on screen and sent to everyone.");

  // Banner to one player when title command fails still succeeds with chat notice.
  rconMode = "title-fail";
  const partialBanner = await postMessage({ message: "Heads up", target: "Alex", style: "banner" });
  assert.equal(partialBanner.status, 200);
  const partialBody = await partialBanner.json();
  assert.equal(partialBody.bannerSent, false);
  assert.equal(partialBody.message, "Sent in chat to Alex, but the banner failed.");

  // No matching players online returns 409 and skips title commands.
  rconMode = "no-players";
  const countBeforeEmpty = rconCalls.length;
  const emptyBroadcast = await postMessage({ message: "Anyone there?", style: "banner" });
  assert.equal(emptyBroadcast.status, 409);
  assert.match((await emptyBroadcast.json()).error, /No players are online/);
  assert.equal(rconCalls.length, countBeforeEmpty + 1);

  const missingPlayer = await postMessage({ message: "Hey", target: "GhostUser" });
  assert.equal(missingPlayer.status, 409);
  assert.match((await missingPlayer.json()).error, /GhostUser is no longer online/);

  // Server RCON offline returns 409.
  rconMode = "offline";
  const offlineRes = await postMessage({ message: "Hello" });
  assert.equal(offlineRes.status, 409);
  assert.match((await offlineRes.json()).error, /must be online/);

  assert.equal(rconCalls.filter((c) => c.startsWith("tellraw ")).length, 6);
  assert.equal(rconCalls.filter((c) => c.startsWith("title @a subtitle ")).length, 1);
  assert.equal(rconCalls.filter((c) => c.startsWith("title @a title ")).length, 1);
});

async function temporaryDashboard(t, options = {}) {
  const dataDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "mc-regression-"));
  t.after(() => fs.promises.rm(dataDir, { recursive: true, force: true }));
  const app = createApp({
    host: "127.0.0.1", port: 0, dataDir, mcHost: "127.0.0.1", mcPort: 1,
    eula: "true", dashboardPassword: "pw", rconPassword: "r", presenceIntervalMs: 0,
    sendRcon: async () => "", ...options,
  });
  const { port } = await app.start();
  t.after(() => app.stop());
  const origin = "http://127.0.0.1:" + port;
  const headers = { "Content-Type": "application/json", Origin: origin };
  const request = (url, method = "GET", body) =>
    fetch(origin + url, { method, headers, body: JSON.stringify(body) });
  const login = await request("/api/session", "POST", { password: "pw" });
  assert.equal(login.status, 200);
  headers.Cookie = login.headers.get("set-cookie").split(";")[0];
  const write = async (file, content) => {
    const dest = path.join(dataDir, file);
    await fs.promises.mkdir(path.dirname(dest), { recursive: true });
    await fs.promises.writeFile(dest, content);
  };
  return { dataDir, request, write, origin, headers };
}

test("the dashboard can dismiss a draft, abort an upload, and cancel extraction with the same import ID", async () => {
  const html = renderDashboardHtml({ eulaAccepted: true }, "192.168.1.12:8080", { passwordConfigured: true, unlocked: true });
  const script = html.match(/<script>([\s\S]*?)<\/script>/)[1];
  const start = script.indexOf("function setImportJob(");
  const events = { addEventListener(event, handler) { this[event] = handler; } };
  let resets = 0;
  const requests = [];
  const context = {
    window: { isSecureContext: false },
    crypto: { getRandomValues: require("node:crypto").randomFillSync },
    importForm: { ...events, reset() { resets++; } },
    dismissImportBtn: { ...events }, cancelImportBtn: { ...events }, importBtn: {}, quickImportBtn: {},
    fileInput: { files: [{ name: "castle.zip", size: 1024 }] }, nameInput: { value: "castle" },
    activeImport: null, worldData: { canImport: true }, worldNotice: {},
    progressWrap: { classList: { toggle() {} } }, progressLabel: {}, progressFill: { style: {} },
    setInlineNotice(el, kind, message) { el.textContent = message; },
    checkWorldFile: async () => "", formatBytes: String, showWorldPanel() {},
    XMLHttpRequest: class {
      upload = {};
      headers = {};
      open() {}
      setRequestHeader(key, value) { this.headers[key] = value; }
      send() {}
      abort() { this.onabort(); }
    },
    fetch: async (url, opts) => { requests.push([url, opts]); return { ok: true }; },
  };
  require("node:vm").runInNewContext(script.slice(start, script.indexOf("syncHeroAddress();", start)), context);
  const startImport = () => context.importForm.submit({ preventDefault() {} });
  context.dismissImportBtn.click();
  assert.equal(resets, 1);
  await startImport();
  const first = context.activeImport.xhr;
  await context.cancelImportBtn.click();
  assert.equal(context.activeImport, null);
  assert.equal(context.importBtn.disabled, false);
  assert.equal(requests.length, 0);
  await startImport();
  const second = context.activeImport.xhr;
  first.onerror();
  second.upload.onload();
  await context.cancelImportBtn.click();
  assert.equal(context.cancelImportBtn.disabled, true);
  assert.equal(requests[0][0], "/api/worlds/import/cancel?name=castle");
  assert.equal(requests[0][1].headers["X-Import-Id"], second.headers["X-Import-Id"]);
  assert.notEqual(first.headers["X-Import-Id"], second.headers["X-Import-Id"]);
  second.status = 409;
  second.responseText = JSON.stringify({ cancelled: true });
  second.onload();
  assert.equal(context.worldNotice.textContent, "Import cancelled.");
  assert.equal(resets, 3);
  assert.equal(context.activeImport, null);
  assert.equal(context.quickImportBtn.disabled, false);
});

test("aborting a partial world upload removes its temporary ZIP and frees the world name", async t => {
  const { dataDir, origin, headers } = await temporaryDashboard(t);
  const url = origin + "/api/worlds/import?name=castle";
  const staging = path.join(dataDir, ".world-imports");
  const upload = require("node:http").request(url, {
    method: "POST", headers: { ...headers, "Content-Type": "application/zip", "Content-Length": 1000000 },
  });
  upload.on("error", err => assert.equal(err.code, "ECONNRESET"));
  t.after(() => upload.destroy());
  upload.write(Buffer.alloc(1024));
  async function waitForFiles(count) {
    for (let i = 0; i < 200; i++) {
      if (fs.existsSync(staging) && fs.readdirSync(staging).length === count) return;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.fail("Expected " + count + " files in the import staging directory");
  }
  await waitForFiles(1);
  upload.destroy();
  await waitForFiles(0);
  assert.equal(fs.existsSync(path.join(dataDir, "castle")), false);
  const retry = await fetch(url, {
    method: "POST", headers, body: buildTestZip([{ name: "level.dat", data: buildTestLevelDat() }]),
  });
  assert.equal(retry.status, 201);
});

test("only the matching unlocked import can cancel before publication, and a late cancel never deletes a world", async t => {
  const { dataDir, origin, headers } = await temporaryDashboard(t);
  const url = origin + "/api/worlds/import";
  const id = "a".repeat(32);
  const auth = { ...headers, "X-Import-Id": id };
  const zip = buildTestZip([{ name: "level.dat", data: buildTestLevelDat(), deflate: true }]);
  const upload = () => fetch(url + "?name=castle", { method: "POST", headers: auth, body: zip });
  const cancel = (requestHeaders = auth) => fetch(url + "/cancel?name=castle", { method: "POST", headers: requestHeaders });
  assert.equal((await cancel({ "X-Import-Id": id })).status, 401);
  assert.equal((await cancel({ ...auth, Origin: "https://other.example" })).status, 403);

  // Cancel while verifying the staged world, without depending on the speed of extraction.
  const stat = fs.promises.stat;
  const statuses = [];
  const mock = t.mock.method(fs.promises, "stat", async (file, ...args) => {
    if (path.basename(file) === "level.dat" && path.basename(path.dirname(file)).startsWith("stage-") && !statuses.length) {
      statuses.push((await cancel({ ...auth, "X-Import-Id": "b".repeat(32) })).status);
      statuses.push((await cancel()).status);
    }
    return stat(file, ...args);
  });
  const result = await upload();
  mock.mock.restore();
  assert.deepEqual(statuses, [409, 202]);
  assert.equal(result.status, 409);
  assert.equal((await result.json()).cancelled, true);
  assert.equal(fs.existsSync(path.join(dataDir, "castle")), false);
  assert.equal((await upload()).status, 201);
  assert.equal((await cancel()).status, 409);
  assert.ok(fs.existsSync(path.join(dataDir, "castle", "level.dat")));
  assert.deepEqual(await fs.promises.readdir(path.join(dataDir, ".world-imports")), []);
});

test("cancelling during a compressed entry stops extraction and removes staged files", async t => {
  const dataDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "mc-cancel-"));
  t.after(() => fs.promises.rm(dataDir, { recursive: true, force: true }));
  const zipPath = path.join(dataDir, "world.zip");
  await fs.promises.writeFile(zipPath, buildTestZip([
    { name: "level.dat", data: buildTestLevelDat() },
    { name: "region/r.0.0.mca", data: Buffer.alloc(1024 * 1024), deflate: true },
  ]));
  const controller = new AbortController();
  const writeStream = fs.createWriteStream;
  t.mock.method(fs, "createWriteStream", (file, ...args) => {
    const stream = writeStream(file, ...args);
    if (file.endsWith(".mca")) stream.once("open", () => controller.abort());
    return stream;
  });
  await assert.rejects(importWorldFromZip({ zipPath, dataDir, worldName: "castle", signal: controller.signal }),
    { name: "AbortError" });
  assert.equal(fs.existsSync(path.join(dataDir, "castle")), false);
  assert.deepEqual(await fs.promises.readdir(path.join(dataDir, ".world-imports")), []);
});

test("a player refresh never turns a private draft into a broadcast", async () => {
  const html = renderDashboardHtml({ eulaAccepted: true }, "192.168.1.12:8080", { unlocked: true });
  const script = html.match(/<script>([\s\S]*?)<\/script>/)[1];
  // Exercise the actual inline handlers, including keyboard submission while Send is disabled.
  const composer = script.slice(script.indexOf("var playerMsgStyle ="), script.indexOf("var inviteAddress ="));
  const events = { addEventListener(name, callback) { this[name] = callback; } };
  const form = { ...events };
  const target = {
    ...events, options: [], value: "",
    set textContent(_) { this.options = []; this.value = ""; },
    appendChild(option) { this.options.push(option); },
  };
  const input = { value: "", focus() {} };
  const button = {};
  const sent = [];
  const context = {
    window: { isSecureContext: false }, crypto: {}, document: { createElement: () => ({}) },
    playerMsgTarget: target, playerMsgInput: input, playerMsgBtn: button, playerMsgForm: form,
    playerMsgStyleBtns: [], playersNotice: {}, setInlineNotice() {},
    fetch: async (url, opts) => {
      sent.push(JSON.parse(opts.body));
      return { ok: true, json: async () => ({}) };
    },
  };
  require("node:vm").runInNewContext(composer, context);
  const poll = (...names) => context.syncPlayerMsgTargets(names.map(name => ({ name })), names.length);
  poll("Alex", "Steve");
  target.value = "Alex";
  target.change();
  input.value = "private draft";
  poll("Steve");
  assert.equal(target.value, "Alex");
  assert.ok(target.options.some(o => o.value === "Alex" && o.disabled));
  assert.equal(button.disabled, true);
  form.submit({ preventDefault() {} });
  assert.deepEqual(sent, []);
  assert.equal(input.value, "private draft");
  poll();
  poll("Alex");
  assert.equal(target.value, "Alex");
  assert.equal(button.disabled, false);
  poll("Steve");
  target.value = "Steve";
  target.change();
  assert.equal(button.disabled, false);
  form.submit({ preventDefault() {} });
  assert.deepEqual(sent, [{ message: "private draft", target: "Steve", style: "chat" }]);
});

test("RCON error packets never count as delivered chat or banners", async t => {
  const calls = [];
  let replies;
  const { request } = await temporaryDashboard(t, {
    sendRcon: async ({ command }) => { calls.push(command); return replies.shift(); },
  });
  const send = () => request("/api/message", "POST", { target: "Alex", message: "Hi", style: "banner" });
  for (const error of ["Unknown or incomplete command", "Incorrect argument for command", "You do not have permission"]) {
    calls.length = 0;
    replies = [error];
    const res = await send();
    assert.equal(res.status, 502);
    assert.ok((await res.json()).error);
    assert.equal(calls.length, 1);
  }
  for (const sequence of [["", "Unknown command: title"], ["", "Subtitle sent", "No player was found"]]) {
    calls.length = 0;
    replies = [...sequence];
    const result = await (await send()).json();
    assert.equal(result.bannerSent, false);
    assert.match(result.message, /chat.*banner failed/);
    assert.equal(calls.length, sequence.length);
  }
});

test("a failed world selection keeps the upgrade pause in place until a successful retry", async t => {
  const { dataDir, request, write } = await temporaryDashboard(t, { version: "1.21.4,1.20.4" });
  await write("old/level.dat", buildTestLevelDat({ versionName: "1.20.4" }));
  await write("next/level.dat", buildTestLevelDat());
  await write(".pockets-selected-level", "old");
  await write(".pockets-selected-version", "1.21.4");
  await write(".pockets-running-level", "");
  const marker = "old\n1.20.4\n1.21.4\nolder\n";
  await write(".pockets-no-world", marker);
  const select = () => request("/api/worlds/select", "POST", {
    name: "next", version: "1.21.4",
    preview: { target: "1.21.4", saved: "1.21.4", activeLevel: "", paused: true },
  });
  const rename = fs.promises.rename;
  const mock = t.mock.method(fs.promises, "rename", async (from, to) => {
    if (to === path.join(dataDir, ".pockets-selected-level")) throw new Error("disk full");
    return rename(from, to);
  });
  assert.equal((await select()).status, 500);
  assert.equal(await fs.promises.readFile(path.join(dataDir, ".pockets-no-world"), "utf8"), marker);
  const state = await (await request("/api/version")).json();
  assert.equal(state.noWorld, true);
  assert.equal(state.rememberedLevel, "old");
  mock.mock.restore();
  assert.equal((await select()).status, 200);
  assert.equal(fs.existsSync(path.join(dataDir, ".pockets-no-world")), false);
  assert.equal((await (await request("/api/version")).json()).selectedLevel, "next");
});

test("a failed direct version and world change restores the prior selection without stopping Minecraft", async t => {
  const commands = [];
  const { dataDir, request, write } = await temporaryDashboard(t, {
    version: "1.20.4,1.21.4",
    sendRcon: async ({ command }) => commands.push(command),
  });
  await write("world/level.dat", buildTestLevelDat({ versionName: "1.20.4" }));
  await write("next/level.dat", buildTestLevelDat());
  const rename = fs.promises.rename;
  let guarded = false;
  t.mock.method(fs.promises, "rename", async (from, to) => {
    if (to === path.join(dataDir, ".pockets-selected-level")) {
      guarded = fs.existsSync(path.join(dataDir, ".pockets-no-world"));
      throw new Error("disk full");
    }
    return rename(from, to);
  });
  const result = await request("/api/worlds/select", "POST", { name: "next", version: "1.21.4" });
  assert.equal(result.status, 500);
  assert.equal(guarded, true);
  assert.deepEqual(commands, []);
  const state = await (await request("/api/version")).json();
  assert.equal(state.selected, "1.20.4");
  assert.equal(state.selectedLevel, "world");
  assert.equal(state.noWorld, false);
});

test("offline active downloads report an unreachable server without a false autosave alarm", async t => {
  // Reserve and release a local port to exercise a real RCON connection refusal.
  const server = net.createServer();
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const rconPort = server.address().port;
  const commands = [];
  const { request, write, dataDir } = await temporaryDashboard(t, {
    rconPort,
    sendRcon: options => {
      commands.push(options.command);
      return sendRconCommand(options);
    },
  });
  await new Promise(resolve => server.close(resolve));
  await write("world/level.dat", buildTestLevelDat());
  const res = await request("/api/worlds/world/export", "POST");
  assert.equal(res.status, 502);
  const body = await res.json();
  assert.equal(body.url, undefined);
  assert.match(body.error, /online|unreachable|reach Minecraft/i);
  assert.doesNotMatch(body.error, /restart|resume automatic saving/i);
  assert.deepEqual(commands, ["save-off"]);
  assert.equal(fs.existsSync(path.join(dataDir, ".world-exports")), false);
});

test("active exports fail closed on save errors, resume saving and release the snapshot lock", async t => {
  let failure;
  const commands = [];
  const { request, write } = await temporaryDashboard(t, {
    sendRcon: async ({ command }) => {
      commands.push(command);
      if (command === failure.command) {
        if (failure.reply) return failure.reply;
        throw new Error("timeout");
      }
      return "";
    },
  });
  await write("world/level.dat", buildTestLevelDat());
  const download = () => request("/api/worlds/world/export", "POST");
  for (failure of [
    { command: "save-off" }, { command: "save-all flush" },
    { command: "save-off", reply: "Unknown command" },
    { command: "save-all flush", reply: "Saving failed" },
    { command: "save-all flush", reply: "Could not save the game" },
  ]) {
    commands.length = 0;
    const res = await download();
    assert.equal(res.status, 502);
    assert.equal((await res.json()).url, undefined);
    assert.deepEqual(commands, failure.command === "save-off"
      ? ["save-off", "save-on"] : ["save-off", "save-all flush", "save-on"]);
  }
  failure = {};
  assert.equal((await download()).status, 200);
});

test("a damaged region, bad declared length or invalid empty file never publishes an imported world", async t => {
  const dataDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "mc-crc-"));
  t.after(() => fs.promises.rm(dataDir, { recursive: true, force: true }));
  const zipPath = path.join(dataDir, "save.zip");
  for (const kind of ["stored", "deflated", "length", "empty"]) {
    const zip = buildTestZip([
      { name: "save/level.dat", data: buildTestLevelDat() },
      { name: "save/region/r.0.0.mca", data: kind === "empty" ? "" : "region contents", deflate: kind === "deflated" },
    ]);
    const central = zip.lastIndexOf(Buffer.from([0x50, 0x4b, 1, 2]));
    if (kind === "stored") zip[zip.indexOf("region contents")] ^= 1;
    else if (kind === "length") zip[central + 24] ^= 1;
    else zip[central + 16] ^= 1;
    await fs.promises.writeFile(zipPath, zip);
    await assert.rejects(importWorldFromZip({ dataDir, zipPath, worldName: kind }),
      err => err.statusCode === 400 && /CRC/.test(err.message));
    assert.equal(fs.existsSync(path.join(dataDir, kind)), false);
    assert.deepEqual(await fs.promises.readdir(path.join(dataDir, ".world-imports")), []);
  }
});

test("split Paper dimensions stay with their overworld across selection, backups, downloads and deletion", async t => {
  const { dataDir, request, write } = await temporaryDashboard(t, { type: "PAPER", version: "1.21.4" });
  const dimensions = [["_nether", "DIM-1"], ["_the_end", "DIM1"]];
  const level = buildTestLevelDat();
  await write("world/level.dat", level);
  for (const [suffix, folder] of dimensions) {
    await write("world" + suffix + "/level.dat", level);
    await write("world" + suffix + "/session.lock", "lock");
    await write("world" + suffix + "/" + folder + "/region/r.0.0.mca", folder);
  }
  await write("other/level.dat", level);
  await write("other_nether/level.dat", level);
  await write("other_nether/region/r.0.0.mca", "independent overworld");
  await write("other_nether/DIM-1/region/r.0.0.mca", "independent nether");
  const { worlds } = await (await request("/api/worlds")).json();
  assert.deepEqual(worlds.map(w => w.name).sort(), ["other", "other_nether", "world"]);
  const main = worlds.find(w => w.name === "world");
  assert.equal(main.hasEnd && main.hasNether && main.active, true);
  assert.deepEqual(main.splitFolders, ["world_nether", "world_the_end"]);
  assert.ok(main.sizeBytes >= 3 * level.length);
  for (const name of main.splitFolders) {
    assert.equal((await request("/api/worlds/" + name, "DELETE")).status, 409);
    assert.equal((await request("/api/worlds/" + name + "/export", "POST")).status, 409);
    assert.equal((await request("/api/worlds/select", "POST", { name })).status, 409);
  }
  await write("taken_the_end/level.dat", "independent");
  await assert.rejects(copyWorld(dataDir, "world", "taken"), /already exists/);
  assert.equal(fs.existsSync(path.join(dataDir, "taken_nether")), false);
  assert.equal(await fs.promises.readFile(path.join(dataDir, "taken_the_end/level.dat"), "utf8"), "independent");
  await write(".pockets-running-level", "other");
  await write(".pockets-selected-level", "other");
  const selected = await request("/api/worlds/select", "POST", { name: "world", backupName: "backup" });
  assert.equal(selected.status, 200);
  for (const [suffix, folder] of dimensions) {
    const dir = path.join(dataDir, "backup" + suffix);
    assert.ok((await fs.promises.readFile(path.join(dir, "level.dat"))).equals(level));
    assert.equal(fs.existsSync(path.join(dir, "session.lock")), false);
    assert.equal(await fs.promises.readFile(path.join(dir, folder, "region/r.0.0.mca"), "utf8"), folder);
  }
  await write(".pockets-running-level", "world");
  for (const name of ["world", "backup"]) {
    const { url } = await (await request("/api/worlds/" + name + "/export", "POST")).json();
    const res = await request(url);
    const zipPath = path.join(dataDir, name + ".zip");
    await fs.promises.writeFile(zipPath, Buffer.from(await res.arrayBuffer()));
    const worldName = name + "-restored";
    await importWorldFromZip({ zipPath, dataDir, worldName });
    for (const [, folder] of dimensions) {
      assert.equal(await fs.promises.readFile(path.join(dataDir, worldName, folder, "region/r.0.0.mca"), "utf8"), folder);
    }
  }
  assert.equal((await request("/api/worlds/backup", "DELETE")).status, 409);
  const query = "?dimension=backup_nether&dimension=backup_the_end";
  assert.equal((await request("/api/worlds/backup" + query, "DELETE")).status, 200);
  for (const suffix of ["", "_nether", "_the_end"]) {
    assert.equal(fs.existsSync(path.join(dataDir, "backup" + suffix)), false);
    assert.equal(fs.existsSync(path.join(dataDir, "world" + suffix)), true);
  }
});

test("datapack replacement preserves the previous ZIP or directory on copy and publish failures", async t => {
  const dataDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "mc-datapack-copy-"));
  t.after(() => fs.promises.rm(dataDir, { recursive: true, force: true }));
  for (const name of ["src", "dst"]) {
    const dir = path.join(dataDir, name);
    await fs.promises.mkdir(path.join(dir, "datapacks", "pack"), { recursive: true });
    await fs.promises.writeFile(path.join(dir, "level.dat"), buildTestLevelDat());
    for (const file of ["pack.zip", "pack/pack.mcmeta"]) {
      await fs.promises.writeFile(path.join(dir, "datapacks", file), name);
    }
  }
  for (const packName of ["pack.zip", "pack"]) {
    const copy = () => copyWorldDatapack({ dataDir, sourceWorld: "src", targetWorld: "dst", packName, overwrite: true });
    const dest = path.join(dataDir, "dst", "datapacks", packName);
    const read = () => fs.promises.readFile(packName === "pack" ? path.join(dest, "pack.mcmeta") : dest, "utf8");
    const mock = t.mock.method(fs.promises, packName === "pack" ? "cp" : "copyFile", async () => {
      throw new Error("disk full");
    });
    await assert.rejects(copy(), /disk full/);
    mock.mock.restore();
    assert.equal(await read(), "dst");
    const rename = fs.promises.rename;
    const publish = t.mock.method(fs.promises, "rename", async (from, to) => {
      if (to === dest && path.basename(from) === "new") throw new Error("publish failed");
      return rename(from, to);
    });
    await assert.rejects(copy(), /publish failed/);
    publish.mock.restore();
    assert.equal(await read(), "dst");
    await copy();
    assert.equal(await read(), "src");
  }
  assert.deepEqual((await fs.promises.readdir(dataDir)).sort(), ["dst", "src"]);
});
