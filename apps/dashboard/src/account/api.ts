import type {
  AccountKey,
  AccountUser,
  Chat,
  ChatSummary,
  ListedModel,
  UsagePage,
} from '@gateway/shared';

/** An error from the account API, with the gateway's code and message. */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export interface CallOptions {
  signal?: AbortSignal;
  /** Injected in tests. */
  fetch?: typeof fetch;
}

/**
 * Same-origin JSON call. The session travels in the httpOnly cookie, which
 * the browser attaches by itself; nothing secret is held in script.
 */
export async function call<T>(
  method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
  path: string,
  body?: unknown,
  options: CallOptions = {},
): Promise<T> {
  let response: Response;
  try {
    response = await (options.fetch ?? fetch)(path, {
      method,
      credentials: 'same-origin',
      signal: options.signal,
      headers: {
        accept: 'application/json',
        ...(body !== undefined && { 'content-type': 'application/json' }),
      },
      ...(body !== undefined && { body: JSON.stringify(body) }),
    });
  } catch (error) {
    if (options.signal?.aborted) throw error;
    throw new ApiError(
      0,
      'offline',
      'Cannot reach Vane. Check your connection and try again.',
    );
  }
  const text = await response.text();
  let parsed: unknown;
  try {
    parsed = text ? JSON.parse(text) : undefined;
  } catch {
    parsed = undefined;
  }
  if (!response.ok) {
    const error = (parsed as { error?: { code?: unknown; message?: unknown } })
      ?.error;
    throw new ApiError(
      response.status,
      typeof error?.code === 'string' ? error.code : 'http_error',
      typeof error?.message === 'string'
        ? error.message
        : response.status >= 500
          ? 'Vane is unavailable right now. Try again in a moment.'
          : `Request failed (HTTP ${response.status})`,
    );
  }
  return parsed as T;
}

export const account = {
  me: (options?: CallOptions) =>
    call<{ user: AccountUser }>('GET', '/account/me', undefined, options),
  signup: (email: string, password: string) =>
    call<{ user: AccountUser }>('POST', '/account/signup', { email, password }),
  login: (email: string, password: string) =>
    call<{ user: AccountUser }>('POST', '/account/login', { email, password }),
  logout: () => call<undefined>('POST', '/account/logout', {}),
  keys: (options?: CallOptions) =>
    call<{ keys: AccountKey[] }>('GET', '/account/keys', undefined, options),
  createKey: (name: string) =>
    call<{ key: AccountKey; secret: string }>('POST', '/account/keys', {
      name,
    }),
  renameKey: (id: string, name: string) =>
    call<{ key: AccountKey }>(
      'PATCH',
      `/account/keys/${encodeURIComponent(id)}`,
      { name },
    ),
  revokeKey: (id: string) =>
    call<undefined>('DELETE', `/account/keys/${encodeURIComponent(id)}`),
  usage: (before?: string, options?: CallOptions) =>
    call<UsagePage>(
      'GET',
      `/account/usage?limit=50${before ? `&before=${encodeURIComponent(before)}` : ''}`,
      undefined,
      options,
    ),
  models: (options?: CallOptions) =>
    call<{ data: ListedModel[] }>('GET', '/v1/models', undefined, options),
  /** Playground conversations saved to the account, most recent first. */
  chats: (options?: CallOptions) =>
    call<{ chats: ChatSummary[] }>('GET', '/account/chats', undefined, options),
  chat: (id: string, options?: CallOptions) =>
    call<{ chat: Chat }>(
      'GET',
      `/account/chats/${encodeURIComponent(id)}`,
      undefined,
      options,
    ),
  /** Creates or replaces the conversation with this id. */
  saveChat: (
    id: string,
    chat: Pick<Chat, 'title' | 'model' | 'messages'>,
    options?: CallOptions,
  ) =>
    call<{ chat: ChatSummary }>(
      'PUT',
      `/account/chats/${encodeURIComponent(id)}`,
      chat,
      options,
    ),
  deleteChat: (id: string) =>
    call<undefined>('DELETE', `/account/chats/${encodeURIComponent(id)}`),
};
