import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { loadConfig } from './config.js';
import { createApp } from './app.js';
import { createAdminApp } from './admin.js';

const configPath = process.env.GATEWAY_CONFIG
  ? resolve(process.env.GATEWAY_CONFIG)
  : fileURLToPath(new URL('../../../config/gateway.yaml', import.meta.url));
const config = await loadConfig(configPath);
const app = createApp(config, { loadConfig: () => loadConfig(configPath) });
const admin = createAdminApp(app.runtime);

// Crash policy: log and exit; the container restart policy brings the process back.
for (const event of ['uncaughtException', 'unhandledRejection'] as const)
  process.on(event, (error: unknown) => {
    app.log.fatal({ err: error }, `${event}: exiting`);
    process.exit(1);
  });

let closing = false;
const shutdown = (signal: NodeJS.Signals) => {
  if (closing) return;
  closing = true;
  process.off('SIGHUP', reload);
  app.log.info({ signal }, 'shutdown requested');
  void (async () => {
    // Drain the public listener first; the admin plane stays up for scraping until then.
    await app.shutdown();
    await admin.close();
  })().catch((error: unknown) => {
    app.log.error({ err: error }, 'Gateway shutdown failed');
    process.exitCode = 1;
  });
};
// SIGHUP re-reads the configuration file, exactly like POST /admin/config/reload.
const reload = () => {
  app.runtime.reload().catch(() => {
    // Rejections are logged by the runtime; the active configuration stays.
  });
};
process.once('SIGTERM', shutdown);
process.once('SIGINT', shutdown);
process.on('SIGHUP', reload);
try {
  // Startup order: admin listener, first probe round, then the public listener.
  await admin.listen({
    port: config.server.adminPort,
    host: config.server.adminHost,
  });
  await app.listen({ port: config.server.port, host: '0.0.0.0' });
} catch (error) {
  await admin.close();
  await app.close();
  throw error;
}
