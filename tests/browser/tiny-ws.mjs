// 最小 RFC6455 WebSocket 客户端（仅覆盖 CDP 所需：文本帧收发 + open/message 事件）。
// 零第三方依赖，用于在无全局 WebSocket 的 Node 20 上直连 Chrome 调试端口。
import { connect } from 'node:net';
import { randomBytes, createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

export class TinyWebSocket extends EventEmitter {
  constructor(url) {
    super();
    const u = new URL(url);
    const key = randomBytes(16).toString('base64');
    const socket = connect({ host: u.hostname, port: Number(u.port) }, () => {
      socket.write(
        `GET ${u.pathname}${u.search} HTTP/1.1\r\nHost: ${u.host}\r\n` +
        `Upgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Key: ${key}\r\n` +
        `Sec-WebSocket-Version: 13\r\n\r\n`,
      );
    });
    let handshake = Buffer.alloc(0);
    let established = false;
    let frame = Buffer.alloc(0);

    socket.on('data', (chunk) => {
      if (!established) {
        handshake = Buffer.concat([handshake, chunk]);
        const idx = handshake.indexOf('\r\n\r\n');
        if (idx < 0) return;
        const accept = createHash('sha1').update(key + GUID).digest('base64');
        if (!handshake.slice(0, idx).toString().includes(accept)) {
          this.emit('error', new Error('WebSocket 握手校验失败'));
          socket.destroy();
          return;
        }
        established = true;
        frame = handshake.slice(idx + 4);
        this.emit('open');
      } else {
        frame = Buffer.concat([frame, chunk]);
      }
      if (established) frame = this._drainFrames(socket, frame);
    });
    socket.on('error', (err) => this.emit('error', err));
    socket.on('close', () => this.emit('close'));
    this._socket = socket;
  }

  // 标准 EventTarget 别名，调用方可按原生 WebSocket 习惯写 addEventListener
  addEventListener(type, handler) {
    this.on(type, (ev) => handler(ev ?? { type }));
  }

  _drainFrames(socket, buf) {
    let rest = buf;
    while (rest.length >= 2) {
      const b0 = rest[0];
      const b1 = rest[1];
      const opcode = b0 & 0x0f;
      let len = b1 & 0x7f;
      let offset = 2;
      if (len === 126) {
        if (rest.length < 4) break;
        len = rest.readUInt16BE(2);
        offset = 4;
      } else if (len === 127) {
        if (rest.length < 10) break;
        len = Number(rest.readBigUInt64BE(2));
        offset = 10;
      }
      if (rest.length < offset + len) break;
      const payload = rest.slice(offset, offset + len);
      rest = rest.slice(offset + len);
      if (opcode === 0x8) { socket.end(); this.emit('close'); break; }
      if (opcode === 0x1) this.emit('message', { data: payload.toString('utf8') });
    }
    return rest;
  }

  send(text) {
    const payload = Buffer.from(text, 'utf8');
    const len = payload.length;
    let header;
    const mask = randomBytes(4);
    if (len < 126) {
      header = Buffer.alloc(2);
      header[1] = 0x80 | len;
    } else if (len < 65536) {
      header = Buffer.alloc(4);
      header[1] = 0x80 | 126;
      header.writeUInt16BE(len, 2);
    } else {
      header = Buffer.alloc(10);
      header[1] = 0x80 | 127;
      header.writeBigUInt64BE(BigInt(len), 2);
    }
    header[0] = 0x81; // FIN + text
    const masked = Buffer.alloc(len);
    for (let i = 0; i < len; i += 1) masked[i] = payload[i] ^ mask[i % 4];
    this._socket.write(Buffer.concat([header, mask, masked]));
  }

  close() {
    try { this._socket.end(); } catch { /* already closed */ }
  }
}
