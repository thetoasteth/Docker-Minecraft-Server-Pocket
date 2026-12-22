"use strict";

const net = require("node:net");

const HTTP_METHOD_PREFIXES = [
  "GET ",
  "HEAD ",
  "POST ",
  "PUT ",
  "DELETE ",
  "OPTIONS ",
  "PATCH ",
];

const MAX_HTTP_PREFIX_LEN = Math.max(...HTTP_METHOD_PREFIXES.map((p) => p.length));

/**
 * Classify the initial bytes of a TCP stream.
 * Returns:
 *   - "http" if the buffer begins with an HTTP/1.x request method followed by a space
 *   - "mc"   if no HTTP method can possibly match the buffer prefix
 *   - "more" if the buffer is still a valid partial prefix of an HTTP method
 */
function classifyProtocolPrefix(buf) {
  if (!buf || buf.length === 0) return "more";
  const prefix = buf.subarray(0, MAX_HTTP_PREFIX_LEN).toString("latin1");

  for (const method of HTTP_METHOD_PREFIXES) {
    if (prefix.startsWith(method)) return "http";
  }

  for (const method of HTTP_METHOD_PREFIXES) {
    if (method.startsWith(prefix)) return "more";
  }

  return "mc";
}

function encodeVarInt(value) {
  const bytes = [];
  let v = value >>> 0;
  do {
    let temp = v & 0x7f;
    v >>>= 7;
    if (v !== 0) temp |= 0x80;
    bytes.push(temp);
  } while (v !== 0);
  return Buffer.from(bytes);
}

function decodeVarInt(buf, offset = 0) {
  let numRead = 0;
  let result = 0;
  while (true) {
    if (offset + numRead >= buf.length) return null;
    const read = buf[offset + numRead];
    const value = read & 0x7f;
    result |= value << (7 * numRead);
    numRead += 1;
    if (numRead > 5) {
      throw new Error("VarInt too big");
    }
    if ((read & 0x80) === 0) {
      return { value: result, length: numRead };
    }
  }
}

function encodeMcString(str) {
  const data = Buffer.from(str, "utf8");
  return Buffer.concat([encodeVarInt(data.length), data]);
}

function packMcPacket(packetId, payload = Buffer.alloc(0)) {
  const body = Buffer.concat([encodeVarInt(packetId), payload]);
  return Buffer.concat([encodeVarInt(body.length), body]);
}

function buildHandshakePacket(host, port, nextState = 1, protocolVersion = 767) {
  const portBuf = Buffer.alloc(2);
  portBuf.writeUInt16BE(port & 0xffff, 0);
  const payload = Buffer.concat([
    encodeVarInt(protocolVersion),
    encodeMcString(host),
    portBuf,
    encodeVarInt(nextState),
  ]);
  return packMcPacket(0x00, payload);
}

function extractMotdText(description) {
  if (typeof description === "string") {
    return stripFormattingCodes(description);
  }
  if (!description || typeof description !== "object") {
    return "";
  }
  let out = "";
  if (typeof description.text === "string") {
    out += description.text;
  }
  if (Array.isArray(description.extra)) {
    for (const part of description.extra) {
      out += extractMotdText(part);
    }
  }
  return stripFormattingCodes(out);
}

function stripFormattingCodes(text) {
  return String(text).replace(/\u00a7[0-9a-fk-orx]/gi, "").trim();
}

function sanitizeFavicon(favicon) {
  if (typeof favicon !== "string") return null;
  if (favicon.length > 64 * 1024) return null;
  if (!/^data:image\/png;base64,[A-Za-z0-9+/=\r\n]+$/.test(favicon)) return null;
  return favicon.replace(/[\r\n]/g, "");
}

/**
 * Perform a Minecraft Java Edition Server List Ping (SLP) over TCP.
 */
function pingMinecraftServer({ host, port = 25565, timeoutMs = 2500 }) {
  return new Promise((resolve) => {
    const startedAt = Date.now();
    let settled = false;
    let recvBuf = Buffer.alloc(0);

    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(result);
    };

    const socket = net.createConnection({ host, port });

    const timer = setTimeout(() => {
      finish({
        online: false,
        error: "Timed out waiting for Minecraft server response",
        latencyMs: Date.now() - startedAt,
      });
    }, timeoutMs);

    socket.on("connect", () => {
      const handshake = buildHandshakePacket(host, port, 1);
      const statusRequest = packMcPacket(0x00);
      socket.write(Buffer.concat([handshake, statusRequest]));
    });

    socket.on("data", (chunk) => {
      recvBuf = Buffer.concat([recvBuf, chunk]);
      if (recvBuf.length > 256 * 1024) {
        finish({ online: false, error: "Oversized status response", latencyMs: Date.now() - startedAt });
        return;
      }

      try {
        const packetLen = decodeVarInt(recvBuf, 0);
        if (!packetLen) return;
        const totalNeeded = packetLen.length + packetLen.value;
        if (recvBuf.length < totalNeeded) return;

        let cursor = packetLen.length;
        const packetId = decodeVarInt(recvBuf, cursor);
        if (!packetId || packetId.value !== 0x00) {
          finish({ online: false, error: "Unexpected packet ID from Minecraft server", latencyMs: Date.now() - startedAt });
          return;
        }
        cursor += packetId.length;

        const jsonLen = decodeVarInt(recvBuf, cursor);
        if (!jsonLen) {
          finish({ online: false, error: "Malformed JSON length in status response", latencyMs: Date.now() - startedAt });
          return;
        }
        cursor += jsonLen.length;

        const jsonStr = recvBuf.subarray(cursor, cursor + jsonLen.value).toString("utf8");
        const parsed = JSON.parse(jsonStr);
        const players = parsed.players && typeof parsed.players === "object" ? parsed.players : {};
        const sample = Array.isArray(players.sample)
          ? players.sample
              .filter((p) => p && typeof p.name === "string")
              .slice(0, 50)
              .map((p) => {
                const rawId = typeof p.id === "string" ? p.id.trim().toLowerCase().replace(/-/g, "") : "";
                const id = /^[0-9a-f]{32}$/.test(rawId) && !/^0+$/.test(rawId) ? rawId : null;
                return { name: stripFormattingCodes(p.name), id };
              })
          : [];

        finish({
          online: true,
          latencyMs: Date.now() - startedAt,
          version: parsed.version && typeof parsed.version.name === "string" ? parsed.version.name : null,
          protocol: parsed.version && typeof parsed.version.protocol === "number" ? parsed.version.protocol : null,
          motd: extractMotdText(parsed.description),
          playersOnline: typeof players.online === "number" ? players.online : 0,
          playersMax: typeof players.max === "number" ? players.max : 0,
          playerSample: sample,
          favicon: sanitizeFavicon(parsed.favicon),
        });
      } catch (err) {
        finish({
          online: false,
          error: err instanceof Error ? err.message : "Failed to parse Minecraft status",
          latencyMs: Date.now() - startedAt,
        });
      }
    });

    socket.on("error", (err) => {
      finish({
        online: false,
        error: err && err.code ? `Connection failed (${err.code})` : "Connection failed",
        latencyMs: Date.now() - startedAt,
      });
    });

    socket.on("close", () => {
      if (!settled) {
        finish({
          online: false,
          error: "Connection closed before status response",
          latencyMs: Date.now() - startedAt,
        });
      }
    });
  });
}

module.exports = {
  classifyProtocolPrefix,
  encodeVarInt,
  decodeVarInt,
  encodeMcString,
  packMcPacket,
  buildHandshakePacket,
  extractMotdText,
  stripFormattingCodes,
  sanitizeFavicon,
  pingMinecraftServer,
};
