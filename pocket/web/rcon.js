"use strict";

const net = require("node:net");

const TYPE_AUTH = 3;
const TYPE_COMMAND = 2;

function encodePacket(id, type, body) {
  const bodyBuf = Buffer.from(body, "utf8");
  const buf = Buffer.alloc(14 + bodyBuf.length);
  buf.writeInt32LE(10 + bodyBuf.length, 0);
  buf.writeInt32LE(id, 4);
  buf.writeInt32LE(type, 8);
  bodyBuf.copy(buf, 12);
  return buf;
}

// Sends a single RCON command. Resolves with the response text. For commands
// that shut the server down (like "stop"), the connection closing after a
// successful login also counts as success.
function sendRconCommand({ host, port, password, command, timeoutMs = 5000 }) {
  return new Promise((resolve, reject) => {
    if (!password) {
      reject(new Error("RCON password is not configured."));
      return;
    }
    const socket = net.createConnection({ host, port });
    let buf = Buffer.alloc(0);
    let authed = false;
    let done = false;

    function finish(err, value) {
      if (done) return;
      done = true;
      socket.destroy();
      if (err) reject(err);
      else resolve(value);
    }

    socket.setTimeout(timeoutMs, () => finish(new Error("RCON connection timed out.")));
    socket.on("error", (err) => finish(err));
    socket.on("close", () => {
      if (authed) finish(null, "");
      else finish(new Error("RCON connection closed before login."));
    });
    socket.on("connect", () => socket.write(encodePacket(1, TYPE_AUTH, password)));
    socket.on("data", (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      while (buf.length >= 4) {
        const len = buf.readInt32LE(0);
        if (buf.length < 4 + len) return;
        const id = buf.readInt32LE(4);
        const body = buf.toString("utf8", 12, 4 + len - 2);
        buf = buf.subarray(4 + len);
        if (!authed) {
          if (id === -1) {
            finish(new Error("RCON login failed."));
            return;
          }
          if (id === 1) {
            authed = true;
            socket.write(encodePacket(2, TYPE_COMMAND, command));
          }
          continue;
        }
        if (id === 2) {
          finish(null, body);
          return;
        }
      }
    });
  });
}

module.exports = { sendRconCommand, encodePacket };
