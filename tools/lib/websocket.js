// The server side of WebSocket (RFC 6455) on a Node HTTP upgrade, enough
// for the relay: binary and text messages, close, ping. No extensions.

import { createHash } from 'node:crypto';

/**
 * Accept the upgrade `req` on `socket`; returns { send(data), close(code), onmessage, onclose }.
 * Messages arrive as Uint8Array (binary) or string (text).
 */
export function accept(req, socket) {
  const key = createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
  socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${key}\r\n\r\n`);
  socket.setNoDelay(true);
  const ws = { onmessage: () => {}, onclose: () => {}, closed: false };
  const frame = (op, payload) => {
    const n = payload.length;
    const head = n < 126 ? Buffer.from([0x80 | op, n]) : n < 65536 ? Buffer.from([0x80 | op, 126, n >> 8, n & 0xff])
      : Buffer.concat([Buffer.from([0x80 | op, 127]), (() => { const b = Buffer.alloc(8); b.writeBigUInt64BE(BigInt(n)); return b; })()]);
    if (!socket.destroyed) socket.write(Buffer.concat([head, payload]));
  };
  ws.send = (data) => frame(typeof data === 'string' ? 1 : 2, Buffer.from(data));
  ws.close = (code = 1000) => {
    if (ws.closed) return;
    ws.closed = true;
    frame(8, Buffer.from([code >> 8, code & 0xff]));
    socket.end();
    ws.onclose(code);
  };
  let buf = Buffer.alloc(0), parts = [], partOp = 0;
  socket.on('data', (d) => {
    buf = Buffer.concat([buf, d]);
    for (;;) {
      if (buf.length < 2) return;
      let n = buf[1] & 0x7f, at = 2;
      if (n === 126) { if (buf.length < 4) return; n = buf.readUInt16BE(2); at = 4; }
      else if (n === 127) { if (buf.length < 10) return; n = Number(buf.readBigUInt64BE(2)); at = 10; }
      const masked = buf[1] & 0x80;
      if (buf.length < at + (masked ? 4 : 0) + n) return;
      const mask = masked ? buf.subarray(at, at + 4) : null;
      if (masked) at += 4;
      const payload = Buffer.from(buf.subarray(at, at + n));
      if (mask) for (let i = 0; i < n; i++) payload[i] ^= mask[i & 3];
      const fin = buf[0] & 0x80, op = buf[0] & 0x0f;
      buf = buf.subarray(at + n);
      if (op === 8) { ws.close(payload.length >= 2 ? payload.readUInt16BE(0) : 1000); return; }
      if (op === 9) { frame(10, payload); continue; }
      if (op === 10) continue;
      if (op) partOp = op;
      parts.push(payload);
      if (!fin) continue;
      const all = Buffer.concat(parts);
      parts = [];
      ws.onmessage(partOp === 1 ? all.toString() : new Uint8Array(all));
    }
  });
  socket.on('close', () => { if (!ws.closed) { ws.closed = true; ws.onclose(1006); } });
  socket.on('error', () => {});
  return ws;
}
