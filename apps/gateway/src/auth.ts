import { createHash } from 'node:crypto';
import type { IncomingHttpHeaders } from 'node:http';
import type { Priority } from '@gateway/shared';
import type { ResolvedConfig } from './config.js';
import { GatewayError } from './errors.js';

export type Role = 'client' | 'bench' | 'admin';

export interface Principal {
  keyId: string;
  roles: ReadonlySet<Role>;
  defaultPriority?: Priority;
  /** Undefined only in open mode, where no per-key limits apply. */
  limits?: { rpm: number; tpm: number; maxConcurrent: number };
  /** Set for a self-service account, signed in by API key or session. */
  account?: {
    userId: string;
    email: string;
    via: 'api_key' | 'session';
    apiKeyId?: string;
  };
}

/** Principal key ids of accounts: limits, statistics and caches are per account. */
export const accountKeyId = (userId: string) => `user:${userId}`;

/** Used only when no keys are configured (local development). */
export const ANONYMOUS: Principal = Object.freeze({
  keyId: 'anonymous',
  roles: new Set<Role>(['client', 'bench']),
});

export function hashKey(key: string) {
  return createHash('sha256').update(key, 'utf8').digest('hex');
}

export const unauthorized = (message: string) =>
  new GatewayError(401, 'invalid_api_key', message);

/**
 * Resolves `Authorization: Bearer <key>` by SHA-256 hash. Raw keys are never
 * stored, compared or logged. With no keys configured the gateway runs open.
 */
export class Authenticator {
  private readonly byHash = new Map<string, Principal>();
  readonly open: boolean;

  constructor(
    keys: ResolvedConfig['auth']['keys'],
    options: { closed?: boolean } = {},
  ) {
    this.open = keys.length === 0 && !options.closed;
    for (const key of keys)
      this.byHash.set(key.hash.toLowerCase(), {
        keyId: key.id,
        roles: new Set(key.roles),
        defaultPriority: key.defaultPriority,
        limits: key.limits,
      });
  }

  authenticate(headers: IncomingHttpHeaders): Principal {
    if (this.open) return ANONYMOUS;
    const token = this.token(headers);
    if (token === undefined)
      throw unauthorized('Missing API key; use Authorization: Bearer <key>');
    const principal = this.lookup(hashKey(token));
    if (!principal) throw unauthorized('Invalid API key');
    return principal;
  }

  /** The bearer token, undefined without an Authorization header. */
  token(headers: IncomingHttpHeaders): string | undefined {
    const header = headers.authorization;
    if (header === undefined) return undefined;
    const match =
      typeof header === 'string' && /^Bearer[ \t]+(\S+)[ \t]*$/i.exec(header);
    if (!match) throw unauthorized('Malformed Authorization header');
    return match[1];
  }

  /** A configured key by its SHA-256 hash. */
  lookup(hash: string): Principal | undefined {
    return this.byHash.get(hash.toLowerCase());
  }
}

export function requireRole(principal: Principal, role: Role) {
  if (!principal.roles.has(role))
    throw new GatewayError(
      403,
      'permission_denied',
      `This key lacks the ${role} role`,
    );
}
