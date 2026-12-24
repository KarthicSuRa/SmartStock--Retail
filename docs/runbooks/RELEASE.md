# Releasing

1. Open a pull request. CI checks types, tests, the build, and builds a fresh
   database from every migration to test access rules and the demo data.
2. Back up first: run the "SmartStock database backup" task (see BACKUP.md).
3. Apply migrations and deploy functions (`scripts/deploy-supabase.sh <ref>`),
   then merge. Merging republishes the website.
4. `node scripts/check-deployed.mjs <ref>` lists functions whose live code
   differs from the checkout. The deploy script runs it at the end.

## Warning emails

Add recipients under Admin → Stores, then add a Vault secret named
`smartstock_email_api_key` holding a Resend API key. Until a sending domain is
verified at Resend, mail only reaches the Resend account's own address; set
`alert_settings.sender` once the domain is verified.

## Demo data

`supabase/demo/seed.sql` creates a separate "SmartStock Demo" tenant and
`supabase/demo/remove.sql` removes it.
