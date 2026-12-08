import type { FastifyReply, FastifyRequest } from 'fastify';
import { GatewayError } from '../errors.js';
import type { AccountIdentity, AccountService } from './service.js';

/** Reads one cookie from the Cookie header; values are never decoded or logged. */
export function readCookie(
  header: string | undefined,
  name: string,
): string | undefined {
  if (!header) return undefined;
  for (const part of header.split(';')) {
    const index = part.indexOf('=');
    if (index < 0) continue;
    if (part.slice(0, index).trim() === name) {
      const value = part.slice(index + 1).trim();
      return /^[A-Za-z0-9_-]{1,128}$/.test(value) ? value : undefined;
    }
  }
  return undefined;
}

export function sessionCookie(
  accounts: AccountService,
  token: string | undefined,
) {
  const { cookieName, secureCookie } = accounts.config.session;
  return [
    `${cookieName}=${token ?? ''}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${token ? accounts.sessionMaxAgeSeconds : 0}`,
    ...(secureCookie ? ['Secure'] : []),
  ].join('; ');
}

export function sessionToken(
  accounts: AccountService,
  request: FastifyRequest,
) {
  return readCookie(request.headers.cookie, accounts.config.session.cookieName);
}

/**
 * Cookie-authenticated writes must carry a JSON body. Browsers cannot send
 * that cross-site without a CORS preflight, which the gateway never grants,
 * so forms on other sites cannot act for a signed-in user.
 */
export function requireJson(request: FastifyRequest) {
  if (['GET', 'HEAD', 'OPTIONS', 'DELETE'].includes(request.method)) return;
  const type = request.headers['content-type']?.split(';', 1)[0].trim();
  if (type?.toLowerCase() !== 'application/json')
    throw new GatewayError(
      415,
      'unsupported_media_type',
      'Send a JSON body with Content-Type: application/json',
    );
}

export async function requireSession(
  accounts: AccountService,
  request: FastifyRequest,
): Promise<AccountIdentity & { token: string }> {
  const token = sessionToken(accounts, request);
  const identity = token && (await accounts.session(token));
  if (!token || !identity)
    throw new GatewayError(401, 'not_signed_in', 'Not signed in');
  return { ...identity, token };
}

export function bodyObject(request: FastifyRequest): Record<string, unknown> {
  const body = request.body;
  if (!body || typeof body !== 'object' || Array.isArray(body))
    throw new GatewayError(400, 'invalid_request', 'Expected a JSON object');
  return body as Record<string, unknown>;
}

export function noStore(reply: FastifyReply) {
  reply.header('cache-control', 'no-store');
}
