/**
 * Binary multiplexing wire protocol shared with `ProxyTunnelProtocol.kt`.
 *
 * Single-client frames:
 *   0x01 CLIENT_OPEN   (Proxy -> Plugin): [0x01][clientId: u32 BE][sessionUuid: UTF-8]
 *   0x02 CLIENT_CLOSE  (Bidirectional):   [0x02][clientId: u32 BE][code: u16 BE][reason: UTF-8]
 *   0x03 CLIENT_TEXT   (Bidirectional):   [0x03][clientId: u32 BE][json: UTF-8]
 *   0x04 CLIENT_BINARY (Bidirectional):   [0x04][clientId: u32 BE][binary payload]
 *
 * Batch fan-out frames (Plugin -> Proxy):
 *   0x05 MULTI_BINARY: [0x05][count: u16 BE][clientId_1: u32 BE ... clientId_N: u32 BE][audioEnvelope]
 *   0x06 MULTI_TEXT:   [0x06][count: u16 BE][clientId_1: u32 BE ... clientId_N: u32 BE][json: UTF-8]
 */

export const PROTOCOL_VERSION = 1;

export const OP_CLIENT_OPEN = 0x01;
export const OP_CLIENT_CLOSE = 0x02;
export const OP_CLIENT_TEXT = 0x03;
export const OP_CLIENT_BINARY = 0x04;
export const OP_MULTI_BINARY = 0x05;
export const OP_MULTI_TEXT = 0x06;

export const AUDIO_ENVELOPE_TAG = 0x02;
export const MAX_OPUS_FRAME_BYTES = 1500;
export const AUDIO_ENVELOPE_HEADER_BYTES = 1 + 16; // [0x02][16-byte speaker UUID]
export const MAX_AUDIO_ENVELOPE_BYTES = AUDIO_ENVELOPE_HEADER_BYTES + MAX_OPUS_FRAME_BYTES;
export const MAX_CLOSE_REASON_BYTES = 123;

export type DecodedTunnelFrame =
  | { opcode: typeof OP_CLIENT_CLOSE; clientId: number; code: number; reasonBytes: Buffer }
  | { opcode: typeof OP_CLIENT_TEXT; clientId: number; payload: Buffer }
  | { opcode: typeof OP_CLIENT_BINARY; clientId: number; payload: Buffer }
  | { opcode: typeof OP_MULTI_BINARY; clientIds: number[]; payload: Buffer }
  | { opcode: typeof OP_MULTI_TEXT; clientIds: number[]; payload: Buffer };

export function encodeClientOpen(clientId: number, sessionUuid: string): Buffer {
  const idBytes = Buffer.from(sessionUuid, 'utf8');
  const buf = Buffer.allocUnsafe(1 + 4 + idBytes.length);
  buf[0] = OP_CLIENT_OPEN;
  buf.writeUInt32BE(clientId >>> 0, 1);
  idBytes.copy(buf, 5);
  return buf;
}

export function encodeClientClose(clientId: number, code: number, reason: string): Buffer {
  const rawReason = Buffer.from(reason, 'utf8');
  const reasonLen = Math.min(rawReason.length, MAX_CLOSE_REASON_BYTES);
  const buf = Buffer.allocUnsafe(1 + 4 + 2 + reasonLen);
  buf[0] = OP_CLIENT_CLOSE;
  buf.writeUInt32BE(clientId >>> 0, 1);
  buf.writeUInt16BE(code & 0xffff, 5);
  if (reasonLen > 0) {
    rawReason.copy(buf, 7, 0, reasonLen);
  }
  return buf;
}

export function encodeClientText(clientId: number, text: string): Buffer {
  const utf8 = Buffer.from(text, 'utf8');
  const buf = Buffer.allocUnsafe(1 + 4 + utf8.length);
  buf[0] = OP_CLIENT_TEXT;
  buf.writeUInt32BE(clientId >>> 0, 1);
  utf8.copy(buf, 5);
  return buf;
}

export function encodeClientBinary(clientId: number, payload: Buffer): Buffer {
  const buf = Buffer.allocUnsafe(1 + 4 + payload.length);
  buf[0] = OP_CLIENT_BINARY;
  buf.writeUInt32BE(clientId >>> 0, 1);
  payload.copy(buf, 5);
  return buf;
}

export function decodeTunnelFrame(buf: Buffer, maxBatchClients: number): DecodedTunnelFrame | null {
  if (buf.length < 3) return null;
  const opcode = buf[0];

  switch (opcode) {
    case OP_CLIENT_CLOSE: {
      if (buf.length < 7) return null;
      const clientId = buf.readUInt32BE(1);
      const code = buf.readUInt16BE(5);
      const reasonBytes = buf.subarray(7);
      if (reasonBytes.length > MAX_CLOSE_REASON_BYTES) return null;
      return { opcode: OP_CLIENT_CLOSE, clientId, code, reasonBytes };
    }
    case OP_CLIENT_TEXT: {
      if (buf.length < 6) return null;
      const clientId = buf.readUInt32BE(1);
      return { opcode: OP_CLIENT_TEXT, clientId, payload: buf.subarray(5) };
    }
    case OP_CLIENT_BINARY: {
      if (buf.length < 6) return null;
      const clientId = buf.readUInt32BE(1);
      return { opcode: OP_CLIENT_BINARY, clientId, payload: buf.subarray(5) };
    }
    case OP_MULTI_BINARY:
    case OP_MULTI_TEXT: {
      if (buf.length < 4) return null;
      const count = buf.readUInt16BE(1);
      if (count < 1 || count > maxBatchClients) return null;
      const headerLen = 3 + count * 4;
      if (buf.length <= headerLen) return null;
      const clientIds: number[] = new Array(count);
      for (let i = 0; i < count; i++) {
        clientIds[i] = buf.readUInt32BE(3 + i * 4);
      }
      const payload = buf.subarray(headerLen);
      return opcode === OP_MULTI_BINARY
        ? { opcode: OP_MULTI_BINARY, clientIds, payload }
        : { opcode: OP_MULTI_TEXT, clientIds, payload };
    }
    default:
      return null;
  }
}
