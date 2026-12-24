# Database backup and restore

The Supabase Free plan makes no backups. These scripts export the database to a
computer and prove that the export can be restored.

## Make a backup

Docker must be running and the Supabase CLI signed in and linked to the project.

    node scripts/backup-database.mjs              # to ~/SmartStock-backups/<time>
    node scripts/restore-test.mjs <that folder>   # restores it and compares row counts

Run it at least weekly, and before applying a migration.

## Weekly task on Windows

`scripts/backup-weekly.ps1` does the above unattended: copy `scripts/` (the two
backup files) and `supabase/config.toml` plus `supabase/.temp/` to a folder of
their own, so switching branches cannot break the task, and point a weekly Task
Scheduler entry at the `.ps1` there. It runs only while you are signed in. A
failed run leaves "SmartStock backup FAILED.txt" on the Desktop.

**The files are sensitive.** They hold user accounts, password hashes and any
till or SAP credentials stored in the database. Keep them off GitHub and shared
drives. Keep a second copy somewhere else (an encrypted disk), because a backup
on the same computer is lost with that computer.

## What is not in the backup

| Missing | How to get it back |
|---|---|
| Edge Function code, web app, migrations | This repository |
| Edge Function secrets (`INTERNAL_SERVICE_TOKEN`, `POS_WEBHOOK_SECRET`) | Set them again with `supabase secrets set` |
| Vault secrets used by the scheduled jobs | `vault.create_secret`, see migration 0830 |
| Scheduled jobs | `select public.smartstock_enable_schedules('<tenant-uuid>');` |
| Uploaded files (none at present) | Download from Storage separately |

## Restore into a new Supabase project

Not yet rehearsed against a real new project; `restore-test.mjs` restores into a
local database only.

1. Create the project and copy its connection string.
2. Load the three files, in this order. Do not load `platform-schema.sql`: a new
   project already has those tables.

       psql "$DB_URL" -f roles.sql
       psql "$DB_URL" -f schema.sql
       psql "$DB_URL" -f data.sql

3. Restore the items in the table above.
4. Deploy the Edge Functions and point the web app at the new project URL and
   keys. Users have to sign in again.
