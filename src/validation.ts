import { z } from 'zod';
import {
  AUDIO_ENVELOPE_HEADER_BYTES,
  AUDIO_ENVELOPE_TAG,
  MAX_AUDIO_ENVELOPE_BYTES,
  MAX_CLOSE_REASON_BYTES,
  MAX_OPUS_FRAME_BYTES,
  PROTOCOL_VERSION
} from './protocol';

export const SERVER_ID_REGEX = /^[a-zA-Z0-9_-]{6,32}$/;
export const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const SECRET_REGEX = /^[0-9a-f]{32,128}$/i;

// Printable UTF-8 without ASCII control chars (allows spaces and Bedrock/Geyser prefixes)
const PRINTABLE_NAME_REGEX = /^[^\x00-\x1f\x7f]{1,32}$/;
const PRINTABLE_MESSAGE_REGEX = /^[^\x00-\x08\x0b\x0c\x0e-\x1f\x7f]{1,256}$/;
const PRINTABLE_VERSION_REGEX = /^[a-zA-Z0-9._+\- ]{1,32}$/;

export const MAX_HELLO_JSON_BYTES = 512;
export const MAX_CLIENT_TEXT_BYTES = 256;
export const MAX_SERVER_TEXT_BYTES = 65_536;

// --- Tunnel Handshake (Plugin -> Proxy) ---

const TunnelHelloSchema = z
  .object({
    type: z.literal('hello'),
    protocol: z.literal(PROTOCOL_VERSION),
    serverId: z.string().regex(SERVER_ID_REGEX).optional(),
    serverSecret: z.string().regex(SECRET_REGEX).optional(),
    pluginVersion: z.string().regex(PRINTABLE_VERSION_REGEX).optional()
  })
  .strict();

export type TunnelHello = z.infer<typeof TunnelHelloSchema>;

export function validateTunnelHello(raw: string): TunnelHello | null {
  if (Buffer.byteLength(raw, 'utf8') > MAX_HELLO_JSON_BYTES) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  const res = TunnelHelloSchema.safeParse(parsed);
  return res.success ? res.data : null;
}

// --- Browser -> Plugin JSON Messages (strict allowlist) ---

const ClientConfigSchema = z
  .object({
    type: z.literal('config'),
    ingameTrigger: z.enum([
      'off',
      'double_shift',
      'double_ctrl',
      'shift_f',
      'shift_q',
      'sneak_swap_mic'
    ])
  })
  .strict();

const ClientMicStateSchema = z
  .object({
    type: z.literal('mic_state'),
    muted: z.boolean(),
    notify: z.boolean()
  })
  .strict();

const ClientRequestPlayersSchema = z
  .object({
    type: z.literal('request_players')
  })
  .strict();

const ClientToServerMessageSchema = z.discriminatedUnion('type', [
  ClientConfigSchema,
  ClientMicStateSchema,
  ClientRequestPlayersSchema
]);

export function validateClientToServerJson(raw: string): string | null {
  if (Buffer.byteLength(raw, 'utf8') > MAX_CLIENT_TEXT_BYTES) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  const res = ClientToServerMessageSchema.safeParse(parsed);
  if (!res.success) return null;
  // Re-serialize validated object to guarantee no smuggled/extra data crosses the proxy.
  return JSON.stringify(res.data);
}

// --- Plugin -> Browser JSON Messages (strict allowlist) ---

const ServerInfoSchema = z
  .object({
    type: z.literal('info'),
    message: z.string().regex(PRINTABLE_MESSAGE_REGEX)
  })
  .strict();

const ServerErrorSchema = z
  .object({
    type: z.literal('error'),
    message: z.string().regex(PRINTABLE_MESSAGE_REGEX)
  })
  .strict();

const ServerWelcomeSchema = z
  .object({
    type: z.literal('welcome'),
    playerUuid: z.string().regex(UUID_REGEX),
    playerName: z.string().regex(PRINTABLE_NAME_REGEX),
    capabilities: z.array(z.enum(['players', 'ingame_mic'])).max(8)
  })
  .strict();

const ServerPlayerEntrySchema = z
  .object({
    uuid: z.string().regex(UUID_REGEX),
    name: z.string().regex(PRINTABLE_NAME_REGEX),
    mods: z.array(z.enum(['SVC', 'PV'])).max(2),
    web: z.boolean(),
    voice: z.boolean()
  })
  .strict();

const ServerPlayersSchema = z
  .object({
    type: z.literal('players'),
    players: z.array(ServerPlayerEntrySchema).max(500)
  })
  .strict();

const ServerControlSchema = z
  .object({
    type: z.literal('control'),
    action: z.enum(['mic_toggle'])
  })
  .strict();

const ServerSpeakerSchema = z
  .object({
    type: z.literal('speaker'),
    uuid: z.string().regex(UUID_REGEX),
    name: z.string().regex(PRINTABLE_NAME_REGEX)
  })
  .strict();

const ServerToClientMessageSchema = z.discriminatedUnion('type', [
  ServerInfoSchema,
  ServerErrorSchema,
  ServerWelcomeSchema,
  ServerPlayersSchema,
  ServerControlSchema,
  ServerSpeakerSchema
]);

export function validateServerToClientJson(payloadBytes: Buffer): string | null {
  if (payloadBytes.length < 2 || payloadBytes.length > MAX_SERVER_TEXT_BYTES) return null;
  const raw = payloadBytes.toString('utf8');
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  const res = ServerToClientMessageSchema.safeParse(parsed);
  if (!res.success) return null;
  return JSON.stringify(res.data);
}

// --- Browser Query Parameter Validation ---

export interface ParsedBrowserSession {
  serverId: string;
  sessionUuid: string;
}

/**
 * Parses `<serverId>.<sessionUuid>` from `/voice-ws?id=...`.
 */
export function parseBrowserSessionId(raw: string | null): ParsedBrowserSession | null {
  if (!raw || raw.length > 80) return null;
  const dotIdx = raw.indexOf('.');
  if (dotIdx <= 0 || dotIdx !== raw.lastIndexOf('.')) return null;

  const serverId = raw.slice(0, dotIdx);
  const sessionUuid = raw.slice(dotIdx + 1);

  if (!SERVER_ID_REGEX.test(serverId)) return null;
  if (!UUID_REGEX.test(sessionUuid)) return null;

  return { serverId, sessionUuid: sessionUuid.toLowerCase() };
}

// --- WebSocket Close Code & Reason Validation ---

const ALLOWED_PLUGIN_CLOSE_CODES = new Set<number>([
  1000, // Normal quit / server stopped
  1008, // Policy violation
  1011, // Server error
  1012, // Service restart
  4001, // Replaced by newer page
  4004  // Session not found / missing id
]);

export function isAllowedPluginCloseCode(code: number): boolean {
  return ALLOWED_PLUGIN_CLOSE_CODES.has(code);
}

export function sanitizeCloseReason(raw: Buffer): string {
  const slice = raw.length > MAX_CLOSE_REASON_BYTES ? raw.subarray(0, MAX_CLOSE_REASON_BYTES) : raw;
  return slice.toString('utf8').replace(/[\x00-\x1f\x7f]/g, '').slice(0, 120);
}

// --- RFC 6716 Opus Packet & Audio Envelope Validation ---

// Frame durations (in tenths of a millisecond to stay integer) by TOC config (0..31), RFC 6716 Table 2.
const OPUS_CONFIG_DURATION_TENTHS_MS: readonly number[] = [
  // SILK NB (0..3): 10, 20, 40, 60 ms
  100, 200, 400, 600,
  // SILK MB (4..7): 10, 20, 40, 60 ms
  100, 200, 400, 600,
  // SILK WB (8..11): 10, 20, 40, 60 ms
  100, 200, 400, 600,
  // Hybrid SWB (12..13): 10, 20 ms
  100, 200,
  // Hybrid FB (14..15): 10, 20 ms
  100, 200,
  // CELT NB (16..19): 2.5, 5, 10, 20 ms
  25, 50, 100, 200,
  // CELT WB (20..23): 2.5, 5, 10, 20 ms
  25, 50, 100, 200,
  // CELT SWB (24..27): 2.5, 5, 10, 20 ms
  25, 50, 100, 200,
  // CELT FB (28..31): 2.5, 5, 10, 20 ms
  25, 50, 100, 200
];

export interface OpusValidationOptions {
  requireMono?: boolean;
  maxDurationMs?: number;
}

/**
 * Validates RFC 6716 §3.1/§3.2 Opus packet structure (TOC byte, channel count,
 * frame count code 0..3, length coding, padding, and total packet duration <= 120 ms).
 */
export function validateOpusPacket(buf: Buffer, opts: OpusValidationOptions = {}): boolean {
  const len = buf.length;
  if (len < 1 || len > MAX_OPUS_FRAME_BYTES) return false;

  const toc = buf[0];
  const config = (toc >>> 3) & 0x1f;
  const stereo = (toc >>> 2) & 0x01;
  const code = toc & 0x03;

  if (opts.requireMono && stereo !== 0) return false;

  const frameTenthsMs = OPUS_CONFIG_DURATION_TENTHS_MS[config];
  const maxTenthsMs = (opts.maxDurationMs ?? 120) * 10;

  if (code === 0) {
    // 1 frame
    return frameTenthsMs <= maxTenthsMs;
  }

  if (code === 1) {
    // 2 equal-size frames
    if (2 * frameTenthsMs > maxTenthsMs) return false;
    return (len - 1) % 2 === 0;
  }

  if (code === 2) {
    // 2 variable-size frames
    if (2 * frameTenthsMs > maxTenthsMs) return false;
    if (len < 2) return false;
    const b1 = buf[1];
    let frame1Len: number;
    let headerLen: number;
    if (b1 <= 251) {
      frame1Len = b1;
      headerLen = 2;
    } else {
      if (len < 3) return false;
      frame1Len = 4 * buf[2] + b1;
      headerLen = 3;
    }
    return headerLen + frame1Len <= len;
  }

  // code === 3: arbitrary number of frames M (1..48), RFC 6716 §3.2.5
  if (len < 2) return false;
  const frameCountByte = buf[1];
  const vbr = (frameCountByte & 0x80) !== 0;
  const hasPadding = (frameCountByte & 0x40) !== 0;
  const frameCount = frameCountByte & 0x3f;

  if (frameCount < 1 || frameCount > 48) return false;
  if (frameCount * frameTenthsMs > Math.min(1200, maxTenthsMs)) return false;

  let pos = 2;
  let paddingBytes = 0;

  if (hasPadding) {
    while (true) {
      if (pos >= len) return false;
      const p = buf[pos++];
      if (p === 255) {
        paddingBytes += 254;
      } else {
        paddingBytes += p;
        break;
      }
      if (pos + paddingBytes > len) return false;
    }
  }

  const dataEnd = len - paddingBytes;
  if (dataEnd < pos) return false;

  if (!vbr) {
    // CBR: remaining bytes must divide evenly across M frames
    return (dataEnd - pos) % frameCount === 0;
  }

  // VBR: read M - 1 frame lengths, last frame takes remainder (>= 0)
  let totalFramesBytes = 0;
  for (let i = 0; i < frameCount - 1; i++) {
    if (pos >= dataEnd) return false;
    const b = buf[pos++];
    let fLen: number;
    if (b <= 251) {
      fLen = b;
    } else {
      if (pos >= dataEnd) return false;
      fLen = 4 * buf[pos++] + b;
    }
    totalFramesBytes += fLen;
    if (pos + totalFramesBytes > dataEnd) return false;
  }

  return pos + totalFramesBytes <= dataEnd;
}

/**
 * Validates Plugin -> Browser binary audio envelope:
 * `[0x02][16-byte non-zero speaker UUID][valid Opus frame]`.
 */
export function validateAudioEnvelope(buf: Buffer): boolean {
  if (buf.length < AUDIO_ENVELOPE_HEADER_BYTES + 1 || buf.length > MAX_AUDIO_ENVELOPE_BYTES) {
    return false;
  }
  if (buf[0] !== AUDIO_ENVELOPE_TAG) return false;

  // Speaker UUID must not be all zeros
  let nonZero = 0;
  for (let i = 1; i <= 16; i++) {
    nonZero |= buf[i];
  }
  if (nonZero === 0) return false;

  return validateOpusPacket(buf.subarray(AUDIO_ENVELOPE_HEADER_BYTES), {
    requireMono: false,
    maxDurationMs: 120
  });
}

// --- Lightweight Rate & Violation Tracking ---

export class TokenBucket {
  private tokens: number;
  private lastRefillMs: number;

  constructor(
    private readonly capacity: number,
    private readonly refillPerSecond: number
  ) {
    this.tokens = capacity;
    this.lastRefillMs = Date.now();
  }

  consume(cost = 1): boolean {
    const now = Date.now();
    const elapsedSec = (now - this.lastRefillMs) / 1000;
    if (elapsedSec > 0) {
      this.tokens = Math.min(this.capacity, this.tokens + elapsedSec * this.refillPerSecond);
      this.lastRefillMs = now;
    }
    if (this.tokens < cost) return false;
    this.tokens -= cost;
    return true;
  }
}

export class ViolationTracker {
  private count = 0;
  private windowStartMs = Date.now();

  constructor(
    private readonly maxViolations: number,
    private readonly windowMs: number
  ) {}

  /**
   * Records a protocol violation. Returns true if the caller has exceeded the limit
   * and should be disconnected.
   */
  record(): boolean {
    const now = Date.now();
    if (now - this.windowStartMs > this.windowMs) {
      this.count = 0;
      this.windowStartMs = now;
    }
    this.count++;
    return this.count >= this.maxViolations;
  }
}
