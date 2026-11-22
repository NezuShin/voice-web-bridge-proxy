import path from 'path';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error' | 'silent';

export interface ProxyConfig {
  host: string;
  port: number;
  publicUrl: string | null;
  trustProxy: boolean | number | string;
  webpageDir: string;
  maxServers: number;
  maxClientsPerServer: number;
  maxClientsTotal: number;
  maxTunnelsPerIp: number;
  maxClientsPerIp: number;
  gracePeriodMs: number;
  heartbeatIntervalMs: number;
  handshakeTimeoutMs: number;
  clientMaxBufferedBytes: number;
  tunnelMaxBufferedBytes: number;
  logLevel: LogLevel;
}

const LOG_PRIORITY: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
  silent: 100
};

export interface Logger {
  debug(msg: string): void;
  info(msg: string): void;
  warn(msg: string): void;
  error(msg: string): void;
}

export function createLogger(level: LogLevel, scope = 'proxy'): Logger {
  const threshold = LOG_PRIORITY[level] ?? LOG_PRIORITY.info;
  const emit = (lvl: Exclude<LogLevel, 'silent'>, msg: string): void => {
    if (LOG_PRIORITY[lvl] < threshold) return;
    const line = `[${new Date().toISOString()}] [${lvl.toUpperCase()}] [${scope}] ${msg}`;
    if (lvl === 'error') {
      console.error(line);
    } else if (lvl === 'warn') {
      console.warn(line);
    } else {
      console.log(line);
    }
  };
  return {
    debug: (m) => emit('debug', m),
    info: (m) => emit('info', m),
    warn: (m) => emit('warn', m),
    error: (m) => emit('error', m)
  };
}

function parseIntEnv(raw: string | undefined, fallback: number, min = 0): number {
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || parsed < min) return fallback;
  return parsed;
}

function parseTrustProxy(raw: string | undefined): boolean | number | string {
  if (!raw) return true;
  const trimmed = raw.trim().toLowerCase();
  if (trimmed === 'true') return true;
  if (trimmed === 'false') return false;
  const asNum = Number.parseInt(trimmed, 10);
  if (Number.isFinite(asNum) && String(asNum) === trimmed) return asNum;
  return raw.trim();
}

function parseLogLevel(raw: string | undefined): LogLevel {
  const v = (raw || 'info').trim().toLowerCase();
  if (v === 'debug' || v === 'info' || v === 'warn' || v === 'error' || v === 'silent') {
    return v;
  }
  return 'info';
}

function normalizePublicUrl(raw: string | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim().replace(/\/+$/, '');
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return parsed.origin + parsed.pathname.replace(/\/+$/, '');
  } catch {
    return null;
  }
}

export function loadConfig(overrides: Partial<ProxyConfig> = {}): ProxyConfig {
  const defaultWebpageDir = path.resolve(__dirname, '../../webpage');
  const envWebpageDir = process.env.WEBPAGE_DIR?.trim();

  const base: ProxyConfig = {
    host: process.env.HOST?.trim() || '127.0.0.1',
    port: parseIntEnv(process.env.PORT, 3000, 0),
    publicUrl: normalizePublicUrl(process.env.PUBLIC_URL),
    trustProxy: parseTrustProxy(process.env.TRUST_PROXY),
    webpageDir: envWebpageDir ? path.resolve(envWebpageDir) : defaultWebpageDir,
    maxServers: parseIntEnv(process.env.MAX_SERVERS, 100, 1),
    maxClientsPerServer: parseIntEnv(process.env.MAX_CLIENTS_PER_SERVER, 100, 1),
    maxClientsTotal: parseIntEnv(process.env.MAX_CLIENTS_TOTAL, 1000, 1),
    maxTunnelsPerIp: parseIntEnv(process.env.MAX_TUNNELS_PER_IP, 5, 1),
    maxClientsPerIp: parseIntEnv(process.env.MAX_CLIENTS_PER_IP, 15, 1),
    gracePeriodMs: parseIntEnv(process.env.GRACE_PERIOD_MS, 300_000, 0),
    heartbeatIntervalMs: parseIntEnv(process.env.HEARTBEAT_INTERVAL_MS, 20_000, 1000),
    handshakeTimeoutMs: parseIntEnv(process.env.HANDSHAKE_TIMEOUT_MS, 5_000, 500),
    clientMaxBufferedBytes: parseIntEnv(process.env.CLIENT_MAX_BUFFERED_BYTES, 32_768, 1024),
    tunnelMaxBufferedBytes: parseIntEnv(process.env.TUNNEL_MAX_BUFFERED_BYTES, 262_144, 4096),
    logLevel: parseLogLevel(process.env.LOG_LEVEL)
  };

  return { ...base, ...overrides };
}
