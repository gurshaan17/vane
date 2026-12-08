import { createHash, randomBytes } from 'node:crypto';
import type { ResolvedConfig } from '../config.js';
import { GatewayError } from '../errors.js';
import { AttemptLimiter } from './limiter.js';
import {
  PASSWORD_MAX,
  PASSWORD_MIN,
  dummyHash,
  hashPassword,
  verifyPassword,
} from './password.js';
import {
  EmailTakenError,
  type AccountStore,
  type UserRecord,
} from './store.js';
import { TtlCache } from './ttl-cache.js';

export type AccountsConfig = NonNullable<ResolvedConfig['accounts']>;

/** The signed-in user behind a session (or, later, an API key). */
export interface AccountIdentity {
  userId: string;
  email: string;
}

const HOUR_MS = 3_600_000;
const QUARTER_HOUR_MS = 900_000;
/** How long a resolved session is trusted before the database is asked again. */
export const SESSION_CACHE_MS = 30_000;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export const sha256 = (value: string) =>
  createHash('sha256').update(value, 'utf8').digest('hex');

export function normalizeEmail(value: unknown) {
  if (typeof value !== 'string')
    throw invalid('email', 'Email must be a string');
  const email = value.trim().toLowerCase();
  if (email.length > 254 || !EMAIL.test(email))
    throw invalid('email', 'Enter a valid email address');
  return email;
}

function checkPassword(value: unknown, signup: boolean) {
  if (typeof value !== 'string')
    throw invalid('password', 'Password must be a string');
  if (value.length > PASSWORD_MAX)
    throw invalid(
      'password',
      `Password must be at most ${PASSWORD_MAX} characters`,
    );
  if (signup && value.length < PASSWORD_MIN)
    throw invalid(
      'password',
      `Password must be at least ${PASSWORD_MIN} characters`,
    );
  return value;
}

function invalid(_field: string, message: string) {
  return new GatewayError(400, 'invalid_request', message);
}

function tooMany(retryAfterMs: number, message: string) {
  return new GatewayError(429, 'too_many_attempts', message, 'requests', {
    'retry-after': String(Math.max(1, Math.ceil(retryAfterMs / 1000))),
  });
}

export const accountDisabled = () =>
  new GatewayError(403, 'account_disabled', 'This account is disabled');

export function publicUser(user: UserRecord) {
  return {
    id: user.id,
    email: user.email,
    createdAt: user.createdAt.toISOString(),
  };
}

/** Sign-up, login and sessions. Callers pass the client address for throttling. */
export class AccountService {
  private readonly attempts: AttemptLimiter;
  private readonly sessions: TtlCache<AccountIdentity | null>;

  constructor(
    readonly store: AccountStore,
    readonly config: AccountsConfig,
    private readonly now: () => number = Date.now,
  ) {
    this.attempts = new AttemptLimiter(100_000, now);
    this.sessions = new TtlCache(SESSION_CACHE_MS, 10_000, now);
  }

  async signup(input: { email: unknown; password: unknown }, ip: string) {
    const email = normalizeEmail(input.email);
    const password = checkPassword(input.password, true);
    const wait = this.attempts.hit(
      `signup:${ip}`,
      this.config.attempts.signupsPerIpPerHour,
      HOUR_MS,
    );
    if (wait) throw tooMany(wait, 'Too many sign-ups from this address');
    let user: UserRecord;
    try {
      user = await this.store.createUser({
        email,
        passwordHash: await hashPassword(password),
        createdAt: new Date(this.now()),
      });
    } catch (error) {
      if (error instanceof EmailTakenError)
        throw new GatewayError(
          409,
          'email_taken',
          'An account with this email already exists',
        );
      throw error;
    }
    return { user, token: await this.openSession(user.id) };
  }

  async login(input: { email: unknown; password: unknown }, ip: string) {
    const email = normalizeEmail(input.email);
    const password = checkPassword(input.password, false);
    const { loginsPerIpPer15Min, failedLoginsPerEmailPer15Min } =
      this.config.attempts;
    const waitIp = this.attempts.hit(
      `login:${ip}`,
      loginsPerIpPer15Min,
      QUARTER_HOUR_MS,
    );
    if (waitIp) throw tooMany(waitIp, 'Too many login attempts');
    const emailKey = `login-failed:${email}`;
    const waitEmail = this.attempts.blocked(
      emailKey,
      failedLoginsPerEmailPer15Min,
    );
    if (waitEmail)
      throw tooMany(waitEmail, 'Too many failed logins for this account');
    const user = await this.store.findUserByEmail(email);
    // Unknown emails cost the same hashing work, so timing does not reveal accounts.
    const valid = await verifyPassword(
      password,
      user?.passwordHash ?? (await dummyHash()),
    );
    if (!user || !valid) {
      this.attempts.hit(
        emailKey,
        failedLoginsPerEmailPer15Min,
        QUARTER_HOUR_MS,
      );
      throw new GatewayError(
        401,
        'invalid_credentials',
        'Incorrect email or password',
      );
    }
    if (user.status !== 'active') throw accountDisabled();
    this.attempts.reset(emailKey);
    return { user, token: await this.openSession(user.id) };
  }

  async logout(token: string) {
    const tokenHash = sha256(token);
    this.sessions.delete(tokenHash);
    await this.store.deleteSession(tokenHash);
  }

  /** The active user behind a session token, or undefined. Cached briefly. */
  async session(token: string): Promise<AccountIdentity | undefined> {
    const tokenHash = sha256(token);
    const cached = this.sessions.get(tokenHash);
    if (cached !== undefined) return cached ?? undefined;
    const session = await this.store.findSession(tokenHash);
    const user = session && (await this.store.findUserById(session.userId));
    const identity =
      user && user.status === 'active'
        ? { userId: user.id, email: user.email }
        : null;
    // Never trust a session past its own expiry, even from the cache.
    const ttl = session
      ? Math.min(SESSION_CACHE_MS, session.expiresAt.getTime() - this.now())
      : SESSION_CACHE_MS;
    if (ttl > 0) this.sessions.set(tokenHash, identity, ttl);
    return identity ?? undefined;
  }

  /** Forget cached sessions of one user, e.g. after an admin disables them. */
  forgetUser(userId: string) {
    this.sessions.deleteWhere((identity) => identity?.userId === userId);
  }

  async user(userId: string) {
    const user = await this.store.findUserById(userId);
    if (!user) throw new GatewayError(401, 'not_signed_in', 'Not signed in');
    if (user.status !== 'active') throw accountDisabled();
    return user;
  }

  get sessionMaxAgeSeconds() {
    return this.config.session.ttlHours * 3600;
  }

  private async openSession(userId: string) {
    const token = randomBytes(32).toString('base64url');
    const createdAt = this.now();
    await this.store.createSession({
      tokenHash: sha256(token),
      userId,
      createdAt: new Date(createdAt),
      expiresAt: new Date(createdAt + this.sessionMaxAgeSeconds * 1000),
    });
    return token;
  }
}
