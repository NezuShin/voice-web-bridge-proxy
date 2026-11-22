import type { IncomingMessage } from 'http';
import { WebSocket, type RawData } from 'ws';
import type { Logger, ProxyConfig } from './config';
import type { AttachedClient, ServerTunnel, TunnelManager } from './tunnelManager';
import {
  TokenBucket,
  ViolationTracker,
  parseBrowserSessionId,
  validateClientToServerJson,
  validateOpusPacket
} from './validation';

function rawDataToBuffer(data: RawData): Buffer {
  if (Buffer.isBuffer(data)) return data;
  if (Array.isArray(data)) return Buffer.concat(data);
  return Buffer.from(data);
}

export class ClientHandler {
  private totalClients = 0;
  private readonly clientsByIp = new Map<string, number>();

  constructor(
    private readonly config: ProxyConfig,
    private readonly tunnels: TunnelManager,
    private readonly logger: Logger
  ) {}

  handleClientConnection(ws: WebSocket, req: IncomingMessage, remoteIp: string): void {
    const ipCount = this.clientsByIp.get(remoteIp) ?? 0;
    if (this.totalClients >= this.config.maxClientsTotal) {
      this.reject(ws, 1013, 'Proxy client capacity reached');
      return;
    }
    if (ipCount >= this.config.maxClientsPerIp) {
      this.reject(ws, 1008, 'Too many browser voice connections from this IP');
      return;
    }

    let idParam: string | null = null;
    try {
      const url = new URL(req.url || '/', 'http://localhost');
      idParam = url.searchParams.get('id');
    } catch {
      idParam = null;
    }

    const parsed = parseBrowserSessionId(idParam);
    if (!parsed) {
      this.reject(ws, 4004, 'Invalid or missing id parameter');
      return;
    }

    const attached = this.tunnels.attachClient(parsed.serverId, parsed.sessionUuid, ws, remoteIp);
    if (attached.status === 'not_found') {
      this.reject(ws, 4004, 'Minecraft server is not connected to proxy');
      return;
    }
    if (attached.status === 'reconnecting') {
      try {
        ws.send(JSON.stringify({ type: 'info', message: 'Minecraft server is reconnecting...' }));
        ws.close(1012, 'Minecraft server is reconnecting');
      } catch {
        // ignore
      }
      return;
    }
    if (attached.status === 'server_full') {
      this.reject(ws, 1013, 'Server voice client limit reached');
      return;
    }

    const { tunnel, client } = attached;
    this.totalClients++;
    this.clientsByIp.set(remoteIp, ipCount + 1);

    this.bindClientEvents(ws, tunnel, client, remoteIp);
  }

  private bindClientEvents(
    ws: WebSocket,
    tunnel: ServerTunnel,
    client: AttachedClient,
    remoteIp: string
  ): void {
    // 50 fps normal speech + burst headroom; ~24 KB/s cap blocks arbitrary binary tunneling
    const textBucket = new TokenBucket(15, 10);
    const audioFrameBucket = new TokenBucket(30, 75);
    const audioByteBucket = new TokenBucket(32_768, 24_576);
    const violations = new ViolationTracker(10, 10_000);

    let cleanedUp = false;

    ws.on('pong', () => {
      client.alive = true;
    });

    ws.on('message', (data: RawData, isBinary: boolean) => {
      if (!isBinary) {
        if (!textBucket.consume(1)) {
          this.logger.debug(`Client #${client.clientId} (${tunnel.serverId}) exceeded text rate limit`);
          return;
        }
        const rawText = rawDataToBuffer(data).toString('utf8');
        const canonical = validateClientToServerJson(rawText);
        if (!canonical) {
          this.logger.debug(`Rejected invalid browser JSON from ${remoteIp} for ${tunnel.serverId}`);
          if (violations.record()) {
            this.reject(ws, 1008, 'Protocol violation');
          }
          return;
        }
        this.tunnels.forwardClientText(tunnel, client.clientId, canonical);
        return;
      }

      const buf = rawDataToBuffer(data);
      if (!audioFrameBucket.consume(1) || !audioByteBucket.consume(buf.length)) {
        return;
      }

      if (!validateOpusPacket(buf, { requireMono: true, maxDurationMs: 60 })) {
        this.logger.debug(`Rejected invalid Opus packet (${buf.length}B) from ${remoteIp}`);
        if (violations.record()) {
          this.reject(ws, 1008, 'Invalid audio payload');
        }
        return;
      }

      this.tunnels.forwardClientBinary(tunnel, client.clientId, buf);
    });

    const cleanup = (code = 1000, reasonBuf?: Buffer): void => {
      if (cleanedUp) return;
      cleanedUp = true;

      this.totalClients = Math.max(0, this.totalClients - 1);
      const nextCount = (this.clientsByIp.get(remoteIp) ?? 1) - 1;
      if (nextCount <= 0) {
        this.clientsByIp.delete(remoteIp);
      } else {
        this.clientsByIp.set(remoteIp, nextCount);
      }

      const reason = reasonBuf ? reasonBuf.toString('utf8').slice(0, 120) : '';
      this.tunnels.detachClient(tunnel, client, code, reason);
    };

    ws.on('close', (code, reasonBuf) => cleanup(code, reasonBuf));
    ws.on('error', () => cleanup(1006));
  }

  private reject(ws: WebSocket, code: number, message: string): void {
    try {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: 'error', message }));
        ws.close(code, message.slice(0, 120));
      }
    } catch {
      try {
        ws.terminate();
      } catch {
        // ignore
      }
    }
  }
}
