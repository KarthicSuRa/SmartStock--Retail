#!/usr/bin/env bash
# SmartStock — deploy database migrations and Edge Functions to Supabase.
#
# Run from the repository root on a machine that can reach supabase.com:
#
#   export SUPABASE_ACCESS_TOKEN=...      # https://supabase.com/dashboard/account/tokens
#   export SUPABASE_DB_PASSWORD=...       # Project Settings → Database
#   ./scripts/deploy-supabase.sh [project-ref]
#
# Or run the "Deploy to Supabase" GitHub Actions workflow (manual trigger).
#
# Steps (each asks for confirmation before changing anything):
#   1. Link the project.
#   2. Repair migration history after the NN_ → NNNN_ renumbering
#      (history table only; no schema change).
#   3. Show pending migrations (dry run), then apply them (0820 to 0920).
#   4. Deploy all Edge Functions (verify_jwt settings from supabase/config.toml).
#   5. Print the post-deploy checklist.

set -euo pipefail

PROJECT_REF="${1:-fqnrixjostcsosolsxhe}"
SUPABASE="${SUPABASE_CLI:-npx --yes supabase@latest}"

cd "$(dirname "$0")/.."

confirm() {
  # ASSUME_YES=1 for non-interactive runs (the GitHub Actions deploy workflow).
  if [[ "${ASSUME_YES:-}" == "1" ]]; then echo "$1 [auto-yes]"; return 0; fi
  read -r -p "$1 [y/N] " reply
  [[ "$reply" =~ ^[Yy]$ ]]
}

if [[ -z "${SUPABASE_ACCESS_TOKEN:-}" ]]; then
  echo "SUPABASE_ACCESS_TOKEN is not set (or run '$SUPABASE login' first)." >&2
fi
if [[ -z "${SUPABASE_DB_PASSWORD:-}" ]]; then
  echo "SUPABASE_DB_PASSWORD is not set; the CLI will prompt for it." >&2
fi

OLD_VERSIONS="01 02 03 04 05 06 07 08 09 10 11 12 13 14 15 16 17 18 19 20 21 22 23 24 018 019 020 021 022 023 25 26 27 28 29 30 31 32 33 34 35 36 37 38 39 40 41 42 43 44 45 46 47 48 49 50 51 52 53 54 55 56 57 58 59 60 61 62 63 64 65 66 67 68 69 70 71 72 73 74 75 76 77 78 79 80 81"
NEW_VERSIONS="0010 0020 0030 0040 0050 0060 0070 0080 0090 0100 0110 0120 0130 0140 0150 0160 0170 0180 0190 0200 0210 0220 0230 0240 0241 0242 0243 0244 0245 0246 0250 0260 0270 0280 0290 0300 0310 0320 0330 0340 0350 0360 0370 0380 0390 0400 0410 0420 0430 0440 0450 0460 0470 0480 0490 0500 0510 0520 0530 0540 0550 0560 0570 0580 0590 0600 0610 0620 0630 0640 0650 0660 0670 0680 0690 0700 0710 0720 0730 0735 0740 0750 0760 0770 0780 0790 0800 0810"

echo "== 1. Linking project $PROJECT_REF"
$SUPABASE link --project-ref "$PROJECT_REF" ${SUPABASE_DB_PASSWORD:+--password "$SUPABASE_DB_PASSWORD"}

echo
echo "== 2. Migration history"
LIST="$($SUPABASE migration list 2>&1)"
echo "$LIST"
# Remote column = second '|' field of each row.
REMOTE="$(echo "$LIST" | awk -F'|' 'NF>=2 {gsub(/ /,"",$2); if ($2 ~ /^[0-9]+$/) print $2}')"

if echo "$REMOTE" | grep -qxE '0810'; then
  echo "Remote history already uses the new 4-digit versions; no repair needed."
elif echo "$REMOTE" | grep -qxE '[0-9]{2,3}'; then
  echo "Remote history uses the OLD version numbers. They will be marked reverted and"
  echo "the renumbered files 0010..0810 marked applied (history only, no SQL is run)."
  if confirm "Repair migration history?"; then
    # shellcheck disable=SC2086
    $SUPABASE migration repair --status reverted $OLD_VERSIONS
    # shellcheck disable=SC2086
    $SUPABASE migration repair --status applied $NEW_VERSIONS
  else
    echo "Aborted: db push would otherwise re-run every migration."; exit 1
  fi
elif [[ -z "$REMOTE" ]]; then
  echo "Remote history is empty (schema was applied through the SQL editor)."
  echo "Migrations 0010..0810 will be recorded as applied; only 0820 to 0920 will run."
  if confirm "Record existing migrations as applied?"; then
    # shellcheck disable=SC2086
    $SUPABASE migration repair --status applied $NEW_VERSIONS
  else
    echo "Aborted: db push would otherwise re-run every migration."; exit 1
  fi
else
  echo "Unrecognised remote history; inspect the list above and repair manually"
  echo "(see docs/DEMO_READINESS.md §3)."; exit 1
fi

echo
echo "== 3. Pending migrations (dry run)"
$SUPABASE db push --dry-run
echo
echo "Expected: only 0820_security_hardening.sql, 0830_job_scheduling.sql, 0840_planning_on_live_position.sql, 0850_rls_for_live_screens.sql, 0860_admin_hardening_and_controls.sql, 0870_sap_count_posting.sql, 0880_batches_and_explanations.sql, 0890_pos_cutoff_and_count_posting.sql, 0900_batch_sync_and_reversals.sql, 0910_purchasing_levels.sql and 0920_opening_stock.sql."
echo "0820 restricts data access immediately: users see their tenant's data only"
echo "after an admin sets app_metadata.tenant_id (docs/DEMO_READINESS.md §2)."
if confirm "Apply these migrations now?"; then
  $SUPABASE db push
else
  echo "Skipped migrations."
fi

echo
echo "== 4. Edge Functions"
if confirm "Deploy all Edge Functions to $PROJECT_REF?"; then
  $SUPABASE functions deploy --project-ref "$PROJECT_REF"
else
  echo "Skipped function deploy."
fi

echo
echo "== 5. Secrets check"
$SUPABASE secrets list --project-ref "$PROJECT_REF" || true
echo "Make sure ALLOW_MOCK_ERP is NOT set on this project, and that any secret named"
echo "in erp_configurations.auth_config.client_secret_env exists."

# A deploy can report success and keep old code: compare what is live.
SUPABASE_CLI="${SUPABASE_CLI:-supabase}" node scripts/check-deployed.mjs "$PROJECT_REF"

cat <<'EOT'

== Done. Next steps
  1. Provision users (SQL editor):
       update auth.users
       set raw_app_meta_data = coalesce(raw_app_meta_data,'{}'::jsonb)
           || jsonb_build_object('tenant_id','<tenant-uuid>','role','store_manager')
       where email = '<user email>';
     Users must sign out and back in afterwards.
  2. Review self-assigned admins:
       select email, raw_app_meta_data->>'role', raw_user_meta_data->>'role' from auth.users;
  3. Netlify: set NEXT_PUBLIC_SUPABASE_URL / NEXT_PUBLIC_SUPABASE_ANON_KEY, then
     deploy the branch (merge to the production branch, or trigger a deploy).
  4. After SAP preflight passes, enable schedules (docs/DEMO_READINESS.md §4).
EOT
