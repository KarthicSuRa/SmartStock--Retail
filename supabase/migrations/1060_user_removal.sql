-- =============================================================================
-- Migration 1060: a person who has done work can still be removed
-- =============================================================================
-- Deleting a sign-in failed as soon as the person had recorded a count, a task
-- or an approval. The record stays; only its link to the person is cleared.
DO $$
DECLARE
    f record;
BEGIN
    FOR f IN
        SELECT c.conrelid::regclass AS tbl, c.conname, a.attname, a.attnotnull
          FROM pg_constraint c
          JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = c.conkey[1]
         WHERE c.contype = 'f' AND c.confrelid = 'auth.users'::regclass AND c.confdeltype IN ('a', 'r')
           AND c.connamespace = 'public'::regnamespace AND cardinality(c.conkey) = 1
    LOOP
        -- A row that cannot exist without its user (a sign-in session) goes with them.
        EXECUTE format('ALTER TABLE %s DROP CONSTRAINT %I, ADD CONSTRAINT %I FOREIGN KEY (%I) REFERENCES auth.users(id) ON DELETE %s',
                       f.tbl, f.conname, f.conname, f.attname, CASE WHEN f.attnotnull THEN 'CASCADE' ELSE 'SET NULL' END);
    END LOOP;
END $$;
