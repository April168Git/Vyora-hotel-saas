// Local try-out only: portable PostgreSQL + API + web + a test account. Never use these passwords in production.
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { networkInterfaces } from 'node:os';
import { createServer } from 'node:net';
import { fileURLToPath } from 'node:url';
import EmbeddedPostgres from 'embedded-postgres';

const root = fileURLToPath(new URL('..', import.meta.url));
const backend = `${root}backend`;
const web = `${root}web`;
const data = `${root}.demo-data`;
const DB_PORT = 54329, API_PORT = 3000, WEB_PORT = 5173;
const EMAIL = 'test@example.com', PASSWORD = 'test-password-123';

const portFree = (port) => new Promise((done) => {
  const s = createServer().once('error', () => done(false)).once('listening', () => s.close(() => done(true)));
  s.listen(port, '127.0.0.1');
});
for (const port of [DB_PORT, API_PORT, WEB_PORT]) {
  if (!(await portFree(port))) throw new Error(`Port ${port} is in use. Close the other terminal windows of this project and try again.`);
}

const url = (user, password) => `postgres://${user}:${password}@127.0.0.1:${DB_PORT}/hotel_saas`;
const env = {
  ...process.env,
  ADMIN_DATABASE_URL: url('postgres', 'postgres'),
  APP_DB_PASSWORD: 'demo-app',
  PLATFORM_DB_PASSWORD: 'demo-platform',
  DATABASE_URL: url('hotel_app', 'demo-app'),
  PLATFORM_DATABASE_URL: url('hotel_platform', 'demo-platform'),
  HOST: '127.0.0.1', // the test password is public, so do not expose this to the network
  PORT: String(API_PORT),
  API_URL: `http://127.0.0.1:${API_PORT}`,
};

// Optional: the hostname of a Cloudflare Tunnel route (e.g. hotel.example.com), one line in public-host.txt.
const hostFile = `${root}public-host.txt`;
const publicHost = existsSync(hostFile)
  ? readFileSync(hostFile, 'utf8').trim().replace(/^https?:\/\//, '').replace(/\/.*$/, '').toLowerCase() : '';
if (publicHost && !/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(publicHost)) throw new Error(`public-host.txt should contain only a hostname like hotel.example.com, not "${publicHost}"`);
if (publicHost) env.PUBLIC_HOST = publicHost;

const fresh = !existsSync(`${data}/PG_VERSION`);
if (fresh) rmSync(data, { recursive: true, force: true }); // leftovers of an interrupted first run
const db = new EmbeddedPostgres({
  databaseDir: data, user: 'postgres', password: 'postgres', port: DB_PORT, persistent: true,
  // Thai Windows would otherwise default to a non-UTF8 encoding.
  initdbFlags: ['--encoding=UTF8', '--locale=C'],
  onLog: () => {},
});

const children = [];
let stopping = false;
async function stop(code = 0) {
  if (stopping) return;
  stopping = true;
  for (const c of children) c.kill();
  await db.stop().catch(() => {});
  process.exit(code);
}
process.on('SIGINT', () => stop());
process.on('SIGTERM', () => stop());

function start(cwd, args) {
  const child = spawn(process.execPath, args, { cwd, env, stdio: ['ignore', 'inherit', 'inherit'] });
  child.on('exit', (code) => stop(code ?? 1));
  children.push(child);
}

/** Temporary public https link through Cloudflare Quick Tunnel (no account needed). */
function shareLink() {
  const exe = process.env.CLOUDFLARED || 'cloudflared';
  console.log(`Starting public link with: ${exe}`);
  const child = spawn(exe, ['tunnel', '--no-autoupdate', '--url', `http://localhost:${WEB_PORT}`], { stdio: ['ignore', 'pipe', 'pipe'] });
  let shown = false;
  const recent = [];
  const watch = (chunk) => {
    for (const line of String(chunk).split(/\r?\n/).filter(Boolean)) {
      recent.push(line); if (recent.length > 8) recent.shift();
      if (/ERR|error|failed/i.test(line) && !shown) console.log(`[cloudflared] ${line}`);
      // Quick-tunnel names are hyphenated words; error lines also mention api.trycloudflare.com.
      const link = /ERR|error|failed/i.test(line) ? null : line.match(/https:\/\/(?!api\.)[a-z0-9]+(?:-[a-z0-9]+)+\.trycloudflare\.com/);
      if (link && !shown) {
        shown = true;
        console.log(`\n******************************\n  Link for friends: ${link[0]}\n  Email:    ${EMAIL}\n  Password: ${PASSWORD}\n  Wait about 1 minute before opening it.\n  Works only while this window stays open.\n******************************\n`);
      }
    }
  };
  child.stdout.on('data', watch);
  child.stderr.on('data', watch);
  setTimeout(() => {
    if (!shown && !stopping) console.log(`\nNo public link after 45 seconds. Last messages from cloudflared:\n${recent.map((l) => '  ' + l).join('\n') || '  (none)'}\n`);
  }, 45_000).unref();
  child.on('error', (e) => console.log(`\nCould not start cloudflared (${e.code ?? e.message}), so there is no public link. Install it with:\n  winget install --id Cloudflare.cloudflared\nthen close this window and run start-windows-share.bat again. The app still works on this computer.\n`));
  child.on('exit', (code) => {
    if (stopping) return;
    console.log(`\nPublic link stopped (cloudflared exited with code ${code}). The old link no longer works.${recent.length ? '\nLast messages:\n' + recent.map((l) => '  ' + l).join('\n') : ''}\n`);
  });
  children.push(child);
}

async function waitForApi() {
  for (let i = 0; i < 100; i++) {
    try { if ((await fetch(`${env.API_URL}/health`)).ok) return; } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 300));
  }
  throw new Error('The API did not start. See the messages above.');
}

const api = async (method, path, body, headers = {}) => {
  const res = await fetch(`${env.API_URL}/api${path}`, {
    method, body: body && JSON.stringify(body),
    headers: { ...(body && { 'content-type': 'application/json' }), ...(method !== 'GET' && { 'x-csrf': '1' }), ...headers },
  });
  return { ok: res.ok, status: res.status, data: await res.json(), cookie: res.headers.get('set-cookie')?.match(/sid=[^;]+/)?.[0] };
};
const must = (r) => { if (!r.ok) throw new Error(`Setup failed: ${r.status} ${JSON.stringify(r.data)}`); return r.data; };

/** Test account with a small demo hotel. Skipped when the account already works. */
async function seed() {
  if ((await api('POST', '/auth/login', { email: EMAIL, password: PASSWORD })).ok) return;
  const registered = await api('POST', '/auth/register-hotel',
    { hotelName: 'โรงแรมทดสอบ', ownerName: 'MJ', email: EMAIL, password: PASSWORD, planCode: 'PROFESSIONAL', acceptTerms: true });
  const { hotelId } = must(registered);
  const auth = { cookie: registered.cookie, 'x-hotel-id': hotelId };
  for (const [name, baht, floor] of [['Standard', 900, 1], ['Deluxe', 1800, 2]]) {
    const type = must(await api('POST', '/room-types', { name, base_rate_satang: baht * 100, capacity: 2, amenities: ['Wi-Fi'] }, auth));
    for (const n of [1, 2, 3]) must(await api('POST', '/rooms', { room_type_id: type.id, number: `${floor}0${n}`, floor }, auth));
  }
}

try {
  console.log('Starting the database (the first time takes a minute)...');
  if (fresh) await db.initialise();
  await db.start();
  await db.createDatabase('hotel_saas').catch((e) => { if (!/already exists/.test(e.message)) throw e; });

  const run = spawnSync(process.execPath, ['--import', 'tsx', 'scripts/migrate.ts'], { cwd: backend, env, stdio: 'inherit' });
  if (run.status !== 0) throw new Error('Database setup failed');

  start(backend, ['--import', 'tsx', 'src/server.ts']);
  await waitForApi();
  await seed();
  spawnSync(process.execPath, ['--import', 'tsx', 'scripts/seed-demo.ts', EMAIL], { cwd: backend, env, stdio: 'inherit' });
  // Let the test account edit plans too.
  spawnSync(process.execPath, ['--import', 'tsx', 'scripts/make-admin.ts', EMAIL], { cwd: backend, env, stdio: 'inherit' });

  start(web, ['node_modules/vite/bin/vite.js', '--port', String(WEB_PORT), '--strictPort', ...(process.env.LAN ? ['--host', '0.0.0.0'] : []), ...(process.env.NO_OPEN ? [] : ['--open'])]);
  const lan = process.env.LAN
    ? Object.values(networkInterfaces()).flat().filter((i) => i && i.family === 'IPv4' && !i.internal).map((i) => `  Other devices: http://${i.address}:${WEB_PORT}\n`).join('')
    : '';
  if (process.env.SHARE) shareLink();
  console.log(`\n==============================\n  http://localhost:${WEB_PORT}\n  Email:    ${EMAIL}\n  Password: ${PASSWORD}\n${lan}${publicHost ? `  Public:   https://${publicHost}\n` : ''}  Keep this window open. Press Ctrl+C to stop.\n==============================\n`);
} catch (e) {
  console.error(e.message ?? e);
  await stop(1);
}
