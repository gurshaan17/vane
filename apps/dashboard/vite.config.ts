import { defineConfig, type ProxyOptions } from 'vite';
import react from '@vitejs/plugin-react';

/**
 * The browser only ever calls same-origin /admin/* and /metrics. This proxy runs
 * in the Vite server (Node), forwards to the gateway's admin listener and, when
 * GATEWAY_ADMIN_KEY is set, adds the bearer token there. The key is read from
 * the server's environment, never from a VITE_-prefixed variable, so it cannot
 * be inlined into the client bundle.
 */
const target = process.env.GATEWAY_ADMIN_URL ?? 'http://127.0.0.1:8082';
const adminKey = process.env.GATEWAY_ADMIN_KEY;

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
      // Registered before Vite's own handler, which skips sent responses.
      server.on('error', (error, _request, response) => {
        if (!('writeHead' in response) || response.headersSent) return;
        response.writeHead(502, { 'content-type': 'application/json' }).end(
          JSON.stringify({
            error: {
              message: `Gateway admin listener unreachable at ${target}: ${error.message}`,
              type: 'bad_gateway',
            },
          }),
        );
      });
    },
  },
};

export default defineConfig({
  plugins: [react()],
  server: { port: 5173, host: '127.0.0.1', proxy },
  preview: { port: 4173, host: '127.0.0.1', proxy },
  build: { sourcemap: true },
});
