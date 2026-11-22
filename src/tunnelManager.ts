import crypto from 'crypto';
import type { IncomingMessage } from 'http';
import { WebSocket, type RawData } from 'ws';
import type { Logger, ProxyConfig } from './config';
import {
  OP_CLIENT_BINARY,
  OP_CLIENT_CLOSE,
  OP_CLIENT_TEXT,
  OP_MULTI_BINARY,
  OP_MULTI_TEXT,
  PROTOCOL_VERSION,
  decodeTunnelFrame,
  encodeClientBinary,
  encodeClientClose,
  encodeClientOpen,
  encodeClientText
} from './protocol';
import {
  TokenBucket,
  ViolationTracker,
  isAllowedPluginCloseCode,
  sanitizeCloseReason,
  validateAudioEnvelope,
  validateServerToClientJson,
  validateTunnelHello
} from './validation';

const SERVER_ID_ALPHABET = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
const MAX_GRACE_ENTRIES = 5000;

export interface AttachedClient {
  readonly clientId: number;
  readonly ws: WebSocket;
  readonly ip: string;
  readonly sessionUuid: string;
  alive: boolean;
  closedByPlugin: boolean;
}

export interface ServerTunnel {
  readonly serverId: string;
  readonly secretHash: Buffer | null;
  readonly ws: WebSocket;
  readonly ip: string;
  readonly connectedAt: number;
  alive: boolean;
  nextClientId: number;
  readonly clients: Map<number, AttachedClient>;
  readonly violations: ViolationTracker;
  readonly textBucket: TokenBucket;
  readonly audioBucket: TokenBucket;
}

interface GraceEntry {
  secretHash: Buffer;
  expiresAt: number;
}

export type AttachResult =
  | { status: 'attached'; tunnel: ServerTunnel; client: AttachedClient }
  | { status: 'not_found' }
  | { status: 'reconnecting' }
  | { status: 'server_full' };

function rawDataToBuffer(data: RawData): Buffer {
  if (Buffer.isBuffer(data)) return data;
  if (Array.isArray(data)) return Buffer.concat(data);
  return Buffer.from(data);
}

function sha256(value: string): Buffer {
  return crypto.createHash('sha256').update(value, 'utf8').digest();
}

function timingSafeEquals(a: Buffer | null, rawSecret: string | undefined): boolean {
  if (!a || !rawSecret) return false;
  const b = sha256(rawSecret);
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function generateServerId(length = 12): string {
  const bytes = crypto.randomBytes(length);
  let out = '';
  for (let i = 0; i < length; i++) {
    out += SERVER_ID_ALPHABET[bytes[i] % SERVER_ID_ALPHABET.length];
  }
  return out;
}

export class TunnelManager {
  private readonly tunnels = new Map<string, ServerTunnel>();
  private readonly tunnelsByIp = new Map<string, number>();
  private readonly graceMap = new Map<string, GraceEntry>();
  private readonly heartbeatTimer: NodeJS.Timeout;

  constructor(
    private readonly config: ProxyConfig,
    private readonly logger: Logger
  ) {
    this.heartbeatTimer = setInterval(() => this.runMaintenanceTick(), config.heartbeatIntervalMs);
    this.heartbeatTimer.unref();
  }

  get serverCount(): number {
    return this.tunnels.size;
  }

  get clientCount(): number {
    let total = 0;
    for (const t of this.tunnels.values()) {
      total += t.clients.size;
    }
    return total;
  }

  handleTunnelConnection(ws: WebSocket, req: IncomingMessage, remoteIp: string): void {
    const ipCount = this.tunnelsByIp.get(remoteIp) ?? 0;
    if (this.tunnels.size >= this.config.maxServers) {
      this.rejectTunnel(ws, 1013, 'Proxy server capacity reached');
      return;
    }
    if (ipCount >= this.config.maxTunnelsPerIp) {
      this.rejectTunnel(ws, 1008, 'Too many server tunnels from this IP');
      return;
    }

    let tunnel: ServerTunnel | null = null;
    let cleanedUp = false;

    const handshakeTimeout = setTimeout(() => {
      if (!tunnel && ws.readyState === WebSocket.OPEN) {
        this.rejectTunnel(ws, 1008, 'Handshake timeout');
      }
    }, this.config.handshakeTimeoutMs);
    handshakeTimeout.unref();

    ws.on('pong', () => {
      if (tunnel) tunnel.alive = true;
    });

    ws.on('message', (data: RawData, isBinary: boolean) => {
      if (!tunnel) {
        clearTimeout(handshakeTimeout);
        if (isBinary) {
          this.rejectTunnel(ws, 1008, 'Expected JSON hello handshake');
          return;
        }
        const helloText = rawDataToBuffer(data).toString('utf8');
        const hello = validateTunnelHello(helloText);
        if (!hello) {
          this.rejectTunnel(ws, 1008, 'Invalid hello handshake');
          return;
        }
        tunnel = this.completeHandshake(ws, req, remoteIp, hello.serverId, hello.serverSecret);
        return;
      }

      if (!isBinary) {
        // After handshake, only multiplexed binary frames are valid on the tunnel.
        this.recordTunnelViolation(tunnel, 'Unexpected text frame after handshake');
        return;
      }

      const buf = rawDataToBuffer(data);
      this.handleTunnelBinaryFrame(tunnel, buf);
    });

    const cleanup = (): void => {
      if (cleanedUp) return;
      cleanedUp = true;
      clearTimeout(handshakeTimeout);
      if (!tunnel) return;
      this.removeTunnel(tunnel);
    };

    ws.on('close', cleanup);
    ws.on('error', (err) => {
      this.logger.debug(`Tunnel socket error (${tunnel?.serverId ?? remoteIp}): ${err.message}`);
      cleanup();
    });
  }

  attachClient(
    serverId: string,
    sessionUuid: string,
    clientWs: WebSocket,
    clientIp: string
  ): AttachResult {
    const tunnel = this.tunnels.get(serverId);
    if (!tunnel || tunnel.ws.readyState !== WebSocket.OPEN) {
      const grace = this.graceMap.get(serverId);
      if (grace && grace.expiresAt > Date.now()) {
        return { status: 'reconnecting' };
      }
      return { status: 'not_found' };
    }

    if (tunnel.clients.size >= this.config.maxClientsPerServer) {
      return { status: 'server_full' };
    }

    const clientId = this.allocateClientId(tunnel);
    const client: AttachedClient = {
      clientId,
      ws: clientWs,
      ip: clientIp,
      sessionUuid,
      alive: true,
      closedByPlugin: false
    };

    tunnel.clients.set(clientId, client);
    this.sendToTunnel(tunnel, encodeClientOpen(clientId, sessionUuid), false);
    this.logger.debug(`Attached client #${clientId} to server ${serverId} (session=${sessionUuid})`);
    return { status: 'attached', tunnel, client };
  }

  detachClient(tunnel: ServerTunnel, client: AttachedClient, code: number, reason: string): void {
    const current = tunnel.clients.get(client.clientId);
    if (current !== client) return;
    tunnel.clients.delete(client.clientId);

    if (!client.closedByPlugin && tunnel.ws.readyState === WebSocket.OPEN) {
      this.sendToTunnel(tunnel, encodeClientClose(client.clientId, code, reason), false);
    }
    this.logger.debug(`Detached client #${client.clientId} from server ${tunnel.serverId}`);
  }

  forwardClientText(tunnel: ServerTunnel, clientId: number, validatedJson: string): void {
    if (tunnel.ws.readyState !== WebSocket.OPEN) return;
    this.sendToTunnel(tunnel, encodeClientText(clientId, validatedJson), false);
  }

  forwardClientBinary(tunnel: ServerTunnel, clientId: number, opusPacket: Buffer): void {
    if (tunnel.ws.readyState !== WebSocket.OPEN) return;
    this.sendToTunnel(tunnel, encodeClientBinary(clientId, opusPacket), true);
  }

  shutdown(): void {
    clearInterval(this.heartbeatTimer);
    for (const tunnel of Array.from(this.tunnels.values())) {
      for (const client of tunnel.clients.values()) {
        client.closedByPlugin = true;
        try {
          if (client.ws.readyState === WebSocket.OPEN) {
            client.ws.send(JSON.stringify({ type: 'info', message: 'Proxy server restarting' }));
            client.ws.close(1012, 'Proxy server restarting');
          }
        } catch {
          // ignore
        }
      }
      tunnel.clients.clear();
      try {
        if (tunnel.ws.readyState === WebSocket.OPEN) {
          tunnel.ws.close(1012, 'Proxy server restarting');
        }
      } catch {
        // ignore
      }
    }
    this.tunnels.clear();
    this.tunnelsByIp.clear();
    this.graceMap.clear();
  }

  // --- Internals ---

  private completeHandshake(
    ws: WebSocket,
    req: IncomingMessage,
    remoteIp: string,
    requestedId: string | undefined,
    rawSecret: string | undefined
  ): ServerTunnel | null {
    let serverId: string;
    const secretHash = rawSecret ? sha256(rawSecret) : null;

    if (requestedId) {
      const existing = this.tunnels.get(requestedId);
      if (existing) {
        if (!timingSafeEquals(existing.secretHash, rawSecret)) {
          this.rejectTunnel(ws, 4003, 'Server ID already in use');
          return null;
        }
        // Legitimate reconnect from the same Minecraft server: close stale tunnel.
        this.logger.info(`Replacing active tunnel for server ${requestedId} (reconnect)`);
        this.removeTunnel(existing, /* saveGrace */ false);
        try {
          if (existing.ws.readyState === WebSocket.OPEN) {
            existing.ws.close(4001, 'Replaced by reconnect');
          }
        } catch {
          // ignore
        }
      } else {
        const grace = this.graceMap.get(requestedId);
        if (grace && grace.expiresAt > Date.now()) {
          if (!timingSafeEquals(grace.secretHash, rawSecret)) {
            this.rejectTunnel(ws, 4003, 'Server ID temporarily reserved');
            return null;
          }
          this.graceMap.delete(requestedId);
        }
      }
      serverId = requestedId;
    } else {
      do {
        serverId = generateServerId(12);
      } while (this.tunnels.has(serverId) || this.graceMap.has(serverId));
    }

    const tunnel: ServerTunnel = {
      serverId,
      secretHash,
      ws,
      ip: remoteIp,
      connectedAt: Date.now(),
      alive: true,
      nextClientId: 1,
      clients: new Map(),
      violations: new ViolationTracker(15, 10_000),
      textBucket: new TokenBucket(200, 100),
      audioBucket: new TokenBucket(800, 600)
    };

    this.tunnels.set(serverId, tunnel);
    this.tunnelsByIp.set(remoteIp, (this.tunnelsByIp.get(remoteIp) ?? 0) + 1);

    const linkTemplate = `${this.resolvePublicOrigin(req)}/voicechat.html?id=${serverId}.{uuid}`;
    const welcome = JSON.stringify({
      type: 'welcome',
      protocol: PROTOCOL_VERSION,
      serverId,
      linkTemplate,
      maxClients: this.config.maxClientsPerServer
    });

    try {
      ws.send(welcome);
    } catch {
      this.removeTunnel(tunnel, false);
      return null;
    }

    this.logger.info(`Server tunnel connected: id=${serverId} ip=${remoteIp} active=${this.tunnels.size}`);
    return tunnel;
  }

  private removeTunnel(tunnel: ServerTunnel, saveGrace = true): void {
    const active = this.tunnels.get(tunnel.serverId);
    if (active !== tunnel) return;

    this.tunnels.delete(tunnel.serverId);

    const nextIpCount = (this.tunnelsByIp.get(tunnel.ip) ?? 1) - 1;
    if (nextIpCount <= 0) {
      this.tunnelsByIp.delete(tunnel.ip);
    } else {
      this.tunnelsByIp.set(tunnel.ip, nextIpCount);
    }

    if (saveGrace && tunnel.secretHash && this.config.gracePeriodMs > 0) {
      if (this.graceMap.size >= MAX_GRACE_ENTRIES) {
        const oldestKey = this.graceMap.keys().next().value;
        if (oldestKey !== undefined) this.graceMap.delete(oldestKey);
      }
      this.graceMap.set(tunnel.serverId, {
        secretHash: tunnel.secretHash,
        expiresAt: Date.now() + this.config.gracePeriodMs
      });
    }

    // Close attached browser clients with 1012 so app.js automatically retries.
    for (const client of tunnel.clients.values()) {
      client.closedByPlugin = true;
      try {
        if (client.ws.readyState === WebSocket.OPEN) {
          client.ws.send(
            JSON.stringify({ type: 'info', message: 'Minecraft server disconnected — reconnecting...' })
          );
          client.ws.close(1012, 'Minecraft server disconnected');
        }
      } catch {
        // ignore
      }
    }
    tunnel.clients.clear();

    this.logger.info(`Server tunnel disconnected: id=${tunnel.serverId} active=${this.tunnels.size}`);
  }

  private handleTunnelBinaryFrame(tunnel: ServerTunnel, buf: Buffer): void {
    const decoded = decodeTunnelFrame(buf, this.config.maxClientsPerServer);
    if (!decoded) {
      this.recordTunnelViolation(tunnel, 'Malformed tunnel binary frame');
      return;
    }

    switch (decoded.opcode) {
      case OP_CLIENT_CLOSE: {
        if (!isAllowedPluginCloseCode(decoded.code)) {
          this.recordTunnelViolation(tunnel, `Disallowed close code ${decoded.code}`);
          return;
        }
        const client = tunnel.clients.get(decoded.clientId);
        if (!client) return;
        client.closedByPlugin = true;
        tunnel.clients.delete(decoded.clientId);
        const reason = sanitizeCloseReason(decoded.reasonBytes);
        try {
          if (client.ws.readyState === WebSocket.OPEN) {
            client.ws.close(decoded.code, reason);
          }
        } catch {
          // ignore
        }
        return;
      }

      case OP_CLIENT_TEXT: {
        if (!tunnel.textBucket.consume(1)) {
          this.logger.debug(`Dropping text frame from ${tunnel.serverId}: text rate limit`);
          return;
        }
        const canonical = validateServerToClientJson(decoded.payload);
        if (!canonical) {
          this.recordTunnelViolation(tunnel, 'Invalid plugin->browser JSON payload');
          return;
        }
        const client = tunnel.clients.get(decoded.clientId);
        if (!client || client.ws.readyState !== WebSocket.OPEN) return;
        this.sendTextToClient(client, canonical);
        return;
      }

      case OP_CLIENT_BINARY: {
        if (!tunnel.audioBucket.consume(1)) return;
        if (!validateAudioEnvelope(decoded.payload)) {
          this.recordTunnelViolation(tunnel, 'Invalid plugin->browser Opus audio envelope');
          return;
        }
        const client = tunnel.clients.get(decoded.clientId);
        if (!client || client.ws.readyState !== WebSocket.OPEN) return;
        this.sendAudioToClient(client, decoded.payload);
        return;
      }

      case OP_MULTI_BINARY: {
        if (!tunnel.audioBucket.consume(1)) return;
        if (!validateAudioEnvelope(decoded.payload)) {
          this.recordTunnelViolation(tunnel, 'Invalid MULTI_BINARY Opus audio envelope');
          return;
        }
        for (const clientId of decoded.clientIds) {
          const client = tunnel.clients.get(clientId);
          if (!client || client.ws.readyState !== WebSocket.OPEN) continue;
          this.sendAudioToClient(client, decoded.payload);
        }
        return;
      }

      case OP_MULTI_TEXT: {
        if (!tunnel.textBucket.consume(1)) return;
        const canonical = validateServerToClientJson(decoded.payload);
        if (!canonical) {
          this.recordTunnelViolation(tunnel, 'Invalid MULTI_TEXT JSON payload');
          return;
        }
        for (const clientId of decoded.clientIds) {
          const client = tunnel.clients.get(clientId);
          if (!client || client.ws.readyState !== WebSocket.OPEN) continue;
          this.sendTextToClient(client, canonical);
        }
        return;
      }
    }
  }

  private sendTextToClient(client: AttachedClient, text: string): void {
    try {
      client.ws.send(text);
    } catch {
      // ignore
    }
  }

  private sendAudioToClient(client: AttachedClient, audioEnvelope: Buffer): void {
    // Drop audio frames for lagging browser sockets instead of building latency/memory pressure.
    if (client.ws.bufferedAmount > this.config.clientMaxBufferedBytes) return;
    try {
      client.ws.send(audioEnvelope, { binary: true });
    } catch {
      // ignore
    }
  }

  private sendToTunnel(tunnel: ServerTunnel, frame: Buffer, droppableAudio: boolean): void {
    if (droppableAudio && tunnel.ws.bufferedAmount > this.config.tunnelMaxBufferedBytes) {
      return;
    }
    try {
      tunnel.ws.send(frame, { binary: true });
    } catch {
      // ignore
    }
  }

  private allocateClientId(tunnel: ServerTunnel): number {
    for (let i = 0; i < 65_536; i++) {
      const id = tunnel.nextClientId;
      tunnel.nextClientId = id >= 0x7fff_ffff ? 1 : id + 1;
      if (!tunnel.clients.has(id)) return id;
    }
    return tunnel.nextClientId++;
  }

  private recordTunnelViolation(tunnel: ServerTunnel, reason: string): void {
    this.logger.warn(`Tunnel ${tunnel.serverId} protocol violation: ${reason}`);
    if (tunnel.violations.record()) {
      this.logger.warn(`Disconnecting tunnel ${tunnel.serverId}: too many protocol violations`);
      this.rejectTunnel(tunnel.ws, 1008, 'Protocol violation');
    }
  }

  private rejectTunnel(ws: WebSocket, code: number, message: string): void {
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

  private resolvePublicOrigin(req: IncomingMessage): string {
    if (this.config.publicUrl) return this.config.publicUrl;

    const trustProxy = this.config.trustProxy !== false;
    const forwardedProto = trustProxy ? firstHeaderValue(req.headers['x-forwarded-proto']) : undefined;
    const forwardedHost = trustProxy ? firstHeaderValue(req.headers['x-forwarded-host']) : undefined;

    const proto = forwardedProto === 'https' || forwardedProto === 'http' ? forwardedProto : 'http';
    const host = forwardedHost || req.headers.host || `${this.config.host}:${this.config.port}`;
    return `${proto}://${host}`;
  }

  private runMaintenanceTick(): void {
    const now = Date.now();
    for (const [id, entry] of this.graceMap.entries()) {
      if (entry.expiresAt <= now) {
        this.graceMap.delete(id);
      }
    }

    for (const tunnel of Array.from(this.tunnels.values())) {
      if (!tunnel.alive) {
        this.logger.warn(`Terminating unresponsive tunnel ${tunnel.serverId}`);
        tunnel.ws.terminate();
        this.removeTunnel(tunnel);
        continue;
      }
      tunnel.alive = false;
      try {
        tunnel.ws.ping();
      } catch {
        tunnel.ws.terminate();
      }

      for (const client of Array.from(tunnel.clients.values())) {
        if (!client.alive) {
          client.ws.terminate();
          continue;
        }
        client.alive = false;
        try {
          client.ws.ping();
        } catch {
          client.ws.terminate();
        }
      }
    }
  }
}

function firstHeaderValue(header: string | string[] | undefined): string | undefined {
  if (!header) return undefined;
  const raw = Array.isArray(header) ? header[0] : header;
  return raw.split(',')[0]?.trim().toLowerCase() || undefined;
}
