import { readFile, readdir } from 'node:fs/promises';
import pg from 'pg';
import { dbUrls, sslConfig } from '../src/config.ts';

/** Applies db/migrations in order. Needs a superuser connection (creates roles). */
/**
 * Can this role already log in with this password? Re-setting an unchanged password still writes a new
 * SCRAM salt, and Supabase's pooler keeps the old one cached: logins then fail until its circuit breaker trips.
 * 'yes' / 'no' (wrong password or no such role) / 'unknown' (pooler busy or blocked: leave the password alone).
 */
async function loginWorks(url: string | undefined): Promise<'yes' | 'no' | 'unknown'> {
  if (!url) return 'no';
  const c = new pg.Client({ connectionString: url, ssl: sslConfig(), connectionTimeoutMillis: 10_000 });
  try { await c.connect(); return 'yes'; }
  catch (e: any) { return e.code === '28P01' || e.code === '28000' ? 'no' : 'unknown'; }
  finally { await c.end().catch(() => {}); }
}

export async function migrate(adminUrl: string, appPassword: string, platformPassword: string, rolesOnly = false,
                              roleUrls?: { app: string; platform: string }) {
  const db = new pg.Client({ connectionString: adminUrl, ssl: sslConfig() });
  await db.connect();
  try {
    await db.query('SELECT pg_advisory_lock(727001)');
    for (const [role, password, extra, url] of [
      ['hotel_app', appPassword, 'NOBYPASSRLS', roleUrls?.app],
      ['hotel_platform', platformPassword, 'BYPASSRLS', roleUrls?.platform],
    ] as const) {
      const exists = (await db.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [role])).rowCount;
      if (!exists) { await db.query(`CREATE ROLE ${role} LOGIN ${extra} PASSWORD ${db.escapeLiteral(password)}`); continue; }
      const check = roleUrls ? await loginWorks(url) : 'no';
      // On a pooler a failed login can just be a stale cache: in production change a password only when asked to.
      const allowed = process.env.NODE_ENV !== 'production' || process.env.DB_RESET_ROLE_PASSWORDS === '1';
      if (check === 'no' && !allowed) {
        console.warn(`${role} could not log in. If you changed its password variable, redeploy once with DB_RESET_ROLE_PASSWORDS=1`);
        await db.query(`ALTER ROLE ${role} LOGIN ${extra}`);
      } else if (check === 'no') await db.query(`ALTER ROLE ${role} LOGIN ${extra} PASSWORD ${db.escapeLiteral(password)}`);
      else {
        await db.query(`ALTER ROLE ${role} LOGIN ${extra}`);
        if (check === 'unknown') console.warn(`Could not test the ${role} login (pooler busy?); its password was left unchanged`);
      }
    }
    if (rolesOnly) return;   // used before restoring a backup, which brings its own schema
    await db.query('CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz DEFAULT now())');
    const dir = new URL('../db/migrations/', import.meta.url);
    for (const name of (await readdir(dir)).sort()) {
      if ((await db.query('SELECT 1 FROM schema_migrations WHERE name = $1', [name])).rowCount) continue;
      await db.query('BEGIN');
      try {
        await db.query(await readFile(new URL(name, dir), 'utf8'));
        await db.query('INSERT INTO schema_migrations (name) VALUES ($1)', [name]);
        await db.query('COMMIT');
      } catch (e) {
        await db.query('ROLLBACK');
        throw e;
      }
    }
  } finally {
    await db.end();
  }
}

if (process.argv[1]?.endsWith('migrate.ts')) {
  const { APP_DB_PASSWORD, PLATFORM_DB_PASSWORD } = process.env;
  const admin = dbUrls().admin;
  if (!admin || !APP_DB_PASSWORD || !PLATFORM_DB_PASSWORD) {
    throw new Error('Set ADMIN_DATABASE_URL (or DB_HOST + DB_ADMIN_PASSWORD), APP_DB_PASSWORD and PLATFORM_DB_PASSWORD');
  }
  if (APP_DB_PASSWORD.length < 16 || PLATFORM_DB_PASSWORD.length < 16) console.warn('Warning: database role passwords shorter than 16 characters');
  const urls = dbUrls();
  // Only when the app's own URLs exist (DB_HOST mode, or DATABASE_URL + PLATFORM_DATABASE_URL set).
  const roleUrls = urls.app && urls.platform ? { app: urls.app, platform: urls.platform } : undefined;
  try {
    await migrate(admin, APP_DB_PASSWORD, PLATFORM_DB_PASSWORD, process.argv.includes('--roles-only'), roleUrls);
  } catch (e) {
    console.error(e);
    // Render restarts a crashed service at once; pausing first keeps a restart loop from hammering the pooler.
    if (process.env.NODE_ENV === 'production') await new Promise((r) => setTimeout(r, 60_000));
    process.exit(1);
  }
  console.log('Migrations applied');
}
