import { describe, expect, it } from 'vitest';
import { hashPassword, verifyPassword } from './password.js';

describe('password hashing', () => {
  it('verifies the right password and rejects others', async () => {
    const stored = await hashPassword('correct horse battery');
    expect(stored).toMatch(/^scrypt\$32768\$8\$1\$[\w-]+\$[\w-]+$/);
    expect(await verifyPassword('correct horse battery', stored)).toBe(true);
    expect(await verifyPassword('correct horse batterY', stored)).toBe(false);
    expect(await verifyPassword('', stored)).toBe(false);
  });
  it('salts every hash', async () => {
    expect(await hashPassword('same password')).not.toBe(
      await hashPassword('same password'),
    );
  });
  it('treats equivalent Unicode forms as the same password', async () => {
    const stored = await hashPassword('café password');
    expect(await verifyPassword('café password', stored)).toBe(true);
  });
  it.each([
    '',
    'plain',
    'scrypt$32768$8$1$$',
    'bcrypt$1$2$3$abc$def',
    // Parameters this code never writes are refused before any work is done.
    'scrypt$1073741824$8$1$c2FsdA$aGFzaA',
    'scrypt$1000$8$1$c2FsdA$aGFzaA',
    'scrypt$32768$64$1$c2FsdA$aGFzaA',
  ])('never verifies a malformed stored hash: %s', async (stored) => {
    expect(await verifyPassword('anything', stored)).toBe(false);
  });
});
