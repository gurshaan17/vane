import { afterEach, describe, expect, it } from 'vitest';
import { fileURLToPath } from 'node:url';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { validateConfig, requestExtensionsSchema } from '@gateway/shared';
import {
  loadConfig,
  readConfigFile,
  redactConfig,
  resolveSecrets,
} from './config.js';
import { ModelRegistry } from './models.js';
import { ModelSelector } from './selector.js';
import { analyzeRequest } from './analyzer.js';

const localPath = fileURLToPath(
  new URL('../../../config/gateway.yaml', import.meta.url),
);
const deploymentPath = fileURLToPath(
  new URL('../../../config/deployment.example.yaml', import.meta.url),
);
const local = () => readConfigFile(localPath).then(validateConfig);

describe('configuration', () => {
  it('loads the local example without secrets and applies defaults', async () => {
    const config = await loadConfig(localPath, {});
    expect(config.workers[0].models).toEqual({ 'mock-model': 'mock-model' });
    expect(config.server.defaultTimeoutMs).toBe(120000);
    expect(config.selector.weights.balanced.quality).toBe(0.4);
  });
  it('loads the Docker Compose configuration', async () => {
    const config = await loadConfig(
      fileURLToPath(
        new URL('../../../config/gateway.compose.yaml', import.meta.url),
      ),
      {},
    );
    expect(config.workers.map((worker) => worker.baseUrl)).toEqual([
      'http://mock-fast:8081',
      'http://mock-slow:8081',
      'http://mock-flaky:8081',
    ]);
    expect(config.server.adminHost).toBe('0.0.0.0');
    expect(config.observability.otlpEndpoint).toBe('http://jaeger:4318');
  });
  it('loads the hosted configuration with the Gemini, DeepSeek and OpenAI catalogs', async () => {
    const path = fileURLToPath(
      new URL('../../../config/gateway.gemini.yaml', import.meta.url),
    );
    const secrets = {
      GEMINI_API_KEY: 'test-key',
      DEEPSEEK_API_KEY: 'deepseek-key',
      OPENAI_API_KEY: 'openai-key',
      MONGODB_URI: 'mongodb://localhost',
      KEY_ADMIN_SHA256: 'a'.repeat(64),
    };
    const config = await loadConfig(path, secrets);
    expect(config.accounts).toBeDefined();
    expect(config.database?.name).toBe('vane');
    expect(config.billing.markup).toBe(0.1);
    // Accounts can use only priced models; at least some are priced.
    expect(config.models.some((model) => model.pricing)).toBe(true);
    expect(config.workers.map((worker) => worker.backend)).toEqual([
      'gemini',
      'deepseek',
      'openai',
    ]);
    const [gemini, deepseek, openai] = config.workers;
    expect(gemini.apiKey).toBe('test-key');
    expect(deepseek.apiKey).toBe('deepseek-key');
    expect(openai.apiKey).toBe('openai-key');
    expect(config.models.length).toBeGreaterThan(2);
    for (const model of config.models) {
      expect(model.id).toMatch(
        /^(gemini\/(gemini|gemma)-|deepseek\/deepseek-|openai\/(gpt-|o\d))/,
      );
      // Previews only by name, through gemini.overrides.yaml include.
      if (model.id !== 'gemini/gemini-3.1-pro-preview')
        expect(model.id).not.toMatch(/preview|experimental|latest/);
      expect(model.id).not.toMatch(/^openai\/.*-pro$/);
      const [provider, name] = model.id.split('/');
      const worker = { gemini, deepseek, openai }[provider]!;
      expect(worker.models[model.id]).toBe(name);
    }
    // Both DeepSeek models are offered to accounts at their peak price.
    expect(
      config.models
        .filter((model) => model.id.startsWith('deepseek/'))
        .map((model) => [model.id, model.pricing]),
    ).toEqual([
      ['deepseek/deepseek-flash', { inputPer1M: 0.3, outputPer1M: 1.2 }],
      ['deepseek/deepseek-v4-pro', { inputPer1M: 1.32, outputPer1M: 3.96 }],
    ]);
    // Every OpenAI model is priced; models with a long-context surcharge
    // stop at 272K so the flat price is never undercharged.
    const openaiModels = config.models.filter((model) =>
      model.id.startsWith('openai/'),
    );
    expect(openaiModels.length).toBeGreaterThan(0);
    for (const model of openaiModels) {
      expect(model.pricing).toBeDefined();
      if (/^openai\/gpt-(6|5)/.test(model.id))
        expect(model.contextWindow).toBeLessThanOrEqual(272000);
    }
    for (const name of Object.keys(secrets))
      await expect(
        loadConfig(path, { ...secrets, [name]: undefined }),
      ).rejects.toThrow(`environment variable ${name}`);
  });
  it('loads deployment with environment secrets and redacts all resolved values', async () => {
    const env = {
      KEY_TEAM_A_SHA256: 'a'.repeat(64),
      KEY_BENCH_SHA256: 'b'.repeat(64),
      VLLM_API_KEY: 'private-worker-key',
    };
    const config = await loadConfig(deploymentPath, env);
    expect(config.workers[0].apiKey).toBe(env.VLLM_API_KEY);
    const serialized = JSON.stringify(redactConfig(config));
    Object.values(env).forEach((value) =>
      expect(serialized).not.toContain(value),
    );
    expect(serialized).toContain('[REDACTED]');
    expect(config.auth.keys[0].hash).toBe(env.KEY_TEAM_A_SHA256);
  });
  it('fails on missing or malformed secrets without including secret values', async () => {
    await expect(loadConfig(deploymentPath, {})).rejects.toThrow(
      'auth.keys.0.hashEnv',
    );
    await expect(
      loadConfig(deploymentPath, { KEY_TEAM_A_SHA256: 'secret-value' }),
    ).rejects.toThrow('Invalid SHA-256 secret');
    const config = await local();
    config.workers[0].apiKeyEnv = 'WORKER_TOKEN';
    expect(() => resolveSecrets(config, {})).toThrow('workers.0.apiKeyEnv');
  });
  it('rejects two keys with the same hash, ignoring case', async () => {
    const hash = 'ab'.repeat(32);
    await expect(
      loadConfig(deploymentPath, {
        KEY_TEAM_A_SHA256: hash,
        KEY_BENCH_SHA256: hash.toUpperCase(),
        VLLM_API_KEY: 'x',
      }),
    ).rejects.toThrow('Duplicate API key hash at auth.keys.1.hashEnv');
  });
  it.each([
    [
      'models.1.id',
      (c: Awaited<ReturnType<typeof local>>) => {
        c.models.push(structuredClone(c.models[0]));
      },
    ],
    [
      'models.0.aliases.0',
      (c: Awaited<ReturnType<typeof local>>) => {
        c.models[0].aliases = ['mock-model'];
      },
    ],
    [
      'workers.1.id',
      (c: Awaited<ReturnType<typeof local>>) => {
        c.workers.push(structuredClone(c.workers[0]));
      },
    ],
    [
      'workers.0.models.missing',
      (c: Awaited<ReturnType<typeof local>>) => {
        c.workers[0].models = { missing: 'upstream' };
      },
    ],
    [
      'workers.0.maxConcurrency',
      (c: Awaited<ReturnType<typeof local>>) => {
        c.workers[0].maxConcurrency = 0;
      },
    ],
    [
      'workers.0.weight',
      (c: Awaited<ReturnType<typeof local>>) => {
        c.workers[0].weight = -1;
      },
    ],
    [
      'server.defaultTimeoutMs',
      (c: Awaited<ReturnType<typeof local>>) => {
        c.server.defaultTimeoutMs = 0;
      },
    ],
    [
      'selector.weights.balanced',
      (c: Awaited<ReturnType<typeof local>>) => {
        c.selector.weights.balanced.cost = 0.9;
      },
    ],
    [
      'workers.0.baseUrl',
      (c: Awaited<ReturnType<typeof local>>) => {
        c.workers[0].baseUrl = 'https://user:password@worker.test';
      },
    ],
  ])('rejects invalid field at %s', async (path, mutate) => {
    const config = await local();
    mutate(config);
    expect(() => validateConfig(config)).toThrow(path);
  });
  it('rejects alias collisions with subsequent canonical IDs', async () => {
    const config = await local();
    config.models[0].aliases = ['second'];
    config.models.push({ ...config.models[0], id: 'second', aliases: [] });
    expect(() => validateConfig(config)).toThrow('models.1.id');
  });
  it('rejects literal secrets, unknown fields and invalid auth references', async () => {
    const config = await local();
    expect(() => validateConfig({ ...config, secret: 'hidden-value' })).toThrow(
      'Unrecognized key',
    );
    const deployment = validateConfig(await readConfigFile(deploymentPath));
    deployment.auth.keys[1].id = deployment.auth.keys[0].id;
    expect(() => validateConfig(deployment)).toThrow('auth.keys.1.id');
    deployment.auth.keys[1].id = 'bench';
    deployment.auth.keys[0].allowedModels = ['missing'];
    expect(() => validateConfig(deployment)).toThrow(
      'auth.keys.0.allowedModels.0',
    );
  });
  it('does not leak invalid YAML content in errors', async () => {
    await expect(readConfigFile('/missing/config.yaml')).rejects.toThrow(
      'Cannot read gateway configuration',
    );
  });
});

describe('database configuration', () => {
  const withDatabase = async (database: Record<string, unknown>) => ({
    ...(await local()),
    database: validateConfig({
      ...((await readConfigFile(localPath)) as Record<string, unknown>),
      database,
    }).database,
  });
  it('resolves the connection string from the environment and redacts it', async () => {
    const config = resolveSecrets(await withDatabase({}), {
      MONGODB_URI: 'mongodb+srv://user:secret@example.net',
    });
    expect(config.database).toMatchObject({
      uri: 'mongodb+srv://user:secret@example.net',
      name: 'vane',
      connectTimeoutMs: 10000,
    });
    const redacted = JSON.stringify(redactConfig(config));
    expect(redacted).not.toContain('secret');
    expect(redacted).toContain('[REDACTED]');
  });
  it('lets nameEnv override the database name when it is set', async () => {
    const base = await withDatabase({ name: 'fallback', nameEnv: 'DB_NAME' });
    const env = { MONGODB_URI: 'mongodb://localhost' };
    expect(resolveSecrets(base, env).database?.name).toBe('fallback');
    expect(
      resolveSecrets(base, { ...env, DB_NAME: ' other ' }).database?.name,
    ).toBe('other');
    expect(() => resolveSecrets(base, { ...env, DB_NAME: 'bad name' })).toThrow(
      /environment variable DB_NAME/,
    );
  });
  it('requires the connection string variable without echoing values', async () => {
    const config = await withDatabase({ uriEnv: 'MY_MONGO' });
    expect(() => resolveSecrets(config, {})).toThrow(
      /database\.uriEnv \(environment variable MY_MONGO\)/,
    );
  });
  it('rejects an invalid database name', async () => {
    await expect(withDatabase({ name: 'a/b' })).rejects.toThrow(
      /database\.name: Expected a MongoDB database name/,
    );
  });
  it('leaves the database out when the section is absent', async () => {
    expect(resolveSecrets(await local(), {}).database).toBeUndefined();
  });
});

describe('included configuration files', () => {
  const directories: string[] = [];
  afterEach(async () => {
    for (const directory of directories.splice(0))
      await rm(directory, { recursive: true, force: true });
  });
  const spec = (id: string) => ({
    id,
    capabilities: ['chat'],
    contextWindow: 8192,
    qualitySource: 'placeholder',
    quality: {},
    baseline: { ttftMs: 0, tokensPerSec: 100 },
  });
  const worker = (id: string, model: string) => ({
    id,
    backend: 'mock',
    baseUrl: 'http://127.0.0.1:8081',
    models: { [model]: model },
    maxConcurrency: 1,
  });
  /** Writes JSON (valid YAML) files into a fresh directory; returns the root path. */
  async function files(entries: Record<string, unknown>) {
    const directory = await mkdtemp(join(tmpdir(), 'vane-include-'));
    directories.push(directory);
    for (const [name, value] of Object.entries(entries)) {
      const file = join(directory, name);
      await mkdir(dirname(file), { recursive: true });
      await writeFile(
        file,
        typeof value === 'string' ? value : JSON.stringify(value),
      );
    }
    return join(directory, 'gateway.yaml');
  }

  it('appends included models and workers after the base lists', async () => {
    const path = await files({
      'gateway.yaml': {
        include: ['catalog/a.yaml'],
        models: [spec('base')],
        workers: [worker('w-base', 'base')],
      },
      'catalog/a.yaml': {
        models: [spec('extra')],
        workers: [worker('w-extra', 'extra')],
      },
    });
    const config = await loadConfig(path, {});
    expect(config.models.map((model) => model.id)).toEqual(['base', 'extra']);
    expect(config.workers.map((entry) => entry.id)).toEqual([
      'w-base',
      'w-extra',
    ]);
    expect(config).not.toHaveProperty('include');
  });

  it('builds the whole model list from includes and skips empty files', async () => {
    const path = await files({
      'gateway.yaml': { include: ['models.yaml', 'empty.yaml'] },
      'models.yaml': { models: [spec('only')], workers: [worker('w', 'only')] },
      'empty.yaml': '',
    });
    const config = await loadConfig(path, {});
    expect(config.models.map((model) => model.id)).toEqual(['only']);
  });

  it('validates the merged result, so cross-file duplicates fail', async () => {
    const path = await files({
      'gateway.yaml': {
        include: ['dup.yaml'],
        models: [spec('same')],
        workers: [worker('w', 'same')],
      },
      'dup.yaml': { models: [spec('same')] },
    });
    await expect(loadConfig(path, {})).rejects.toThrow(
      /models\.1\.id: Duplicate model ID or alias/,
    );
  });

  it.each([
    [{ include: 'one.yaml' }, /include: Expected a list of file paths/],
    [{ include: [''] }, /include: Expected a list of file paths/],
    [{ include: ['missing.yaml'] }, /Cannot read included configuration/],
    [{ include: ['server.yaml'] }, /server: Only models and workers/],
    [{ include: ['list.yaml'] }, /list\.yaml: Expected a mapping/],
    [{ include: ['scalar.yaml'] }, /models: Expected a list/],
  ])('rejects bad includes: %j', async (root, message) => {
    const path = await files({
      'gateway.yaml': {
        ...root,
        models: [spec('m')],
        workers: [worker('w', 'm')],
      },
      'server.yaml': { server: { port: 1 } },
      'list.yaml': [1, 2],
      'scalar.yaml': { models: 'nope' },
    });
    await expect(readConfigFile(path)).rejects.toThrow(message);
  });
});

describe('request extensions', () => {
  it('accepts optional extensions and all supported routing choices', () => {
    expect(requestExtensionsSchema.parse({})).toEqual({});
    expect(
      requestExtensionsSchema.parse({
        priority: 'high_quality',
        task: 'code',
        cache: 'bypass',
        timeoutMs: 100,
        routing: 'power_of_two',
      }).task,
    ).toBe('code');
  });
  it.each([
    { priority: 'fast' },
    { task: 'unknown' },
    { cache: 'hit' },
    { timeoutMs: 0 },
    { timeoutMs: '100' },
    { routing: 'random' },
    { extra: true },
  ])('rejects invalid extension %j', (value) => {
    expect(requestExtensionsSchema.safeParse(value).success).toBe(false);
  });
});

describe('hosted auto routing', () => {
  it('ranks by score with no operator default for every priority and task', async () => {
    const config = await loadConfig(
      fileURLToPath(
        new URL('../../../config/gateway.gemini.yaml', import.meta.url),
      ),
      {
        GEMINI_API_KEY: 'test-key',
        DEEPSEEK_API_KEY: 'deepseek-key',
        OPENAI_API_KEY: 'openai-key',
        MONGODB_URI: 'mongodb://localhost',
        KEY_ADMIN_SHA256: 'a'.repeat(64),
      },
    );
    expect(config.selector.preferredModel).toBeUndefined();
    const selector = new ModelSelector(
      new ModelRegistry(config.models, config.auth.keys),
      config.selector,
    );
    for (const priority of ['low_latency', 'balanced', 'high_quality'] as const)
      for (const task of ['chat', 'code', 'reasoning'] as const) {
        const { modelRanking } = selector.rank(
          'admin',
          priority,
          {
            task,
            requiredCapabilities: ['chat'],
            estimatedPromptTokens: 10,
            source: 'hint',
            confidence: 1,
          },
          100,
          () => ({}),
        );
        // The highest score leads; everything else stays behind it as a fallback.
        expect(modelRanking[0].score).toBe(
          Math.max(...modelRanking.map(({ score }) => score)),
        );
        expect(modelRanking.length).toBeGreaterThan(1);
      }
  });

  it('sends code, reasoning and chat prompts to different models', async () => {
    const config = await loadConfig(
      fileURLToPath(
        new URL('../../../config/gateway.production.yaml', import.meta.url),
      ),
      {
        GEMINI_API_KEY: 'test-key',
        DEEPSEEK_API_KEY: 'deepseek-key',
        OPENAI_API_KEY: 'openai-key',
        MONGODB_URI: 'mongodb://localhost',
        KEY_ADMIN_SHA256: 'a'.repeat(64),
      },
    );
    const selector = new ModelSelector(
      new ModelRegistry(config.models, config.auth.keys),
      config.selector,
    );
    const cases = [
      [
        'Write a Python function that checks whether a string is a palindrome, with two unit tests.',
        'code',
        'openai/gpt-6.1-terra',
      ],
      [
        'Prove step by step that the sum of the first n odd numbers equals n².',
        'reasoning',
        'deepseek/deepseek-v4-pro',
      ],
      [
        'Explain in three short sentences why the sky looks blue.',
        'chat',
        'gemini/gemini-3.1-flash-lite',
      ],
    ] as const;
    for (const priority of ['balanced', 'high_quality'] as const)
      for (const [prompt, task, model] of cases) {
        const analysis = analyzeRequest({
          body: { messages: [{ role: 'user', content: prompt }] },
          endpoint: 'chat',
          stream: true,
        });
        expect(analysis.task).toBe(task);
        const { modelRanking } = selector.rank(
          'admin',
          priority,
          analysis,
          0,
          () => ({}),
        );
        expect(modelRanking[0].model).toBe(model);
      }
  });
});
