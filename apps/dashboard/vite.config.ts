import { defineConfig, type ProxyOptions } from 'vite';
import react from '@vitejs/plugin-react';

/**
 * The browser only calls its own origin. This proxy runs in the Vite server
 * (Node):
 * - /account and /v1 go to the gateway's public listener (GATEWAY_URL). The
 *   session cookie passes through untouched, so it stays first-party.
 * - /admin goes to the admin listener (GATEWAY_ADMIN_URL) for the operations
 *   page and, when GATEWAY_ADMIN_KEY is set, gets the bearer token here. The
 *   key is read from the server's environment, never from a VITE_-prefixed
 *   variable, so it cannot be inlined into the client bundle.
 * In production a reverse proxy must route the same paths.
 */
const target = process.env.GATEWAY_ADMIN_URL ?? 'http://127.0.0.1:8082';
const publicTarget = process.env.GATEWAY_URL ?? 'http://127.0.0.1:8080';
const adminKey = process.env.GATEWAY_ADMIN_KEY;

/** Answer an unreachable gateway with a JSON 502 the UI can explain. */
function unreachable(
  server: Parameters<NonNullable<ProxyOptions['configure']>>[0],
  where: string,
) {
  // Registered before Vite's own handler, which skips sent responses.
  server.on('error', (error, _request, response) => {
    if (!('writeHead' in response) || response.headersSent) return;
    response.writeHead(502, { 'content-type': 'application/json' }).end(
      JSON.stringify({
        error: {
          message: `Gateway unreachable at ${where}: ${error.message}`,
          type: 'bad_gateway',
          code: 'gateway_unreachable',
        },
      }),
    );
  });
}

const publicRoute: ProxyOptions = {
  target: publicTarget,
  configure: (server) => unreachable(server, publicTarget),
};

const proxy: Record<string, ProxyOptions> = {
  '/admin': {
    target,
    changeOrigin: true,
    configure(server) {
      server.on('proxyReq', (request) => {
        // A server-side key wins over anything the browser sent.
        if (adminKey) request.setHeader('authorization', `Bearer ${adminKey}`);
      });
      // Answer an unreachable gateway with 502 (Vite's default is an empty 500),
      // so the dashboard can say the gateway is down rather than erroring.
      unreachable(server, target);
    },
  },
  '/account': publicRoute,
  '/v1': publicRoute,
};

export default defineConfig({
  plugins: [react()],
  server: { port: 5173, host: '127.0.0.1', proxy },
  preview: { port: 4173, host: '127.0.0.1', proxy },
  build: { sourcemap: true },
});
