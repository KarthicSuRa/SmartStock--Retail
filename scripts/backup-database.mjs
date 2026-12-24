// Exports the linked Supabase database to a folder on this computer.
//
//   node scripts/backup-database.mjs [destination-folder]
//
// Needs the Supabase CLI (linked project, signed in) and Docker running.
// The files contain user accounts, password hashes and connection secrets:
// keep them private and never commit them. See docs/runbooks/BACKUP.md.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const local = path.join(os.homedir(), '.local', 'bin', process.platform === 'win32' ? 'supabase.exe' : 'supabase');
const cli = process.env.SUPABASE_CLI || (fs.existsSync(local) ? local : 'supabase');

const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');
const root = path.resolve(process.argv[2] || path.join(os.homedir(), 'SmartStock-backups'));
if (root === repo || root.startsWith(repo + path.sep)) {
  console.error('Choose a folder outside the repository: a backup must never be committed.');
  process.exit(1);
}
const dir = path.join(root, stamp);
fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
// Keeps the files out of any git repository the folder happens to sit in.
fs.writeFileSync(path.join(root, '.gitignore'), '*\n');

const parts = [
  ['roles.sql', ['--role-only']],
  ['schema.sql', []],
  ['data.sql', ['--data-only', '--use-copy']],
  // Only used by restore-test.mjs: a real Supabase project already has these.
  ['platform-schema.sql', ['--schema', 'auth,storage']],
];
for (const [file, flags] of parts) {
  const target = path.join(dir, file);
  try {
    execFileSync(cli, ['db', 'dump', '--linked', '-f', target, ...flags], { cwd: repo, stdio: ['ignore', 'ignore', 'pipe'] });
  } catch (error) {
    console.error(`${file} failed:\n${error.stderr?.toString().slice(-800) ?? error.message}`);
    process.exit(1);
  }
  const size = fs.statSync(target).size;
  if (!size) { console.error(`${file} is empty`); process.exit(1); }
  console.log(`${file.padEnd(20)} ${(size / 1024).toFixed(0)} KB`);
}
console.log(`Backup written to ${dir}`);
