import type { FastifyRequest } from 'fastify';
import {
  accountKeyId,
  hashKey,
  unauthorized,
  type Authenticator,
  type Principal,
} from '../auth.js';
import { GatewayError } from '../errors.js';
import { requireJson, sessionToken } from './http.js';
import {
  ACCOUNT_KEY,
  type AccountIdentity,
  type AccountService,
} from './service.js';

const unavailable = () =>
  new GatewayError(
    503,
    'accounts_unavailable',
    'Account lookup is temporarily unavailable',
    'server_error',
  );

function accountPrincipal(
  accounts: AccountService,
  identity: AccountIdentity,
  via: 'api_key' | 'session',
): Principal {
  return {
    keyId: accountKeyId(identity.userId),
    roles: new Set(['client']),
    limits: accounts.config.limits,
    account: {
      userId: identity.userId,
      email: identity.email,
      via,
      ...(identity.apiKeyId && { apiKeyId: identity.apiKeyId }),
    },
  };
}

/**
 * Who is calling the public API. Configured keys come first; then account
 * API keys; then, with no Authorization header, the playground's session
 * cookie. Without accounts this is the authenticator alone.
 */
export async function authenticateRequest(
  authenticator: Authenticator,
  accounts: AccountService | undefined,
  request: FastifyRequest,
): Promise<Principal> {
  if (!accounts) return authenticator.authenticate(request.headers);
  const token = authenticator.token(request.headers);
  if (token !== undefined) {
    const hash = hashKey(token);
    const configured = authenticator.lookup(hash);
    if (configured) return configured;
    // Only strings shaped like account keys reach the database.
    if (!ACCOUNT_KEY.test(token)) throw unauthorized('Invalid API key');
    let identity;
    try {
      identity = await accounts.apiKey(hash);
    } catch {
      throw unavailable();
    }
    if (!identity) throw unauthorized('Invalid API key');
    return accountPrincipal(accounts, identity, 'api_key');
  }
  const session = sessionToken(accounts, request);
  if (session) {
    let identity;
    try {
      identity = await accounts.session(session);
    } catch {
      throw unavailable();
    }
    if (identity) {
      // A cookie rides along on cross-site requests; JSON bodies cannot.
      requireJson(request);
      return accountPrincipal(accounts, identity, 'session');
    }
  }
  throw unauthorized('Missing API key; use Authorization: Bearer <key>');
}
