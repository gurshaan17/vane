import { readFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { parse } from 'yaml';
import { validateConfig, type GatewayConfig } from '@gateway/shared';

async function readYaml(path: string, what: string): Promise<unknown> {
  let source: string;
  try {
    source = await readFile(path, 'utf8');
  } catch {
    throw new Error(`Cannot read ${what}: ${path}`);
  }
  try {
    return parse(source);
  } catch {
    throw new Error(`Invalid YAML in ${what}: ${path}`);
  }
}

const isMapping = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** Sections a file listed under `include` may contribute; they append in order. */
const INCLUDABLE = new Set(['models', 'workers']);

/**
 * Reads the gateway YAML and appends the `models` and `workers` lists of every
 * file named under `include` (paths relative to the including file), so a
 * generated provider catalog can live beside a hand-written config. Includes
 * do not nest. Validation runs afterwards on the merged result.
 */
export async function readConfigFile(path: string): Promise<unknown> {
  const root = await readYaml(path, 'gateway configuration');
  if (!isMapping(root) || root.include === undefined) return root;
  const { include, ...merged } = root;
  if (
    !Array.isArray(include) ||
    !include.every((entry) => typeof entry === 'string' && entry.trim())
  )
    throw new Error(
      'Invalid gateway configuration: include: Expected a list of file paths',
    );
  for (const entry of include as string[]) {
    const part = await readYaml(
      resolve(dirname(path), entry),
      'included configuration',
    );
    // An empty file contributes nothing.
    if (part === null || part === undefined) continue;
    if (!isMapping(part))
      throw new Error(
        `Invalid included configuration ${entry}: Expected a mapping`,
      );
    for (const [key, value] of Object.entries(part)) {
      if (!INCLUDABLE.has(key))
        throw new Error(
          `Invalid included configuration ${entry}: ${key}: Only models and workers can be included`,
        );
      if (!Array.isArray(value))
        throw new Error(
          `Invalid included configuration ${entry}: ${key}: Expected a list`,
        );
      const current = merged[key];
      // A malformed base section is left for schema validation to report.
      merged[key] =
        current === undefined
          ? value
          : Array.isArray(current)
            ? [...current, ...value]
            : current;
    }
  }
  return merged;
}
export function resolveSecrets(
  config: GatewayConfig,
  env: NodeJS.ProcessEnv = process.env,
) {
  const required = (name: string, path: string, hash = false) => {
    const value = env[name];
    if (!value?.trim())
      throw new Error(
        `Missing required secret at ${path} (environment variable ${name})`,
      );
    if (hash && !/^[a-fA-F0-9]{64}$/.test(value))
      throw new Error(
        `Invalid SHA-256 secret at ${path} (environment variable ${name})`,
      );
    return value;
  };
  const hashes = new Set<string>();
  const keys = config.auth.keys.map((key, i) => {
    const hash = required(
      key.hashEnv,
      `auth.keys.${i}.hashEnv`,
      true,
    ).toLowerCase();
    // Two records with one hash would make key identity ambiguous.
    if (hashes.has(hash))
      throw new Error(`Duplicate API key hash at auth.keys.${i}.hashEnv`);
    hashes.add(hash);
    return { ...key, hash };
  });
  const database = config.database && {
    ...config.database,
    uri: required(config.database.uriEnv, 'database.uriEnv'),
    name:
      (config.database.nameEnv && env[config.database.nameEnv]?.trim()) ||
      config.database.name,
  };
  if (database && !/^[A-Za-z0-9_-]{1,63}$/.test(database.name))
    throw new Error(
      `Invalid MongoDB database name at database.nameEnv (environment variable ${config.database!.nameEnv})`,
    );
  return {
    ...config,
    database,
    auth: { ...config.auth, keys },
    workers: config.workers.map((worker, i) => ({
      ...worker,
      ...(worker.apiKeyEnv
        ? { apiKey: required(worker.apiKeyEnv, `workers.${i}.apiKeyEnv`) }
        : {}),
    })),
  };
}
export type ResolvedConfig = ReturnType<typeof resolveSecrets>;
export function redactConfig(config: ResolvedConfig) {
  return {
    ...config,
    ...(config.database && {
      database: { ...config.database, uri: '[REDACTED]' },
    }),
    auth: {
      ...config.auth,
      keys: config.auth.keys.map((key) => ({ ...key, hash: '[REDACTED]' })),
    },
    workers: config.workers.map((worker) => ({
      ...worker,
      ...(worker.apiKey !== undefined ? { apiKey: '[REDACTED]' } : {}),
    })),
  };
}
export async function loadConfig(
  path: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<ResolvedConfig> {
  return resolveSecrets(validateConfig(await readConfigFile(path)), env);
}
