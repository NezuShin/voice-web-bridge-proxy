import fs from 'fs';
import http, { type IncomingMessage, type Server } from 'http';
import type net from 'net';
import path from 'path';
import express, { type Express, type Request, type Response } from 'express';
import { WebSocketServer } from 'ws';
import { createLogger, type Logger, type ProxyConfig } from './config';
import { ClientHandler } from './clientHandler';
import { TunnelManager } from './tunnelManager';

export interface ProxyServerInstance {
  app: Express;
  server: Server;
  tunnelManager: TunnelManager;
  logger: Logger;
  close(): Promise<void>;
}

const STATIC_ALLOWLIST: ReadonlyArray<{
  route: string;
  relPath: string;
  contentType?: string;
  cacheControl: string;
}> = [
  { route: '/', relPath: 'voicechat.html', cacheControl: 'no-cache' },
  { route: '/voicechat.html', relPath: 'voicechat.html', cacheControl: 'no-cache' },
  { route: '/app.js', relPath: 'app.js', cacheControl: 'no-cache' },
  { route: '/styles.css', relPath: 'styles.css', cacheControl: 'no-cache' },
  {
    route: '/lib/encoderWorker.min.js',
    relPath: 'lib/encoderWorker.min.js',
    cacheControl: 'public, max-age=86400'
  },
  {
    route: '/lib/decoderWorker.min.js',
    relPath: 'lib/decoderWorker.min.js',
    cacheControl: 'public, max-age=86400'
  },
  {
    route: '/lib/decoderWorker.min.wasm',
    relPath: 'lib/decoderWorker.min.wasm',
    contentType: 'application/wasm',
    cacheControl: 'public, max-age=86400'
  },
  {
    route: '/lib/PixelifySans.ttf',
    relPath: 'lib/PixelifySans.ttf',
    contentType: 'font/ttf',
    cacheControl: 'public, max-age=86400'
  }
];

function extractRemoteIp(req: IncomingMessage, trustProxy: ProxyConfig['trustProxy']): string {
  if (trustProxy !== false) {
    const xff = req.headers['x-forwarded-for'];
    if (xff) {
      const first = (Array.isArray(xff) ? xff[0] : xff).split(',')[0]?.trim();
      if (first) return first;
    }
    const realIp = req.headers['x-real-ip'];
    if (realIp) {
      const first = (Array.isArray(realIp) ? realIp[0] : realIp).trim();
      if (first) return first;
    }
  }
  return req.socket.remoteAddress || 'unknown';
}

export function createProxyServer(config: ProxyConfig): ProxyServerInstance {
  const logger = createLogger(config.logLevel, 'voice-proxy');
  const app = express();
  const startedAt = Date.now();

  app.disable('x-powered-by');
  app.set('trust proxy', config.trustProxy);

  // Security headers (Referrer-Policy: no-referrer protects ?id=<serverId>.<sessionUuid>)
  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Frame-Options', 'SAMEORIGIN');
    res.setHeader('Permissions-Policy', 'microphone=(self)');
    next();
  });

  const webpageRoot = path.resolve(config.webpageDir);
  if (!fs.existsSync(path.join(webpageRoot, 'voicechat.html'))) {
    logger.warn(`voicechat.html not found in WEBPAGE_DIR (${webpageRoot}) — static page routes will 404`);
  }

  for (const entry of STATIC_ALLOWLIST) {
    const fullPath = path.join(webpageRoot, entry.relPath);
    app.get(entry.route, (_req: Request, res: Response) => {
      if (!fs.existsSync(fullPath)) {
        res.status(404).type('text/plain').send('Not Found');
        return;
      }
      res.setHeader('Cache-Control', entry.cacheControl);
      if (entry.contentType) {
        res.type(entry.contentType);
      }
      res.sendFile(fullPath);
    });
  }

  const tunnelManager = new TunnelManager(config, createLogger(config.logLevel, 'tunnel'));
  const clientHandler = new ClientHandler(config, tunnelManager, createLogger(config.logLevel, 'client'));

  app.get('/health', (_req: Request, res: Response) => {
    res.json({
      status: 'ok',
      servers: tunnelManager.serverCount,
      clients: tunnelManager.clientCount,
      uptimeSeconds: Math.floor((Date.now() - startedAt) / 1000)
    });
  });

  app.use((_req: Request, res: Response) => {
    res.status(404).type('text/plain').send('Not Found');
  });

  const server = http.createServer(app);

  // Separate WebSocket servers with strict per-endpoint payload caps
  const tunnelWss = new WebSocketServer({
    noServer: true,
    maxPayload: 131_072 // 128 KB (allows large player lists + MULTI_TEXT header)
  });
  const clientWss = new WebSocketServer({
    noServer: true,
    maxPayload: 2_048 // 2 KB (browser sends <= 1500B Opus frames or <= 256B JSON)
  });

  server.on('upgrade', (req, socket, head) => {
    let pathname: string;
    try {
      pathname = new URL(req.url || '/', 'http://localhost').pathname;
    } catch {
      socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
      socket.destroy();
      return;
    }

    // Disable Nagle's algorithm for low-latency 20ms voice packets
    if (typeof (socket as net.Socket).setNoDelay === 'function') {
      (socket as net.Socket).setNoDelay(true);
    }

    const remoteIp = extractRemoteIp(req, config.trustProxy);

    if (pathname === '/bridge-ws') {
      tunnelWss.handleUpgrade(req, socket, head, (ws) => {
        tunnelManager.handleTunnelConnection(ws, req, remoteIp);
      });
      return;
    }

    if (pathname === '/voice-ws') {
      clientWss.handleUpgrade(req, socket, head, (ws) => {
        clientHandler.handleClientConnection(ws, req, remoteIp);
      });
      return;
    }

    socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
    socket.destroy();
  });

  const close = async (): Promise<void> => {
    tunnelManager.shutdown();
    await new Promise<void>((resolve) => {
      tunnelWss.close(() => {
        clientWss.close(() => {
          server.close(() => resolve());
        });
      });
    });
  };

  return { app, server, tunnelManager, logger, close };
}
