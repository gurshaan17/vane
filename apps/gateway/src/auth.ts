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
}

/** Used only when no keys are configured (local development). */
export const ANONYMOUS: Principal = Object.freeze({
  keyId: 'anonymous',
  roles: new Set<Role>(['client', 'bench']),
});

export function hashKey(key: string) {
  return createHash('sha256').update(key, 'utf8').digest('hex');
}

const unauthorized = (message: string) =>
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
    const header = headers.authorization;
    if (typeof header !== 'string')
      throw unauthorized('Missing API key; use Authorization: Bearer <key>');
    const match = /^Bearer[ \t]+(\S+)[ \t]*$/i.exec(header);
    if (!match) throw unauthorized('Malformed Authorization header');
    const principal = this.byHash.get(hashKey(match[1]));
    if (!principal) throw unauthorized('Invalid API key');
    return principal;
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
