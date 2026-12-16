/**
 * Database connection settings. Two ways:
 *  - local/dev: DATABASE_URL, PLATFORM_DATABASE_URL, ADMIN_DATABASE_URL
 *  - Supabase/Render: DB_HOST + DB_ADMIN_PASSWORD + generated role passwords; URLs are built here,
 *    so the only secret a person pastes is the Supabase database password.
 */
import { readFileSync } from 'node:fs';
import type pg from 'pg';

const e = process.env;

function url(user: string, password: string) {
  const suffix = e.DB_USER_SUFFIX ?? (e.SUPABASE_PROJECT_REF ? `.${e.SUPABASE_PROJECT_REF}` : '');
  return `postgres://${encodeURIComponent(user + suffix)}:${encodeURIComponent(password)}@${e.DB_HOST}:${e.DB_PORT ?? 5432}/${e.DB_NAME ?? 'postgres'}`;
}

function need(name: string) {
  const v = e[name];
  if (!v) throw new Error(`Missing environment variable ${name}`);
  return v;
}

/** The running app needs only its two roles; the admin URL is built only when migrate asks for it. */
export const dbUrls = () => e.DB_HOST
  ? {
      get admin() { return url(e.DB_ADMIN_USER ?? 'postgres', need('DB_ADMIN_PASSWORD')); },
      app: url('hotel_app', need('APP_DB_PASSWORD')),
      platform: url('hotel_platform', need('PLATFORM_DB_PASSWORD')),
    }
  : { admin: e.ADMIN_DATABASE_URL ?? '', app: e.DATABASE_URL ?? '', platform: e.PLATFORM_DATABASE_URL ?? '' };

/**
 * TLS for managed Postgres. DB_SSL=require encrypts; with DB_CA_CERT (PEM text or a file path) the server
 * certificate is also verified. Supabase's CA is downloadable from Project Settings → Database.
 */
export function sslConfig(): pg.ClientConfig['ssl'] {
  if (!e.DB_SSL || e.DB_SSL === 'disable') return undefined;
  const ca = e.DB_CA_CERT?.includes('BEGIN CERTIFICATE') ? e.DB_CA_CERT : e.DB_CA_CERT ? readFileSync(e.DB_CA_CERT, 'utf8') : undefined;
  if (ca) return { ca, rejectUnauthorized: true };
  // Encrypted but unverified is open to a man in the middle: production refuses it unless told otherwise.
  if (e.NODE_ENV === 'production' && e.DB_SSL_ALLOW_UNVERIFIED !== '1') {
    throw new Error('Set DB_CA_CERT (Supabase: Project Settings → Database → SSL certificate) to verify the database server');
  }
  return { rejectUnauthorized: false };
}

export const poolConfig = (connectionString: string, max = 10): pg.PoolConfig =>
  ({ connectionString, ssl: sslConfig(), max, idleTimeoutMillis: 30_000, connectionTimeoutMillis: 10_000 });
