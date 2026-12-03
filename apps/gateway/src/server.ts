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
let closing = false;
const shutdown = () => {
  if (closing) return;
  closing = true;
  process.off('SIGHUP', reload);
  void (async () => {
    await admin.close();
    await app.close();
  })().catch((error: unknown) => {
    app.log.error(error, 'Gateway shutdown failed');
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
