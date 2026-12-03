import assert from 'node:assert/strict';
import console from 'node:console';
import { spawn } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import process from 'node:process';
import { clearTimeout, setTimeout } from 'node:timers';
import { URL, fileURLToPath } from 'node:url';
import { loadConfig } from '../apps/gateway/dist/config.js';

const { fetch, AbortSignal } = globalThis;

const root = fileURLToPath(new URL('../', import.meta.url));
const require = createRequire(
  new URL('../apps/gateway/package.json', import.meta.url),
);
const OpenAI = require('openai').default;
const temporary = await mkdtemp(join(tmpdir(), 'vane-smoke-'));
const children = [];

async function freePort() {
  const server = createServer();
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const port = server.address().port;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

function start(file, env) {
  const child = spawn(process.execPath, [file], {
    cwd: root,
    env: { ...process.env, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  children.push(child);
  let output = '';
  child.stdout.on('data', (data) => {
    output += data;
  });
  child.stderr.on('data', (data) => {
    output += data;
  });
  return {
    child,
    check() {
      if (child.exitCode !== null || child.signalCode !== null)
        throw new Error(`Service exited during startup: ${output}`);
    },
  };
}

async function ready(url, process) {
  for (let attempt = 0; attempt < 100; attempt++) {
    process.check();
    try {
      if ((await fetch(url, { signal: AbortSignal.timeout(1000) })).ok) return;
    } catch {
      // The listener may still be starting.
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`Startup timed out: ${url}`);
}

async function stop(child) {
  if (child.exitCode !== null || child.signalCode !== null)
    return { code: child.exitCode, signal: child.signalCode };
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error('Service did not stop after SIGTERM'));
    }, 5000);
    child.once('exit', (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal });
    });
    child.kill('SIGTERM');
  });
}

try {
  const workerPort = await freePort();
  const worker = start('apps/mock-worker/dist/server.js', {
    PORT: String(workerPort),
  });
  await ready(`http://127.0.0.1:${workerPort}/health`, worker);
  const gatewayPort = await freePort();
  const adminPort = await freePort();
  const config = await loadConfig(join(root, 'config/gateway.yaml'), {});
  config.server.port = gatewayPort;
  config.server.adminPort = adminPort;
  config.logging.level = 'silent';
  config.workers[0].baseUrl = `http://127.0.0.1:${workerPort}`;
  const apiKey = 'local-smoke-only';
  config.auth.keys = [
    {
      id: 'smoke',
      name: 'Smoke test',
      hashEnv: 'SMOKE_KEY_SHA256',
      roles: ['client'],
      allowedModels: ['*'],
      limits: { rpm: 100, tpm: 100000, maxConcurrent: 4 },
    },
    {
      id: 'ops',
      name: 'Smoke admin',
      hashEnv: 'SMOKE_ADMIN_SHA256',
      roles: ['admin'],
      allowedModels: ['*'],
      limits: { rpm: 100, tpm: 100000, maxConcurrent: 4 },
    },
  ];
  const adminKey = 'local-smoke-admin-only';
  const configPath = join(temporary, 'gateway.json');
  await writeFile(configPath, JSON.stringify(config));
  const gateway = start('apps/gateway/dist/server.js', {
    GATEWAY_CONFIG: configPath,
    SMOKE_KEY_SHA256: createHash('sha256').update(apiKey).digest('hex'),
    SMOKE_ADMIN_SHA256: createHash('sha256').update(adminKey).digest('hex'),
  });
  await ready(`http://127.0.0.1:${gatewayPort}/healthz`, gateway);
  const unauthorized = new OpenAI({
    apiKey: 'wrong-key',
    baseURL: `http://127.0.0.1:${gatewayPort}/v1`,
    maxRetries: 0,
  });
  await assert.rejects(unauthorized.models.list(), {
    status: 401,
    code: 'invalid_api_key',
  });
  const client = new OpenAI({
    apiKey,
    baseURL: `http://127.0.0.1:${gatewayPort}/v1`,
    maxRetries: 0,
  });
  const { data, response } = await client.chat.completions
    .create(
      {
        model: 'mock-model',
        messages: [{ role: 'user', content: 'Compiled SDK smoke' }],
      },
      { headers: { 'x-request-id': 'compiled-sdk-smoke' } },
    )
    .withResponse();
  assert.equal(data.choices[0].message.content, 'Compiled SDK smoke');
  assert.equal(data.model, 'mock-model');
  assert.equal(response.headers.get('x-request-id'), 'compiled-sdk-smoke');
  assert.equal(response.headers.get('x-gateway-worker'), 'mock-1');
  assert.equal(response.headers.get('x-gateway-routing'), 'least_in_flight');
  assert.equal(response.headers.get('x-ratelimit-remaining-requests'), '99');
  let streamed = '';
  let usage;
  const { data: stream, response: streamResponse } =
    await client.chat.completions
      .create({
        model: 'mock-model',
        messages: [{ role: 'user', content: 'Streaming 😀 smoke' }],
        stream: true,
        stream_options: { include_usage: true },
      })
      .withResponse();
  assert.equal(
    streamResponse.headers.get('x-ratelimit-remaining-requests'),
    '98',
  );
  for await (const chunk of stream) {
    streamed += chunk.choices[0]?.delta.content ?? '';
    if (chunk.usage) usage = chunk.usage;
  }
  assert.equal(streamed, 'Streaming 😀 smoke');
  assert.equal(usage.completion_tokens, 1);
  assert.equal(usage.total_tokens, usage.prompt_tokens + 1);
  assert.deepEqual(
    (await client.models.list()).data.map((model) => model.id),
    ['mock-model', 'auto'],
  );
  const auto = await client.chat.completions.create({
    model: 'auto',
    max_tokens: 1,
    messages: [{ role: 'user', content: 'Hello' }],
  });
  assert.equal(auto.model, 'mock-model');
  await assert.rejects(
    client.chat.completions.create({
      model: 'missing',
      messages: [{ role: 'user', content: 'Hello' }],
    }),
    { status: 404, code: 'model_not_found' },
  );
  const admin = (path, key = adminKey) =>
    fetch(`http://127.0.0.1:${adminPort}${path}`, {
      headers: { authorization: `Bearer ${key}` },
      signal: AbortSignal.timeout(2000),
    });
  assert.equal((await admin('/admin/stats', apiKey)).status, 403);
  const stats = await (await admin('/admin/stats')).json();
  assert.equal(stats.configVersion, 1);
  assert.ok(stats.totals.requests >= 4);
  assert.equal((await admin('/metrics', apiKey)).status, 403);
  const metrics = await (await admin('/metrics')).text();
  assert.match(
    metrics,
    /gateway_requests_total\{route="\/v1\/chat\/completions"/,
  );
  assert.match(metrics, /nodejs_eventloop_lag_seconds/);
  const effective = await (await admin('/admin/config')).text();
  assert.ok(
    !effective.includes(createHash('sha256').update(apiKey).digest('hex')),
  );
  // SIGHUP re-reads the file; an invalid file is rejected and the old config stays.
  await writeFile(configPath, '{not valid');
  gateway.child.kill('SIGHUP');
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal((await (await admin('/admin/config')).json()).version, 1);
  config.limits.maxGlobalInFlight = 321;
  await writeFile(configPath, JSON.stringify(config));
  gateway.child.kill('SIGHUP');
  let reloaded;
  for (let attempt = 0; attempt < 50 && !reloaded; attempt++) {
    const body = await (await admin('/admin/config')).json();
    if (body.version === 2) reloaded = body;
    else await new Promise((resolve) => setTimeout(resolve, 50));
  }
  assert.equal(reloaded?.config.limits.maxGlobalInFlight, 321);
  assert.equal((await client.models.list()).data[0].id, 'mock-model');
  assert.deepEqual(await stop(gateway.child), { code: 0, signal: null });
  console.log(
    JSON.stringify({
      node: process.version,
      authentication: 'passed',
      compiledChat: 'passed',
      compiledAuto: 'passed',
      compiledStreaming: 'passed',
      compiledModels: 'passed',
      unknownModel: 'passed',
      adminPlane: 'passed',
      metrics: 'passed',
      sighupReload: 'passed',
      gracefulShutdown: 'passed',
    }),
  );
} finally {
  await Promise.all(children.map(stop));
  await rm(temporary, { recursive: true, force: true });
}
