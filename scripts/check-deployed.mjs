#!/usr/bin/env node
// Downloads the live Edge Functions and lists those that differ from this
// checkout. `supabase functions deploy` can report success and keep old code.
//   node scripts/check-deployed.mjs <project-ref> [function ...]
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';

const [ref, ...names] = process.argv.slice(2);
if (!ref) { console.error('usage: node scripts/check-deployed.mjs <project-ref> [function ...]'); process.exit(2); }
const local = join(process.cwd(), 'supabase', 'functions');
const functions = names.length ? names : readdirSync(local).filter((n) => !n.startsWith('_') && existsSync(join(local, n, 'index.ts')));
const cli = process.env.SUPABASE_CLI || 'supabase';
const files = (dir) => readdirSync(dir).flatMap((n) => (statSync(join(dir, n)).isDirectory() ? files(join(dir, n)) : [join(dir, n)]));
// A trailing "// redeploy <time>" line is added to force a stuck deploy.
const text = (f) => readFileSync(f, 'utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').replace(/(\n\/\/ redeploy \d+)+/g, '').trimEnd();

const stale = [];
for (const name of functions) {
  const work = mkdtempSync(join(tmpdir(), 'ss-deployed-'));
  try {
    execFileSync(cli, ['functions', 'download', name, '--project-ref', ref, '--use-api', '--workdir', work], { stdio: 'pipe' });
    const got = join(work, 'supabase', 'functions');
    const found = files(got);
    const differs = found.length === 0 || found.some((f) => {
      const here = join(local, relative(got, f));
      return !existsSync(here) || text(f) !== text(here);
    });
    if (differs) stale.push(name);
  } catch (error) {
    stale.push(`${name} (could not be downloaded: ${String(error.stderr || error.message).trim().slice(0, 120)})`);
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}
console.log(stale.length ? `Differs from this checkout:\n  ${stale.join('\n  ')}` : `${functions.length} function(s) match this checkout.`);
process.exit(stale.length ? 1 : 0);
