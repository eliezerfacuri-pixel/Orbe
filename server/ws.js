// Implementação mínima de WebSocket server (RFC 6455) usando só módulos nativos do Node.
// Sem dependências externas (sem acesso a npm nesse ambiente).
'use strict';
const crypto = require('crypto');
const { EventEmitter } = require('events');

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

function acceptKey(key) {
  return crypto.createHash('sha1').update(key + GUID).digest('base64');
}

// Decodifica frames recebidos de um cliente (frames do cliente SEMPRE vêm mascarados)
function decodeFrames(buffer) {
  const frames = [];
  let offset = 0;
  while (offset < buffer.length) {
    if (buffer.length - offset < 2) break;
    const b0 = buffer[offset];
    const b1 = buffer[offset + 1];
    const fin = (b0 & 0x80) !== 0;
    const opcode = b0 & 0x0f;
    const masked = (b1 & 0x80) !== 0;
    let len = b1 & 0x7f;
    let idx = offset + 2;

    if (len === 126) {
      if (buffer.length - idx < 2) break;
      len = buffer.readUInt16BE(idx);
      idx += 2;
    } else if (len === 127) {
      if (buffer.length - idx < 8) break;
      len = Number(buffer.readBigUInt64BE(idx));
      idx += 8;
    }

    let maskKey = null;
    if (masked) {
      if (buffer.length - idx < 4) break;
      maskKey = buffer.slice(idx, idx + 4);
      idx += 4;
    }

    if (buffer.length - idx < len) break; // frame incompleto, espera mais dados

    let payload = buffer.slice(idx, idx + len);
    if (masked) {
      const unmasked = Buffer.alloc(len);
      for (let i = 0; i < len; i++) unmasked[i] = payload[i] ^ maskKey[i % 4];
      payload = unmasked;
    }

    frames.push({ fin, opcode, payload });
    offset = idx + len;
  }
  return { frames, rest: buffer.slice(offset) };
}

// Monta um frame para ENVIAR ao cliente (servidor nunca mascara)
function encodeFrame(opcode, payload) {
  const len = payload.length;
  let header;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[0] = 0x80 | opcode;
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payload]);
}

class WSConnection extends EventEmitter {
  constructor(socket) {
    super();
    this.socket = socket;
    this.buffer = Buffer.alloc(0);
    this.isAlive = true;
    socket.on('data', (chunk) => this._onData(chunk));
    socket.on('close', () => this.emit('close'));
    socket.on('error', () => {});
  }
  _onData(chunk) {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    const { frames, rest } = decodeFrames(this.buffer);
    this.buffer = rest;
    for (const f of frames) {
      if (f.opcode === 0x8) { // close
        this.close();
      } else if (f.opcode === 0x9) { // ping
        this.socket.write(encodeFrame(0xA, f.payload)); // pong
      } else if (f.opcode === 0x1) { // text
        this.emit('message', f.payload.toString('utf8'));
      }
    }
  }
  send(str) {
    if (this.socket.destroyed) return;
    try {
      this.socket.write(encodeFrame(0x1, Buffer.from(str, 'utf8')));
    } catch (e) { /* ignore */ }
  }
  close() {
    try { this.socket.end(); } catch (e) {}
    this.emit('close');
  }
}

// Faz upgrade de uma requisição HTTP para WebSocket. Retorna uma WSConnection ou null.
function upgrade(req, socket, head) {
  const key = req.headers['sec-websocket-key'];
  if (!key || (req.headers['upgrade'] || '').toLowerCase() !== 'websocket') {
    return null;
  }
  const accept = acceptKey(key);
  const responseHeaders = [
    'HTTP/1.1 101 Switching Protocols',
    'Upgrade: websocket',
    'Connection: Upgrade',
    `Sec-WebSocket-Accept: ${accept}`,
    '', ''
  ].join('\r\n');
  socket.write(responseHeaders);
  const conn = new WSConnection(socket);
  if (head && head.length) conn._onData(head);
  return conn;
}

module.exports = { upgrade };
