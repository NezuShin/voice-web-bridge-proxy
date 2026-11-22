import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  isAllowedPluginCloseCode,
  parseBrowserSessionId,
  validateAudioEnvelope,
  validateClientToServerJson,
  validateOpusPacket,
  validateServerToClientJson,
  validateTunnelHello
} from '../src/validation';

const SAMPLE_UUID = '123e4567-e89b-12d3-a456-426614174000';
const SAMPLE_SECRET = 'a'.repeat(64);

function makeAudioEnvelope(opusPayload: Buffer, zeroUuid = false): Buffer {
  const out = Buffer.alloc(17 + opusPayload.length);
  out[0] = 0x02;
  if (!zeroUuid) {
    out[1] = 0x12;
    out[16] = 0x34;
  }
  opusPayload.copy(out, 17);
  return out;
}

test('validateTunnelHello accepts valid hello and rejects extra keys or wrong protocol', () => {
  const valid = validateTunnelHello(
    JSON.stringify({
      type: 'hello',
      protocol: 1,
      serverId: 'my_server-01',
      serverSecret: SAMPLE_SECRET,
      pluginVersion: '0.2.0'
    })
  );
  assert.ok(valid);
  assert.equal(valid.serverId, 'my_server-01');

  // Minimal hello without serverId
  assert.ok(validateTunnelHello(JSON.stringify({ type: 'hello', protocol: 1 })));

  // Reject wrong protocol, unknown fields, invalid serverId, huge text
  assert.equal(validateTunnelHello(JSON.stringify({ type: 'hello', protocol: 2 })), null);
  assert.equal(
    validateTunnelHello(JSON.stringify({ type: 'hello', protocol: 1, extra: 'nope' })),
    null
  );
  assert.equal(
    validateTunnelHello(JSON.stringify({ type: 'hello', protocol: 1, serverId: 'bad.id' })),
    null
  );
  assert.equal(
    validateTunnelHello(JSON.stringify({ type: 'hello', protocol: 1, serverSecret: 'not-hex' })),
    null
  );
});

test('parseBrowserSessionId parses <serverId>.<uuid> strictly', () => {
  const parsed = parseBrowserSessionId(`srv_123456.${SAMPLE_UUID.toUpperCase()}`);
  assert.deepEqual(parsed, { serverId: 'srv_123456', sessionUuid: SAMPLE_UUID });

  assert.equal(parseBrowserSessionId(null), null);
  assert.equal(parseBrowserSessionId(SAMPLE_UUID), null); // missing serverId
  assert.equal(parseBrowserSessionId(`a.b.${SAMPLE_UUID}`), null); // extra dots
  assert.equal(parseBrowserSessionId('short.123e4567-e89b-12d3-a456-426614174000'), null); // serverId < 6 chars
  assert.equal(parseBrowserSessionId('srv_123456.not-a-uuid'), null);
});

test('validateClientToServerJson strictly allowlists real browser messages', () => {
  assert.equal(
    validateClientToServerJson('{"type":"config","ingameTrigger":"double_shift"}'),
    '{"type":"config","ingameTrigger":"double_shift"}'
  );
  assert.equal(
    validateClientToServerJson('{"type":"mic_state","muted":true,"notify":false}'),
    '{"type":"mic_state","muted":true,"notify":false}'
  );
  assert.equal(
    validateClientToServerJson('{"type":"request_players"}'),
    '{"type":"request_players"}'
  );

  // Reject arbitrary chat / unknown types / extra fields / oversized payloads
  assert.equal(validateClientToServerJson('{"type":"chat","text":"hello"}'), null);
  assert.equal(
    validateClientToServerJson('{"type":"request_players","payload":"smuggled"}'),
    null
  );
  assert.equal(
    validateClientToServerJson('{"type":"config","ingameTrigger":"arbitrary_key"}'),
    null
  );
  assert.equal(validateClientToServerJson('not json'), null);
});

test('validateServerToClientJson strictly allowlists real plugin messages', () => {
  const validMessages = [
    { type: 'info', message: 'Connected as Steve' },
    { type: 'error', message: 'Session not found' },
    {
      type: 'welcome',
      playerUuid: SAMPLE_UUID,
      playerName: 'Steve',
      capabilities: ['players', 'ingame_mic']
    },
    {
      type: 'players',
      players: [
        { uuid: SAMPLE_UUID, name: '.BedrockPlayer', mods: ['SVC', 'PV'], web: true, voice: true }
      ]
    },
    { type: 'control', action: 'mic_toggle' },
    { type: 'speaker', uuid: SAMPLE_UUID, name: 'Alex' }
  ];

  for (const msg of validMessages) {
    const out = validateServerToClientJson(Buffer.from(JSON.stringify(msg), 'utf8'));
    assert.ok(out, `Expected valid message for ${msg.type}`);
    assert.deepEqual(JSON.parse(out), msg);
  }

  // Reject non-plugin messages, extra properties, invalid mods, control chars, unknown actions
  const invalidMessages = [
    { type: 'arbitrary', data: 'tunneling' },
    { type: 'info', message: 'ok', extra: 123 },
    { type: 'control', action: 'exec_shell' },
    {
      type: 'welcome',
      playerUuid: 'not-a-uuid',
      playerName: 'Steve',
      capabilities: ['players']
    },
    {
      type: 'players',
      players: [{ uuid: SAMPLE_UUID, name: 'Steve', mods: ['FAKE_MOD'], web: false, voice: true }]
    },
    { type: 'info', message: 'x'.repeat(300) },
    { type: 'info', message: 'bad\x00null' }
  ];

  for (const msg of invalidMessages) {
    assert.equal(
      validateServerToClientJson(Buffer.from(JSON.stringify(msg), 'utf8')),
      null,
      `Expected rejection for ${JSON.stringify(msg)}`
    );
  }
});

test('validateOpusPacket validates RFC 6716 framing and rejects malformed packets', () => {
  // Valid mono 20ms single-frame CELT/SILK/Hybrid packets (code = 0)
  // config=13 (Hybrid SWB 20ms), stereo=0, code=0 -> (13 << 3) = 0x68
  const validMono = Buffer.from([0x68, 0x11, 0x22, 0x33, 0x44, 0x55]);
  assert.equal(validateOpusPacket(validMono, { requireMono: true, maxDurationMs: 60 }), true);

  // Stereo bit set (0x6c = 0x68 | 0x04)
  const validStereo = Buffer.from([0x6c, 0x11, 0x22, 0x33]);
  assert.equal(validateOpusPacket(validStereo, { requireMono: true }), false);
  assert.equal(validateOpusPacket(validStereo, { requireMono: false }), true);

  // Code = 1 (2 equal-size frames): (len - 1) must be even
  assert.equal(validateOpusPacket(Buffer.from([0x69, 0xaa, 0xbb, 0xcc, 0xdd])), true);
  assert.equal(validateOpusPacket(Buffer.from([0x69, 0xaa, 0xbb, 0xcc])), false);

  // Code = 2 (2 variable frames): declared first frame longer than packet -> invalid
  assert.equal(validateOpusPacket(Buffer.from([0x6a, 100, 0x01, 0x02])), false);
  assert.equal(validateOpusPacket(Buffer.from([0x6a, 2, 0x01, 0x02, 0x03])), true);

  // Code = 3 (arbitrary frames): M = 0 invalid, M * 20ms > 120ms (M = 7) invalid
  assert.equal(validateOpusPacket(Buffer.from([0x6b, 0x00, 0x01, 0x02])), false);
  assert.equal(validateOpusPacket(Buffer.from([0x6b, 0x07, 1, 2, 3, 4, 5, 6, 7])), false);
  // Valid code = 3 CBR with M = 2 (2 * 20ms = 40ms) and even payload (4 bytes)
  assert.equal(validateOpusPacket(Buffer.from([0x6b, 0x02, 1, 2, 3, 4])), true);

  // Empty and > 1500 byte packets rejected
  assert.equal(validateOpusPacket(Buffer.alloc(0)), false);
  assert.equal(validateOpusPacket(Buffer.alloc(1501, 0x68)), false);
});

test('validateAudioEnvelope checks 0x02 tag, non-zero UUID, and Opus payload', () => {
  const validOpus = Buffer.from([0x68, 0xde, 0xad, 0xbe, 0xef]);
  assert.equal(validateAudioEnvelope(makeAudioEnvelope(validOpus)), true);

  // Zero UUID rejected
  assert.equal(validateAudioEnvelope(makeAudioEnvelope(validOpus, true)), false);

  // Wrong tag byte rejected
  const wrongTag = makeAudioEnvelope(validOpus);
  wrongTag[0] = 0x01;
  assert.equal(validateAudioEnvelope(wrongTag), false);

  // Invalid Opus inside envelope rejected (code=2 length overflow)
  const badOpus = Buffer.from([0x6a, 200, 0x01]);
  assert.equal(validateAudioEnvelope(makeAudioEnvelope(badOpus)), false);
});

test('isAllowedPluginCloseCode restricts close codes', () => {
  assert.equal(isAllowedPluginCloseCode(1000), true);
  assert.equal(isAllowedPluginCloseCode(4001), true);
  assert.equal(isAllowedPluginCloseCode(4004), true);
  assert.equal(isAllowedPluginCloseCode(4999), false);
  assert.equal(isAllowedPluginCloseCode(1005), false);
});

test('real vendored opus-recorder encoder packets pass validateOpusPacket', async () => {
  const encoderPath = path.resolve(__dirname, '../../webpage/lib/encoderWorker.min.js');
  if (!fs.existsSync(encoderPath)) return;

  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const encModule = require(encoderPath);
  const encOnmessage = (global as Record<string, unknown>).onmessage as (ev: { data: unknown }) => void;
  await encModule.Module.mainReady;

  const pages: Uint8Array[] = [];
  (global as Record<string, unknown>).postMessage = (msg: { page?: Uint8Array } | null) => {
    if (msg?.page) pages.push(msg.page);
  };

  encOnmessage({
    data: {
      command: 'init',
      encoderApplication: 2048,
      encoderFrameSize: 20,
      encoderSampleRate: 48000,
      encoderBitRate: 32000,
      maxFramesPerPage: 1,
      numberOfChannels: 1,
      originalSampleRate: 48000,
      resampleQuality: 3,
      serial: 4242
    }
  });
  encOnmessage({ data: { command: 'getHeaderPages' } });

  const frame = new Float32Array(960);
  for (let i = 0; i < 960; i++) frame[i] = 0.4 * Math.sin((2 * Math.PI * 440 * i) / 48000);
  for (let n = 0; n < 10; n++) {
    encOnmessage({ data: { command: 'encode', buffers: [frame] } });
  }

  // Extract bare Opus packets from audio Ogg pages (skip first 2 OpusHead/OpusTags pages)
  const audioPages = pages.slice(2);
  assert.ok(audioPages.length >= 5, 'Expected encoded audio pages');

  let checkedPackets = 0;
  for (const page of audioPages) {
    const segCount = page[26];
    let offset = 27 + segCount;
    const parts: Uint8Array[] = [];
    for (let i = 0; i < segCount; i++) {
      const lacing = page[27 + i];
      parts.push(page.subarray(offset, offset + lacing));
      offset += lacing;
      if (lacing < 255) {
        const packet = Buffer.concat(parts.map((p) => Buffer.from(p)));
        parts.length = 0;
        assert.equal(
          validateOpusPacket(packet, { requireMono: true, maxDurationMs: 60 }),
          true,
          `Real encoder Opus packet failed validation (len=${packet.length}, toc=0x${packet[0].toString(16)})`
        );
        assert.equal(validateAudioEnvelope(makeAudioEnvelope(packet)), true);
        checkedPackets++;
      }
    }
  }
  assert.ok(checkedPackets >= 5);
});
