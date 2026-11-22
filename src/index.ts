import 'dotenv/config';
import { createProxyServer } from './app';
import { loadConfig } from './config';

const config = loadConfig();
const instance = createProxyServer(config);

instance.server.listen(config.port, config.host, () => {
  instance.logger.info(`Voice Web Bridge proxy listening on http://${config.host}:${config.port}`);
  instance.logger.info(`Serving voice webpage from ${config.webpageDir}`);
  if (config.publicUrl) {
    instance.logger.info(`Public player URL origin: ${config.publicUrl}`);
  } else {
    instance.logger.info('PUBLIC_URL not set — deriving player link origin from incoming request headers');
  }
});

let shuttingDown = false;
async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  instance.logger.info(`Received ${signal} — shutting down gracefully...`);
  try {
    await instance.close();
  } finally {
    process.exit(0);
  }
}

process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));
