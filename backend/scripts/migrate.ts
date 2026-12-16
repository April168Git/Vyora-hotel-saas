import { readFile, readdir } from 'node:fs/promises';
import pg from 'pg';
import { dbUrls, sslConfig } from '../src/config.ts';

/** Applies db/migrations in order. Needs a superuser connection (creates roles). */
export async function migrate(adminUrl: string, appPassword: string, platformPassword: string, rolesOnly = false) {
  const db = new pg.Client({ connectionString: adminUrl, ssl: sslConfig() });
  await db.connect();
  try {
    await db.query('SELECT pg_advisory_lock(727001)');
    for (const [role, password, extra] of [
      ['hotel_app', appPassword, 'NOBYPASSRLS'],
      ['hotel_platform', platformPassword, 'BYPASSRLS'],
    ]) {
      const exists = await db.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [role]);
      const verb = exists.rowCount ? 'ALTER' : 'CREATE';
      await db.query(`${verb} ROLE ${role} LOGIN ${extra} PASSWORD ${db.escapeLiteral(password)}`);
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
  await migrate(admin, APP_DB_PASSWORD, PLATFORM_DB_PASSWORD, process.argv.includes('--roles-only'));
  console.log('Migrations applied');
}
