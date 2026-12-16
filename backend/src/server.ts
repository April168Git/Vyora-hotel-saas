import pg from 'pg';
import { z } from 'zod';
import { buildApp } from './app.ts';
import './db.ts';
import { runBilling } from './billing/engine.ts';
import { dbUrls, poolConfig } from './config.ts';
import { runEmailWorker } from './email.ts';

const env = z.object({
  NODE_ENV: z.string().default('development'),
  APP_URL: z.string().url().optional(),
  CORS_ORIGIN: z.string().url().optional(),
  PORT: z.coerce.number().default(3000),
  HOST: z.string().default('0.0.0.0'),
  WEB_DIST: z.string().default(new URL('../../web/dist', import.meta.url).pathname),
}).parse(process.env);
const production = env.NODE_ENV === 'production';
const publicUrl = env.APP_URL ?? process.env.RENDER_EXTERNAL_URL;
if (production && !publicUrl) throw new Error('Set APP_URL (the public https address) in production');

const urls = dbUrls();
if (!urls.app || !urls.platform) throw new Error('Set DATABASE_URL and PLATFORM_DATABASE_URL (or DB_HOST with the DB passwords)');
const pools = {
  app: new pg.Pool(poolConfig(urls.app, Number(process.env.DB_POOL_SIZE ?? 8))),
  platform: new pg.Pool(poolConfig(urls.platform, 4)),
};
const app = await buildApp(pools, {
  corsOrigin: env.CORS_ORIGIN, logger: true,
  secureCookies: !!publicUrl?.startsWith('https://'),
  // Trust only the proxy hops in front of us (Render adds one), so a client can't fake its IP with X-Forwarded-For.
  trustProxy: production ? Number(process.env.TRUST_PROXY_HOPS ?? 1) : false,
  webDist: env.WEB_DIST,
});

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, async () => {
    await app.close();
    await Promise.all([pools.app.end(), pools.platform.end()]);
    process.exit(0);
  });
}
await app.listen({ port: env.PORT, host: env.HOST });

// Background work runs inside the API process. Both jobs lock rows, so several instances are safe.
const every = (ms: number, name: string, job: () => Promise<unknown>) => {
  const run = () => job().catch((e) => app.log.error(e, `${name} failed`));
  void run();
  setInterval(run, ms).unref();
};
every(10 * 60_000, 'billing job', () => runBilling(pools.platform).then((r) => r.failed && app.log.error(r, 'billing job had failures')));
every(30_000, 'email worker', () => runEmailWorker(pools.platform));
