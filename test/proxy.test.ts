import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'net';
import WebSocket, { type RawData } from 'ws';
import { createProxyServer, type ProxyServerInstance } from '../src/app';
import { loadConfig } from '../src/config';
import {
  OP_CLIENT_BINARY,
  OP_CLIENT_CLOSE,
  OP_CLIENT_OPEN,
  OP_CLIENT_TEXT,
  OP_MULTI_BINARY,
  OP_MULTI_TEXT,
  encodeClientBinary,
  encodeClientClose,
  encodeClientText
} from '../src/protocol';

const PLAYER_A_SESSION = '11111111-1111-4111-8111-111111111111';
const PLAYER_B_SESSION = '22222222-2222-4222-8222-222222222222';
const PLAYER_A_UUID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const SECRET_A = '1'.repeat(64);
const SECRET_B = '2'.repeat(64);

function encodeMultiBinary(clientIds: number[], payload: Buffer): Buffer {
  const buf = Buffer.alloc(1 + 2 + clientIds.length * 4 + payload.length);
  buf[0] = OP_MULTI_BINARY;
  buf.writeUInt16BE(clientIds.length, 1);
  for (let i = 0; i < clientIds.length; i++) {
    buf.writeUInt32BE(clientIds[i], 3 + i * 4);
  }
  payload.copy(buf, 3 + clientIds.length * 4);
  return buf;
}

function encodeMultiText(clientIds: number[], text: string): Buffer {
  const utf8 = Buffer.from(text, 'utf8');
  const buf = Buffer.alloc(1 + 2 + clientIds.length * 4 + utf8.length);
  buf[0] = OP_MULTI_TEXT;
  buf.writeUInt16BE(clientIds.length, 1);
  for (let i = 0; i < clientIds.length; i++) {
    buf.writeUInt32BE(clientIds[i], 3 + i * 4);
  }
  utf8.copy(buf, 3 + clientIds.length * 4);
  return buf;
}

function makeAudioEnvelope(opus: Buffer): Buffer {
  const out = Buffer.alloc(17 + opus.length);
  out[0] = 0x02;
  out[1] = 0xaa;
  out[16] = 0xbb;
  opus.copy(out, 17);
  return out;
}

function toBuf(data: RawData): Buffer {
  if (Buffer.isBuffer(data)) return data;
  if (Array.isArray(data)) return Buffer.concat(data);
  return Buffer.from(data);
}

class MessageQueue {
  private readonly items: Array<{ data: Buffer; isBinary: boolean }> = [];
  private readonly waiters: Array<(item: { data: Buffer; isBinary: boolean }) => void> = [];

  constructor(ws: WebSocket) {
    ws.on('message', (data, isBinary) => {
      const item = { data: toBuf(data), isBinary };
      const waiter = this.waiters.shift();
      if (waiter) waiter(item);
      else this.items.push(item);
    });
  }

  next(timeoutMs = 2000): Promise<{ data: Buffer; isBinary: boolean }> {
    const existing = this.items.shift();
    if (existing) return Promise.resolve(existing);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Timed out waiting for WS message')), timeoutMs);
      this.waiters.push((item) => {
        clearTimeout(timer);
        resolve(item);
      });
    });
  }

  expectNoMessage(waitMs = 150): Promise<void> {
    if (this.items.length > 0) {
      return Promise.reject(new Error('Unexpected WS message received'));
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = this.waiters.indexOf(onMsg);
        if (idx >= 0) this.waiters.splice(idx, 1);
        resolve();
      }, waitMs);
      const onMsg = (): void => {
        clearTimeout(timer);
        reject(new Error('Unexpected WS message received'));
      };
      this.waiters.push(onMsg);
    });
  }
}

async function waitOpen(ws: WebSocket): Promise<void> {
  if (ws.readyState === WebSocket.OPEN) return;
  await new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve());
    ws.once('error', reject);
  });
}

async function waitClose(ws: WebSocket): Promise<{ code: number; reason: string }> {
  if (ws.readyState === WebSocket.CLOSED) return { code: 1006, reason: '' };
  return new Promise((resolve) => {
    ws.once('close', (code, reason) => resolve({ code, reason: reason.toString('utf8') }));
  });
}

async function startTestProxy(
  overrides: Partial<ReturnType<typeof loadConfig>> = {}
): Promise<{ instance: ProxyServerInstance; baseHttp: string; baseWs: string }> {
  const config = loadConfig({
    host: '127.0.0.1',
    port: 0,
    publicUrl: 'https://voice.test.example',
    logLevel: 'silent',
    gracePeriodMs: 60_000,
    ...overrides
  });
  const instance = createProxyServer(config);
  await new Promise<void>((resolve) => {
    instance.server.listen(0, '127.0.0.1', () => resolve());
  });
  const { port } = instance.server.address() as AddressInfo;
  return {
    instance,
    baseHttp: `http://127.0.0.1:${port}`,
    baseWs: `ws://127.0.0.1:${port}`
  };
}

test('Express serves webpageDir statically without filters and exposes /health', async () => {
  assert.equal(loadConfig().webpageDir, path.resolve(__dirname, '../webpage'));

  const tmpWebpage = fs.mkdtempSync(path.join(os.tmpdir(), 'vwb-webpage-'));
  fs.mkdirSync(path.join(tmpWebpage, 'lib'), { recursive: true });
  fs.mkdirSync(path.join(tmpWebpage, 'extra'), { recursive: true });
  fs.writeFileSync(path.join(tmpWebpage, 'voicechat.html'), '<!doctype html><title>VOICE WEB BRIDGE</title>');
  fs.writeFileSync(path.join(tmpWebpage, 'lib', 'decoderWorker.min.wasm'), Buffer.from([0x00, 0x61, 0x73, 0x6d]));
  fs.writeFileSync(path.join(tmpWebpage, 'README.md'), '# Webpage Readme');
  fs.writeFileSync(path.join(tmpWebpage, 'extra', 'custom.txt'), 'unfiltered static asset');

  const { instance, baseHttp } = await startTestProxy({ webpageDir: tmpWebpage });
  try {
    const htmlRes = await fetch(`${baseHttp}/voicechat.html`);
    assert.equal(htmlRes.status, 200);
    assert.equal(htmlRes.headers.get('referrer-policy'), 'no-referrer');
    const html = await htmlRes.text();
    assert.ok(html.includes('VOICE WEB BRIDGE'));

    const rootRes = await fetch(`${baseHttp}/`);
    assert.equal(rootRes.status, 200);
    assert.ok((await rootRes.text()).includes('VOICE WEB BRIDGE'));

    const wasmRes = await fetch(`${baseHttp}/lib/decoderWorker.min.wasm`);
    assert.equal(wasmRes.status, 200);
    assert.match(wasmRes.headers.get('content-type') ?? '', /^application\/wasm\b/);

    const readmeRes = await fetch(`${baseHttp}/README.md`);
    assert.equal(readmeRes.status, 200);

    const extraRes = await fetch(`${baseHttp}/extra/custom.txt`);
    assert.equal(extraRes.status, 200);
    assert.equal(await extraRes.text(), 'unfiltered static asset');

    const missingRes = await fetch(`${baseHttp}/missing.txt`);
    assert.equal(missingRes.status, 404);

    const healthRes = await fetch(`${baseHttp}/health`);
    assert.equal(healthRes.status, 200);
    const health = (await healthRes.json()) as { status: string; servers: number; clients: number };
    assert.equal(health.status, 'ok');
    assert.equal(health.servers, 0);
    assert.equal(health.clients, 0);
  } finally {
    await instance.close();
    fs.rmSync(tmpWebpage, { recursive: true, force: true });
  }
});

test('End-to-end tunnel over plain ws:// proxies valid plugin/browser JSON, Opus, and MULTI fan-out', async () => {
  const { instance, baseWs, baseHttp } = await startTestProxy();
  try {
    // 1. Plugin connects over plain ws:// (HTTP upgrade)
    const pluginWs = new WebSocket(`${baseWs}/bridge-ws`);
    const pluginQ = new MessageQueue(pluginWs);
    await waitOpen(pluginWs);

    pluginWs.send(
      JSON.stringify({
        type: 'hello',
        protocol: 1,
        serverId: 'smallsrv01',
        serverSecret: SECRET_A,
        pluginVersion: '0.1.0'
      })
    );

    const welcomeMsg = await pluginQ.next();
    assert.equal(welcomeMsg.isBinary, false);
    const welcome = JSON.parse(welcomeMsg.data.toString('utf8')) as {
      type: string;
      serverId: string;
      linkTemplate: string;
    };
    assert.equal(welcome.type, 'welcome');
    assert.equal(welcome.serverId, 'smallsrv01');
    assert.equal(welcome.linkTemplate, 'https://voice.test.example/voicechat.html?id=smallsrv01.{uuid}');

    // 2. Two browsers connect to /voice-ws?id=smallsrv01.<uuid>
    const clientA = new WebSocket(`${baseWs}/voice-ws?id=smallsrv01.${PLAYER_A_SESSION}`);
    const clientAQ = new MessageQueue(clientA);
    await waitOpen(clientA);

    const openA = await pluginQ.next();
    assert.equal(openA.isBinary, true);
    assert.equal(openA.data[0], OP_CLIENT_OPEN);
    const clientAId = openA.data.readUInt32BE(1);
    assert.equal(openA.data.subarray(5).toString('utf8'), PLAYER_A_SESSION);

    const clientB = new WebSocket(`${baseWs}/voice-ws?id=smallsrv01.${PLAYER_B_SESSION}`);
    const clientBQ = new MessageQueue(clientB);
    await waitOpen(clientB);

    const openB = await pluginQ.next();
    assert.equal(openB.data[0], OP_CLIENT_OPEN);
    const clientBId = openB.data.readUInt32BE(1);
    assert.equal(openB.data.subarray(5).toString('utf8'), PLAYER_B_SESSION);

    // Health reflects 1 server, 2 clients
    const health = (await (await fetch(`${baseHttp}/health`)).json()) as {
      servers: number;
      clients: number;
    };
    assert.equal(health.servers, 1);
    assert.equal(health.clients, 2);

    // 3. Plugin sends welcome JSON to client A
    const welcomeJson = JSON.stringify({
      type: 'welcome',
      playerUuid: PLAYER_A_UUID,
      playerName: 'Steve',
      capabilities: ['players', 'ingame_mic']
    });
    pluginWs.send(encodeClientText(clientAId, welcomeJson), { binary: true });
    const receivedWelcome = await clientAQ.next();
    assert.equal(receivedWelcome.isBinary, false);
    assert.deepEqual(JSON.parse(receivedWelcome.data.toString('utf8')), JSON.parse(welcomeJson));

    // 4. Client A sends valid JSON config + valid mono Opus frame -> Plugin receives both
    clientA.send(JSON.stringify({ type: 'config', ingameTrigger: 'shift_f' }));
    const fwdText = await pluginQ.next();
    assert.equal(fwdText.data[0], OP_CLIENT_TEXT);
    assert.equal(fwdText.data.readUInt32BE(1), clientAId);
    assert.deepEqual(JSON.parse(fwdText.data.subarray(5).toString('utf8')), {
      type: 'config',
      ingameTrigger: 'shift_f'
    });

    const validOpus = Buffer.from([0x68, 0x01, 0x02, 0x03, 0x04, 0x05]);
    clientA.send(validOpus, { binary: true });
    const fwdBin = await pluginQ.next();
    assert.equal(fwdBin.data[0], OP_CLIENT_BINARY);
    assert.equal(fwdBin.data.readUInt32BE(1), clientAId);
    assert.deepEqual(fwdBin.data.subarray(5), validOpus);

    // 5. Plugin sends MULTI_BINARY audio envelope + MULTI_TEXT players list -> BOTH browsers receive
    const env = makeAudioEnvelope(validOpus);
    pluginWs.send(encodeMultiBinary([clientAId, clientBId], env), { binary: true });
    const audioA = await clientAQ.next();
    const audioB = await clientBQ.next();
    assert.equal(audioA.isBinary, true);
    assert.deepEqual(audioA.data, env);
    assert.deepEqual(audioB.data, env);

    const playersPayload = JSON.stringify({
      type: 'players',
      players: [{ uuid: PLAYER_A_UUID, name: 'Steve', mods: ['SVC'], web: true, voice: true }]
    });
    pluginWs.send(encodeMultiText([clientAId, clientBId], playersPayload), { binary: true });
    assert.deepEqual(JSON.parse((await clientAQ.next()).data.toString('utf8')), JSON.parse(playersPayload));
    assert.deepEqual(JSON.parse((await clientBQ.next()).data.toString('utf8')), JSON.parse(playersPayload));

    // 6. Plugin closes client B with 4001 (replaced)
    pluginWs.send(encodeClientClose(clientBId, 4001, 'New page opened'), { binary: true });
    const closedB = await waitClose(clientB);
    assert.equal(closedB.code, 4001);
    assert.equal(closedB.reason, 'New page opened');

    // 7. Client A disconnects -> Plugin receives OP_CLIENT_CLOSE
    clientA.close(1000, 'Done');
    const closeNotify = await pluginQ.next();
    assert.equal(closeNotify.data[0], OP_CLIENT_CLOSE);
    assert.equal(closeNotify.data.readUInt32BE(1), clientAId);

    pluginWs.close();
  } finally {
    await instance.close();
  }
});

test('Proxy blocks non-plugin data in both directions (arbitrary JSON and invalid binary)', async () => {
  const { instance, baseWs } = await startTestProxy();
  try {
    const pluginWs = new WebSocket(`${baseWs}/bridge-ws`);
    const pluginQ = new MessageQueue(pluginWs);
    await waitOpen(pluginWs);
    pluginWs.send(
      JSON.stringify({ type: 'hello', protocol: 1, serverId: 'strictsrv1', serverSecret: SECRET_A })
    );
    await pluginQ.next(); // welcome

    const client = new WebSocket(`${baseWs}/voice-ws?id=strictsrv1.${PLAYER_A_SESSION}`);
    const clientQ = new MessageQueue(client);
    await waitOpen(client);
    const openFrame = await pluginQ.next();
    const clientId = openFrame.data.readUInt32BE(1);

    // Browser tries to smuggle arbitrary JSON chat & invalid Opus binary -> plugin MUST NOT receive them
    client.send(JSON.stringify({ type: 'chat', text: 'free tunnel abuse!' }));
    client.send(JSON.stringify({ type: 'request_players', smuggled: 'data' }));
    client.send(Buffer.from([0x6a, 200, 0x01, 0x02]), { binary: true }); // invalid Opus code=2 overflow
    client.send(Buffer.from([0x6c, 0x01, 0x02]), { binary: true }); // stereo not allowed from browser
    await pluginQ.expectNoMessage(150);

    // Plugin tries to send arbitrary JSON & non-audio binary -> browser MUST NOT receive them
    pluginWs.send(
      encodeClientText(clientId, JSON.stringify({ type: 'arbitrary_tunnel', data: 'secret' })),
      { binary: true }
    );
    pluginWs.send(
      encodeClientBinary(clientId, Buffer.from('HTTP/1.1 200 OK\r\n\r\nhello world')),
      { binary: true }
    );
    await clientQ.expectNoMessage(150);

    client.close();
    pluginWs.close();
  } finally {
    await instance.close();
  }
});

test('Server ID anti-hijacking & grace-window reconnect (1012 for browsers)', async () => {
  const { instance, baseWs } = await startTestProxy();
  try {
    // Legitimate server connects with SECRET_A
    const plugin1 = new WebSocket(`${baseWs}/bridge-ws`);
    const q1 = new MessageQueue(plugin1);
    await waitOpen(plugin1);
    plugin1.send(
      JSON.stringify({ type: 'hello', protocol: 1, serverId: 'ownedSrv01', serverSecret: SECRET_A })
    );
    const w1 = JSON.parse((await q1.next()).data.toString('utf8')) as { type: string };
    assert.equal(w1.type, 'welcome');

    // Attacker tries to steal ownedSrv01 with SECRET_B -> rejected 4003
    const attacker = new WebSocket(`${baseWs}/bridge-ws`);
    await waitOpen(attacker);
    attacker.send(
      JSON.stringify({ type: 'hello', protocol: 1, serverId: 'ownedSrv01', serverSecret: SECRET_B })
    );
    const attackerClose = await waitClose(attacker);
    assert.equal(attackerClose.code, 4003);

    // Disconnect plugin1 -> server enters grace period
    plugin1.close();
    await waitClose(plugin1);

    // Browser connecting during grace period gets 1012 (auto-retryable by app.js) instead of 4004
    const browserDuringReconnect = new WebSocket(`${baseWs}/voice-ws?id=ownedSrv01.${PLAYER_A_SESSION}`);
    const browserClose = await waitClose(browserDuringReconnect);
    assert.equal(browserClose.code, 1012);

    // Attacker STILL cannot claim ownedSrv01 during grace period
    const attacker2 = new WebSocket(`${baseWs}/bridge-ws`);
    await waitOpen(attacker2);
    attacker2.send(
      JSON.stringify({ type: 'hello', protocol: 1, serverId: 'ownedSrv01', serverSecret: SECRET_B })
    );
    assert.equal((await waitClose(attacker2)).code, 4003);

    // Legitimate server reconnects with SECRET_A -> succeeds!
    const plugin2 = new WebSocket(`${baseWs}/bridge-ws`);
    const q2 = new MessageQueue(plugin2);
    await waitOpen(plugin2);
    plugin2.send(
      JSON.stringify({ type: 'hello', protocol: 1, serverId: 'ownedSrv01', serverSecret: SECRET_A })
    );
    const w2 = JSON.parse((await q2.next()).data.toString('utf8')) as {
      type: string;
      serverId: string;
    };
    assert.equal(w2.type, 'welcome');
    assert.equal(w2.serverId, 'ownedSrv01');

    plugin2.close();
  } finally {
    await instance.close();
  }
});
