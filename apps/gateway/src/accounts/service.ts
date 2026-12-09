import { createHash, randomBytes } from 'node:crypto';
import type { AccountKey, AccountUser, UsageEntry } from '@gateway/shared';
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
  KeyLimitError,
  type AccountStore,
  type ApiKeyRecord,
  type LedgerEntry,
  type UserRecord,
  type UserStatus,
} from './store.js';
import { TtlCache } from './ttl-cache.js';
import {
  MAX_CHATS,
  chatId,
  chatNotFound,
  parseChat,
  publicChat,
  publicChatSummary,
} from './chats.js';
import { MICROS_PER_USD } from '../billing/pricing.js';

export type AccountsConfig = NonNullable<ResolvedConfig['accounts']>;

/** The signed-in user behind a session or an API key. */
export interface AccountIdentity {
  userId: string;
  email: string;
  /** Set when the caller used an API key rather than a session. */
  apiKeyId?: string;
}

const HOUR_MS = 3_600_000;
const QUARTER_HOUR_MS = 900_000;
/** How long a resolved session is trusted before the database is asked again. */
export const SESSION_CACHE_MS = 30_000;
/** Unknown keys are remembered for less time, so a new key works quickly everywhere. */
const UNKNOWN_KEY_CACHE_MS = 5_000;
/** lastUsedAt is written at most this often per key. */
const TOUCH_INTERVAL_MS = 60_000;
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export const KEY_PREFIX = 'vane_sk_';
const BASE62 = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
const KEY_BODY = 43;
/** The shape of an account API key; anything else is never looked up. */
export const ACCOUNT_KEY = new RegExp(
  `^${KEY_PREFIX}[0-9A-Za-z]{${KEY_BODY}}$`,
);

/** 43 base62 characters: about 256 bits, drawn without modulo bias. */
export function generateApiKey() {
  let body = '';
  while (body.length < KEY_BODY)
    for (const byte of randomBytes(64)) {
      // 248 = 4 × 62: bytes above it would favour the first characters.
      if (byte < 248 && body.length < KEY_BODY) body += BASE62[byte % 62];
    }
  return KEY_PREFIX + body;
}

export function keyName(value: unknown) {
  if (value === undefined) return 'API key';
  if (typeof value !== 'string')
    throw new GatewayError(400, 'invalid_request', 'Key name must be a string');
  const name = value.trim();
  if (
    !name ||
    name.length > 64 ||
    [...name].some((char) => char < ' ' || char === '\u007f')
  )
    throw new GatewayError(
      400,
      'invalid_request',
      'Key name must be 1 to 64 characters, without control characters',
    );
  return name;
}

export function publicKey(key: ApiKeyRecord): AccountKey {
  return {
    id: key.id,
    name: key.name,
    prefix: key.prefix,
    createdAt: key.createdAt.toISOString(),
    lastUsedAt: key.lastUsedAt?.toISOString() ?? null,
  };
}

const keyNotFound = () =>
  new GatewayError(404, 'key_not_found', 'No such API key');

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

export function publicUser(user: UserRecord): AccountUser {
  return {
    id: user.id,
    email: user.email,
    createdAt: user.createdAt.toISOString(),
    /** Spendable credit in micro-dollars (1,000,000 = $1). */
    balanceMicros: user.balance,
  };
}

/** Validated `limit` (1–200, default 50) and `before` cursor from a query. */
function page(query: { limit?: unknown; before?: unknown }) {
  const limit = query.limit === undefined ? 50 : Number(query.limit);
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200)
    throw new GatewayError(
      400,
      'invalid_request',
      'limit must be an integer from 1 to 200',
    );
  const before = query.before;
  if (
    before !== undefined &&
    (typeof before !== 'string' || !/^[a-f0-9]{24}$/.test(before))
  )
    throw new GatewayError(400, 'invalid_request', 'Invalid before cursor');
  return { limit, before: before as string | undefined };
}

const userNotFound = () =>
  new GatewayError(404, 'user_not_found', 'No such user');

export function adminUser(user: UserRecord) {
  return { ...publicUser(user), status: user.status };
}

export function publicEntry(entry: LedgerEntry): UsageEntry {
  return {
    id: entry.id,
    at: entry.at.toISOString(),
    reason: entry.reason,
    deltaMicros: entry.delta,
    balanceAfterMicros: entry.balanceAfter ?? null,
    ...(entry.requestId !== undefined && { requestId: entry.requestId }),
    ...(entry.model !== undefined && { model: entry.model }),
    ...(entry.inputTokens !== undefined && { inputTokens: entry.inputTokens }),
    ...(entry.outputTokens !== undefined && {
      outputTokens: entry.outputTokens,
    }),
    ...(entry.note !== undefined && { note: entry.note }),
  };
}

/** Sign-up, login and sessions. Callers pass the client address for throttling. */
export class AccountService {
  private readonly attempts: AttemptLimiter;
  private readonly sessions: TtlCache<AccountIdentity | null>;
  private readonly keys: TtlCache<AccountIdentity | null>;
  private readonly touched: TtlCache<true>;

  constructor(
    readonly store: AccountStore,
    readonly config: AccountsConfig,
    private readonly now: () => number = Date.now,
  ) {
    this.attempts = new AttemptLimiter(100_000, now);
    this.sessions = new TtlCache(SESSION_CACHE_MS, 10_000, now);
    this.keys = new TtlCache(SESSION_CACHE_MS, 10_000, now);
    this.touched = new TtlCache(TOUCH_INTERVAL_MS, 10_000, now);
  }

  async signup(input: { email: unknown; password: unknown }, ip: string) {
    if (!this.config.signupOpen)
      throw new GatewayError(
        403,
        'signup_invite_only',
        'Sign-up is invite only for now',
      );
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
        grant: Math.round(this.config.signupGrantUsd * MICROS_PER_USD),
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

  /**
   * Forget cached sessions and keys after an admin changes a user. Everything
   * goes: a disabled user's credentials are cached as unknown, with no user
   * id to match them by. Admin changes are rare, so the refill is cheap.
   */
  forgetCredentials() {
    this.sessions.clear();
    this.keys.clear();
  }

  /**
   * The active user behind an account API key, by the key's SHA-256. Cached
   * briefly; revoking a key on this instance takes effect at once.
   */
  async apiKey(hash: string): Promise<AccountIdentity | undefined> {
    const cached = this.keys.get(hash);
    if (cached !== undefined) {
      if (cached) this.touch(cached.apiKeyId!);
      return cached ?? undefined;
    }
    const key = await this.store.findApiKeyByHash(hash);
    const user = key && (await this.store.findUserById(key.userId));
    const identity =
      key && user?.status === 'active'
        ? { userId: user.id, email: user.email, apiKeyId: key.id }
        : null;
    this.keys.set(
      hash,
      identity,
      identity ? SESSION_CACHE_MS : UNKNOWN_KEY_CACHE_MS,
    );
    if (identity) this.touch(identity.apiKeyId);
    return identity ?? undefined;
  }

  async listKeys(userId: string) {
    return (await this.store.listApiKeys(userId)).map(publicKey);
  }

  /** Returns the full key once; only its hash is stored. */
  async createKey(userId: string, name: unknown) {
    const secret = generateApiKey();
    const hash = sha256(secret);
    try {
      const key = await this.store.createApiKey(
        {
          userId,
          name: keyName(name),
          prefix: secret.slice(0, KEY_PREFIX.length + 4),
          hash,
          createdAt: new Date(this.now()),
        },
        this.config.maxKeysPerUser,
      );
      // This instance may have cached the hash as unknown; it is known now.
      this.keys.delete(hash);
      return { key: publicKey(key), secret };
    } catch (error) {
      if (error instanceof KeyLimitError)
        throw new GatewayError(
          409,
          'key_limit_reached',
          `An account can have at most ${this.config.maxKeysPerUser} active API keys; revoke one first`,
        );
      throw error;
    }
  }

  async renameKey(userId: string, id: string, name: unknown) {
    const key = await this.store.renameApiKey(userId, id, keyName(name));
    if (!key) throw keyNotFound();
    return publicKey(key);
  }

  async revokeKey(userId: string, id: string) {
    const key = await this.store.revokeApiKey(userId, id, new Date(this.now()));
    if (!key) throw keyNotFound();
    this.keys.delete(key.hash);
  }

  async user(userId: string) {
    const user = await this.store.findUserById(userId);
    if (!user) throw new GatewayError(401, 'not_signed_in', 'Not signed in');
    if (user.status !== 'active') throw accountDisabled();
    return user;
  }

  /** Record use at most once a minute per key; failures only cost the timestamp. */
  private touch(apiKeyId: string) {
    if (this.touched.get(apiKeyId)) return;
    this.touched.set(apiKeyId, true);
    this.store.touchApiKey(apiKeyId, new Date(this.now())).catch(() => {});
  }

  // Administration (admin listener only).

  async adminListUsers(query: {
    limit?: unknown;
    before?: unknown;
    email?: unknown;
  }) {
    const { limit, before } = page(query);
    const email = query.email;
    if (
      email !== undefined &&
      (typeof email !== 'string' || email.length > 254)
    )
      throw new GatewayError(400, 'invalid_request', 'Invalid email filter');
    const users = await this.store.listUsers({
      limit,
      before,
      email: email?.trim() || undefined,
    });
    return {
      users: users.map(adminUser),
      next: users.length === limit ? users[users.length - 1].id : null,
    };
  }

  async adminUser(userId: string) {
    const user = await this.store.findUserById(userId);
    if (!user) throw userNotFound();
    const [keys, entries] = await Promise.all([
      this.store.listApiKeys(userId),
      this.store.listLedger(userId, { limit: 20 }),
    ]);
    return {
      user: adminUser(user),
      keys: keys.map(publicKey),
      recentUsage: entries.map(publicEntry),
    };
  }

  async adminAdjustCredits(userId: string, body: Record<string, unknown>) {
    const { amountUsd, note } = body;
    if (
      typeof amountUsd !== 'number' ||
      !Number.isFinite(amountUsd) ||
      Math.abs(amountUsd) > 10_000
    )
      throw new GatewayError(
        400,
        'invalid_request',
        'amountUsd must be a number from -10000 to 10000',
      );
    const delta = Math.round(amountUsd * MICROS_PER_USD);
    if (delta === 0)
      throw new GatewayError(400, 'invalid_request', 'amountUsd must not be 0');
    if (note !== undefined && (typeof note !== 'string' || note.length > 200))
      throw new GatewayError(
        400,
        'invalid_request',
        'note must be a string of at most 200 characters',
      );
    const balance = await this.store.adjustBalance(userId, delta, {
      at: new Date(this.now()),
      ...(note?.trim() && { note: note.trim() }),
    });
    if (balance === undefined) throw userNotFound();
    return { balanceMicros: balance, deltaMicros: delta };
  }

  async adminSetStatus(userId: string, status: UserStatus) {
    if (!(await this.store.setUserStatus(userId, status))) throw userNotFound();
    // Other gateway instances notice within the cache lifetime.
    this.forgetCredentials();
    return adminUser((await this.store.findUserById(userId))!);
  }

  async adminSetPassword(userId: string, password: unknown) {
    const hash = await hashPassword(checkPassword(password, true));
    if (!(await this.store.setPasswordHash(userId, hash))) throw userNotFound();
    await this.store.deleteUserSessions(userId);
    this.forgetCredentials();
  }

  /** One page of the ledger, newest first, with the cursor for the next page. */
  async usage(userId: string, query: { limit?: unknown; before?: unknown }) {
    const { limit, before } = page(query);
    const entries = await this.store.listLedger(userId, { limit, before });
    return {
      entries: entries.map(publicEntry),
      next: entries.length === limit ? entries[entries.length - 1].id : null,
    };
  }

  // Playground conversations.

  async listChats(userId: string) {
    return {
      chats: (await this.store.listChats(userId, MAX_CHATS)).map(
        publicChatSummary,
      ),
    };
  }

  async chat(userId: string, id: string) {
    const chat = await this.store.findChat(userId, chatId(id));
    if (!chat) throw chatNotFound();
    return { chat: publicChat(chat) };
  }

  /** Create or replace a conversation; the server's clock orders the list. */
  async saveChat(userId: string, id: string, body: Record<string, unknown>) {
    const chat = await this.store.saveChat(
      {
        id: chatId(id),
        userId,
        ...parseChat(body),
        updatedAt: new Date(this.now()),
      },
      MAX_CHATS,
    );
    return { chat: publicChatSummary(chat) };
  }

  async deleteChat(userId: string, id: string) {
    if (!(await this.store.deleteChat(userId, chatId(id))))
      throw chatNotFound();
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
