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
}
