// Promote an existing account to Platform Super Admin: npm run make-admin -- you@example.com
import pg from 'pg';
import { dbUrls, sslConfig } from '../src/config.ts';

const email = process.argv[2];
if (!email) throw new Error('Usage: npm run make-admin -- <email>  (with the same database settings as the server)');
const db = new pg.Client({ connectionString: dbUrls().platform, ssl: sslConfig() });
await db.connect();
const { rowCount } = await db.query('UPDATE users SET is_platform_admin = true WHERE email = $1', [email]);
await db.end();
console.log(rowCount ? `${email} is now a platform admin` : 'No account with that email; register first');
process.exitCode = rowCount ? 0 : 1;
