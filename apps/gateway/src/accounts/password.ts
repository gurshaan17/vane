import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto';

/**
 * scrypt with N=2^15, r=8, p=1 (about 32 MiB and tens of milliseconds per
 * hash). The parameters travel inside each stored hash, so they can be raised
 * later without breaking existing passwords.
 */
const PARAMS = { N: 2 ** 15, r: 8, p: 1 };
const KEY_LENGTH = 32;
const SALT_BYTES = 16;

export const PASSWORD_MIN = 10;
/** Bounded so one request cannot make hashing arbitrarily expensive. */
export const PASSWORD_MAX = 256;

function derive(
  password: string,
  salt: Buffer,
  params: { N: number; r: number; p: number },
  length: number,
) {
  return new Promise<Buffer>((resolve, reject) =>
    scrypt(
      password.normalize('NFKC'),
      salt,
      length,
      { ...params, maxmem: 256 * params.N * params.r },
      (error, key) => (error ? reject(error) : resolve(key)),
    ),
  );
}

/** Format: scrypt$N$r$p$<salt base64url>$<hash base64url>. */
export async function hashPassword(password: string) {
  const salt = randomBytes(SALT_BYTES);
  const key = await derive(password, salt, PARAMS, KEY_LENGTH);
  return [
    'scrypt',
    PARAMS.N,
    PARAMS.r,
    PARAMS.p,
    salt.toString('base64url'),
    key.toString('base64url'),
  ].join('$');
}

const STORED = /^scrypt\$(\d+)\$(\d+)\$(\d+)\$([\w-]+)\$([\w-]+)$/;

/** Constant-time comparison. A malformed stored hash never verifies. */
export async function verifyPassword(password: string, stored: string) {
  const match = STORED.exec(stored);
  if (!match) return false;
  const [N, r, p] = match.slice(1, 4).map(Number);
  // Reject parameters this code would never write, so a bad record cannot exhaust memory.
  if (N > 2 ** 20 || r > 16 || p > 4 || N < 2 || (N & (N - 1)) !== 0)
    return false;
  const salt = Buffer.from(match[4], 'base64url');
  const expected = Buffer.from(match[5], 'base64url');
  if (!expected.length) return false;
  const actual = await derive(password, salt, { N, r, p }, expected.length);
  return timingSafeEqual(actual, expected);
}

/** A real hash to verify against when the email is unknown, so timing does not reveal it. */
let dummy: Promise<string> | undefined;
export function dummyHash() {
  dummy ??= hashPassword(randomBytes(16).toString('hex'));
  return dummy;
}
