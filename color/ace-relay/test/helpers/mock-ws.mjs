// Minimal RFC 6455 server side for tests (text frames, ping/pong, close). Test-only; no third-party code.
import { createHash } from 'node:crypto';

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

export function acceptUpgrade(req, socket) {
  const key = req.headers['sec-websocket-key'];
  const accept = createHash('sha1').update(key + GUID).digest('base64');
  socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
  return new WsConn(socket);
}

export class WsConn {
  constructor(socket) {
    this.socket = socket; this.buf = Buffer.alloc(0); this.handlers = { text: [], close: [], pong: [] }; this.closed = false;
    socket.on('data', (d) => { this.buf = Buffer.concat([this.buf, d]); this._parse(); });
    socket.on('close', () => this._closed());
    socket.on('error', () => this._closed());
  }
  on(ev, fn) { this.handlers[ev].push(fn); return this; }
  _closed() { if (this.closed) return; this.closed = true; for (const f of this.handlers.close) f(); }
  _parse() {
    for (;;) {
      if (this.buf.length < 2) return;
      const b0 = this.buf[0]; const b1 = this.buf[1]; let len = b1 & 0x7f; let off = 2;
      if (len === 126) { if (this.buf.length < 4) return; len = this.buf.readUInt16BE(2); off = 4; }
      else if (len === 127) { if (this.buf.length < 10) return; len = Number(this.buf.readBigUInt64BE(2)); off = 10; }
      const masked = (b1 & 0x80) !== 0; const need = off + (masked ? 4 : 0) + len;
      if (this.buf.length < need) return;
      const mask = masked ? this.buf.subarray(off, off + 4) : null; const start = off + (masked ? 4 : 0);
      const payload = Buffer.from(this.buf.subarray(start, start + len));
      if (mask) for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i % 4];
      this.buf = this.buf.subarray(need);
      const op = b0 & 0x0f;
      if (op === 1) for (const f of this.handlers.text) f(payload.toString('utf8'));
      else if (op === 8) { this.close(); return; }
      else if (op === 9) this._frame(0xa, payload); // ping -> pong
      else if (op === 0xa) for (const f of this.handlers.pong) f();
    }
  }
  _frame(op, payload) {
    if (this.closed || this.socket.destroyed) return;
    const len = payload.length; let head;
    if (len < 126) head = Buffer.from([0x80 | op, len]);
    else if (len < 65536) { head = Buffer.alloc(4); head[0] = 0x80 | op; head[1] = 126; head.writeUInt16BE(len, 2); }
    else { head = Buffer.alloc(10); head[0] = 0x80 | op; head[1] = 127; head.writeBigUInt64BE(BigInt(len), 2); }
    this.socket.write(Buffer.concat([head, payload]));
  }
  send(text) { this._frame(1, Buffer.from(text, 'utf8')); }
  close() { try { this._frame(8, Buffer.alloc(0)); this.socket.end(); } catch { /* ignore */ } this._closed(); }
  drop() { this.socket.destroy(); }
}
