import Fastify, { type FastifyServerOptions } from 'fastify';
import cors from '@fastify/cors';
import cookie from '@fastify/cookie';
import fastifyStatic from '@fastify/static';
import helmet from '@fastify/helmet';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import rateLimit from '@fastify/rate-limit';
import { z } from 'zod';
import { ApiError, type Pools } from './http.ts';
import { authRoutes } from './routes/auth.ts';
import { roomRoutes } from './routes/rooms.ts';
import { reservationRoutes } from './routes/reservations.ts';
import { operationRoutes } from './routes/operations.ts';
import { platformRoutes } from './routes/platform.ts';
import { billingRoutes } from './routes/billing.ts';
import { analyticsRoutes } from './routes/analytics.ts';
import { rateRoutes } from './routes/rates.ts';
import { auditRoutes } from './routes/audit.ts';

export interface AppOptions {
  corsOrigin?: string; logger?: boolean; loginLimit?: number; requestLimit?: number;
  secureCookies?: boolean; exposeToken?: boolean; webDist?: string; trustProxy?: boolean | ((addr: string, i: number) => boolean);
}

const DB_ERRORS: Record<string, [number, string]> = {
  '23P01': [409, 'ROOM_ALREADY_BOOKED'],
  '23505': [409, 'DUPLICATE'],
  '23503': [422, 'INVALID_REFERENCE'],
  '23514': [422, 'CONSTRAINT_VIOLATION'],
};

/** Trust exactly the nearest `hops` proxies (i = 0 is the direct peer); the address past them is the client. */
export const trustHops = (hops: number) => (_addr: string, i: number) => i < hops;

export async function buildApp(pools: Pools, options: AppOptions = {}) {
  const serverOptions: FastifyServerOptions = {
    logger: options.logger ? {
      redact: ['req.headers.authorization', 'req.headers.cookie', 'res.headers["set-cookie"]'],
      // Query strings can carry one-time tokens (/reset?token=…): never write them to the logs.
      serializers: { req: (req: any) => ({ method: req.method, url: String(req.url).split('?')[0], remoteAddress: req.ip }) },
    } : false,
    bodyLimit: 256 * 1024, trustProxy: (options.trustProxy ?? false) as any, // a number = trusted hop count (supported at runtime)
  };
  const app = Fastify(serverOptions);
  await app.register(cookie);
  await app.register(helmet, {
    contentSecurityPolicy: { directives: { 'img-src': ["'self'", 'data:', 'blob:'], 'connect-src': ["'self'"], 'frame-ancestors': ["'none'"] } },
    hsts: options.secureCookies ? { maxAge: 31536000 } : false,
  });
  await app.register(cors, { origin: options.corsOrigin ?? false });
  await app.register(rateLimit, { max: options.requestLimit ?? 300, timeWindow: '1 minute' });

  // Cookie sessions + a custom header on every write: a page on another site can't send this header without CORS approval.
  app.addHook('onRequest', async (req) => {
    // Every write, whatever its spelling (/%61pi/… decodes to /api/…); the static site has no write routes.
    if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return;
    if (req.cookies?.sid && !req.headers.authorization && req.headers['x-csrf'] !== '1') throw new ApiError(403, 'CSRF');
  });

  app.setErrorHandler((error: any, req, reply) => {
    if (error instanceof ApiError) return reply.status(error.status).send({ error: error.code, message: error.message });
    if (error instanceof z.ZodError) {
      return reply.status(400).send({ error: 'VALIDATION', issues: error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })) });
    }
    if (error.code === 'P0001' && error.message === 'DAY_CLOSED') {
      return reply.status(409).send({ error: 'DAY_CLOSED', message: `Business date ${error.detail} is closed` });
    }
    if (error.code && DB_ERRORS[error.code]) {
      const [status, code] = DB_ERRORS[error.code];
      return reply.status(status).send({ error: code });
    }
    if (error.statusCode === 429) return reply.status(429).send({ error: 'RATE_LIMITED' });
    if (error.statusCode && error.statusCode < 500) return reply.status(error.statusCode).send({ error: error.code ?? 'BAD_REQUEST', message: error.message });
    req.log.error(error);
    return reply.status(500).send({ error: 'INTERNAL' });
  });

  app.get('/health', async () => {
    await pools.app.query('SELECT 1');
    return { ok: true };
  });

  authRoutes(app, pools, { loginLimit: options.loginLimit ?? 10, secureCookies: !!options.secureCookies, exposeToken: !!options.exposeToken });
  roomRoutes(app, pools);
  reservationRoutes(app, pools);
  operationRoutes(app, pools);
  platformRoutes(app, pools);
  billingRoutes(app, pools);
  analyticsRoutes(app, pools);
  rateRoutes(app, pools);
  auditRoutes(app, pools);

  // Production: the same server hands out the built web app, so the cookie and API share one origin.
  const dist = options.webDist && resolve(options.webDist);
  if (dist && existsSync(resolve(dist, 'index.html'))) {
    await app.register(fastifyStatic, {
      root: dist, wildcard: false,
      setHeaders: (reply, path) => { reply.header('cache-control', path.includes('/assets/') ? 'public, max-age=31536000, immutable' : 'no-cache'); },
    });
    app.setNotFoundHandler((req, reply) => {
      if (req.method !== 'GET' || req.url.startsWith('/api/')) return reply.status(404).send({ error: 'NOT_FOUND' });
      return reply.header('cache-control', 'no-cache').sendFile('index.html');
    });
  }
  return app;
}
