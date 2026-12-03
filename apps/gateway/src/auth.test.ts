import { describe, expect, it } from 'vitest';
import { ANONYMOUS, Authenticator, hashKey, requireRole } from './auth.js';
import type { ResolvedConfig } from './config.js';

const key = (
  id: string,
  secret: string,
  roles: Array<'client' | 'bench' | 'admin'>,
): ResolvedConfig['auth']['keys'][number] => ({
  id,
  name: id,
  hashEnv: 'UNUSED',
  hash: hashKey(secret).toUpperCase(),
  roles: roles as [(typeof roles)[number], ...typeof roles],
  allowedModels: ['*'],
  limits: { rpm: 1, tpm: 1, maxConcurrent: 1 },
});

describe('Authenticator', () => {
  const auth = new Authenticator([
    key('team', 'team-secret', ['client']),
    key('ops', 'ops-secret', ['admin']),
  ]);

  it('resolves keys by SHA-256 regardless of stored hash case', () => {
    expect(
      auth.authenticate({ authorization: 'Bearer team-secret' }).keyId,
    ).toBe('team');
    expect(
      auth.authenticate({ authorization: 'bearer   ops-secret ' }).keyId,
    ).toBe('ops');
  });

  it.each([
    [{}, 'Missing API key'],
    [{ authorization: 'Basic dGVhbQ==' }, 'Malformed'],
    [{ authorization: 'Bearer' }, 'Malformed'],
    [{ authorization: 'Bearer a b' }, 'Malformed'],
    [{ authorization: 'Bearer wrong' }, 'Invalid API key'],
  ])('rejects %j with 401', (headers, message) => {
    expect(() => auth.authenticate(headers)).toThrow(message);
    try {
      auth.authenticate(headers);
    } catch (error) {
      expect(error).toMatchObject({ statusCode: 401, code: 'invalid_api_key' });
      expect((error as Error).message).not.toContain('wrong');
    }
  });

  it('runs open without configured keys, with no admin role', () => {
    const open = new Authenticator([]);
    expect(open.open).toBe(true);
    expect(open.authenticate({})).toBe(ANONYMOUS);
    expect(() => requireRole(ANONYMOUS, 'admin')).toThrow(
      expect.objectContaining({ statusCode: 403, code: 'permission_denied' }),
    );
  });

  it('enforces roles', () => {
    const ops = auth.authenticate({ authorization: 'Bearer ops-secret' });
    expect(() => requireRole(ops, 'admin')).not.toThrow();
    expect(() => requireRole(ops, 'bench')).toThrow('bench role');
  });
});
