// Sends a CSV of past daily sales to the sales-history-import function.
//   node scripts/import-sales-history.mjs <file.csv> <store-id> <tenant-id> [--dry-run]
// Needs SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY in the environment.
import { readFileSync } from 'node:fs';

const [file, storeId, tenantId, flag] = process.argv.slice(2);
const { SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY } = process.env;
if (!file || !storeId || !tenantId || !SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) {
  console.error('Usage: node scripts/import-sales-history.mjs <file.csv> <store-id> <tenant-id> [--dry-run]');
  console.error('Set SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY.');
  process.exit(1);
}

const [header, ...lines] = readFileSync(file, 'utf8').split(/\r?\n/).filter((l) => l.trim());
const BATCH = 10000;
// Validate every batch before writing any of them.
for (const dryRun of flag === '--dry-run' ? [true] : [true, false]) {
  for (let i = 0; i < lines.length; i += BATCH) {
    const res = await fetch(`${SUPABASE_URL}/functions/v1/sales-history-import`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${SUPABASE_SERVICE_ROLE_KEY}`,
        'Content-Type': 'application/json',
        'x-tenant-id': tenantId,
      },
      body: JSON.stringify({ store_id: storeId, csv: [header, ...lines.slice(i, i + BATCH)].join('\n'), dry_run: dryRun }),
    });
    const body = await res.text();
    console.log(`rows ${i + 1}-${Math.min(i + BATCH, lines.length)}: ${res.status} ${body}`);
    if (!res.ok) process.exit(1);
  }
}
