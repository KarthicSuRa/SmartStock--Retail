// Restores a backup into a throwaway local database and compares row counts.
//
//   node scripts/restore-test.mjs <backup-folder>
//
// Needs Docker and the Postgres image the backup pulled. Nothing outside the
// temporary container is touched, and the container is removed afterwards.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';

const dir = path.resolve(process.argv[2] ?? '');
const files = ['roles.sql', 'platform-schema.sql', 'schema.sql', 'data.sql'];
if (!process.argv[2] || !files.every((f) => fs.existsSync(path.join(dir, f)))) {
  console.error(`Give the folder that holds ${files.join(', ')}`);
  process.exit(1);
}
const docker = (args, options = {}) => execFileSync('docker', args, { encoding: 'utf8', ...options });
const image = docker(['images', '--format', '{{.Repository}}:{{.Tag}}']).split('\n')
  .filter((l) => l.startsWith('public.ecr.aws/supabase/postgres:')).sort().pop();
if (!image) { console.error('No Supabase Postgres image found; run a backup first.'); process.exit(1); }

const name = `smartstock-restore-test-${crypto.randomBytes(4).toString('hex')}`;
docker(['run', '-d', '--name', name, '-e', `POSTGRES_PASSWORD=${crypto.randomBytes(16).toString('hex')}`, image]);
let failed = false;
try {
  const psql = (args, input) => spawnSync('docker', ['exec', '-i', name, 'psql', '-U', 'supabase_admin', '-d', 'postgres', ...args],
    { encoding: 'utf8', input, maxBuffer: 64 * 1024 * 1024 });
  // On first start the image runs its setup scripts and then restarts; loading
  // before that restart fails halfway.
  for (let tries = 0; ; tries++) {
    if (tries > 150) throw new Error('the database did not start');
    const logs = spawnSync('docker', ['logs', name], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
    if (`${logs.stdout}${logs.stderr}`.includes('PostgreSQL init process complete') && psql(['-tAc', 'select 1']).status === 0) break;
    await new Promise((r) => setTimeout(r, 2000));
  }
  // The image's own auth and storage tables are older than the live ones.
  psql(['-c', 'drop schema if exists auth cascade; drop schema if exists storage cascade;']);

  for (const file of files) {
    const run = psql(['-q', '-f', '-'], fs.readFileSync(path.join(dir, file), 'utf8'));
    const errors = (run.stderr ?? '').split('\n').filter((l) => /ERROR:/.test(l));
    console.log(`${file.padEnd(20)} ${errors.length} errors`);
    for (const line of [...new Set(errors.map((e) => e.replace(/^.*ERROR:\s*/, '')))].slice(0, 8)) console.log('    ' + line.slice(0, 160));
  }

  // Rows in each COPY block of the backup, against rows now in the database.
  const expected = new Map();
  let table = null;
  for (const line of fs.readFileSync(path.join(dir, 'data.sql'), 'utf8').split(/\r?\n/)) {
    const start = line.match(/^COPY ("[^"]+"\."[^"]+") /);
    if (start) { table = start[1]; expected.set(table, 0); } else if (line === '\\.') table = null;
    else if (table) expected.set(table, expected.get(table) + 1);
  }
  const query = [...expected.keys()].map((t) => `select '${t}', count(*) from ${t}`).join(' union all ');
  const run = psql(['-tA', '-F', '|', '-c', query]);
  if (run.status !== 0) throw new Error(`counting failed: ${run.stderr.slice(0, 300)}`);
  const actual = new Map(run.stdout.trim().split('\n').map((l) => l.split('|')));
  const wrong = [...expected].filter(([t, n]) => Number(actual.get(t)) !== n);
  const rows = [...expected.values()].reduce((a, b) => a + b, 0);
  console.log(`${expected.size} tables, ${rows} rows in the backup; ${wrong.length} tables differ after restoring`);
  for (const [t, n] of wrong.slice(0, 15)) console.log(`    ${t}: backup ${n}, restored ${actual.get(t)}`);
  failed = wrong.length > 0;
} catch (error) {
  console.error(error.message);
  failed = true;
} finally {
  docker(['rm', '-f', '-v', name], { stdio: 'ignore' });
}
process.exit(failed ? 1 : 0);
