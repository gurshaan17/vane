import type { FastifyInstance } from 'fastify';
import {
  bodyObject,
  noStore,
  requireJson,
  requireSession,
  sessionCookie,
  sessionToken,
} from './http.js';
import { publicUser, type AccountService } from './service.js';

type KeyParams = { Params: { id: string } };

/** Public account routes under /account. Sessions travel in an httpOnly cookie. */
export function registerAccountRoutes(
  app: FastifyInstance,
  accounts: AccountService,
) {
  app.addHook('onRequest', async (request, reply) => {
    const path = request.url.split('?', 1)[0];
    if (path !== '/account' && !path.startsWith('/account/')) return;
    noStore(reply);
    requireJson(request);
  });

  app.post('/account/signup', async (request, reply) => {
    const { email, password } = bodyObject(request);
    const { user, token } = await accounts.signup(
      { email, password },
      request.ip,
    );
    reply.header('set-cookie', sessionCookie(accounts, token));
    return reply.code(201).send({ user: publicUser(user) });
  });

  app.post('/account/login', async (request, reply) => {
    const { email, password } = bodyObject(request);
    const { user, token } = await accounts.login(
      { email, password },
      request.ip,
    );
    reply.header('set-cookie', sessionCookie(accounts, token));
    return { user: publicUser(user) };
  });

  app.post('/account/logout', async (request, reply) => {
    const token = sessionToken(accounts, request);
    if (token) await accounts.logout(token);
    reply.header('set-cookie', sessionCookie(accounts, undefined));
    return reply.code(204).send();
  });

  app.get('/account/me', async (request) => {
    const { userId } = await requireSession(accounts, request);
    return { user: publicUser(await accounts.user(userId)) };
  });

  app.get('/account/keys', async (request) => {
    const { userId } = await requireSession(accounts, request);
    return { keys: await accounts.listKeys(userId) };
  });

  app.post('/account/keys', async (request, reply) => {
    const { userId } = await requireSession(accounts, request);
    const { name } = bodyObject(request);
    return reply.code(201).send(await accounts.createKey(userId, name));
  });

  app.patch<KeyParams>('/account/keys/:id', async (request) => {
    const { userId } = await requireSession(accounts, request);
    const { name } = bodyObject(request);
    return { key: await accounts.renameKey(userId, request.params.id, name) };
  });

  app.delete<KeyParams>('/account/keys/:id', async (request, reply) => {
    const { userId } = await requireSession(accounts, request);
    await accounts.revokeKey(userId, request.params.id);
    return reply.code(204).send();
  });

  app.get<{ Querystring: { limit?: string; before?: string } }>(
    '/account/usage',
    async (request) => {
      const { userId } = await requireSession(accounts, request);
      return accounts.usage(userId, request.query);
    },
  );
}
