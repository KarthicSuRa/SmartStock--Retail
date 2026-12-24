-- =============================================================================
-- Migration 1020: a submitted count cannot be changed before approval
-- =============================================================================
-- The floor app used to work out the difference itself and write it onto the
-- case, so any signed-in user could rewrite what a manager was about to approve.
--   * submit_task_count() records a task count; the database works out the
--     difference.
--   * Signed-in users can no longer edit a case's figures or a task's result.
--   * While a count waits for approval, another count of that item is refused
--     and only a manager or planner can close the case.
--   * physical_counts.client_ref makes a replayed offline count harmless.

ALTER TABLE public.physical_counts ADD COLUMN IF NOT EXISTS client_ref text;
CREATE UNIQUE INDEX IF NOT EXISTS physical_counts_client_ref
    ON public.physical_counts (tenant_id, client_ref);

CREATE OR REPLACE FUNCTION public.count_awaiting_approval(p_tenant uuid, p_store uuid, p_material uuid)
RETURNS boolean LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public AS $$
    SELECT EXISTS (
        SELECT 1 FROM operational_cases
         WHERE tenant_id = p_tenant AND location_id = p_store AND material_id = p_material
           AND status = 'AWAITING_APPROVAL'
           AND recommended_action ->> 'action' = 'APPROVE_COUNT_ADJUSTMENT');
$$;
REVOKE ALL ON FUNCTION public.count_awaiting_approval(uuid, uuid, uuid) FROM PUBLIC, anon, authenticated;

-- Runs before trg_physical_count_expected (triggers fire in name order).
CREATE OR REPLACE FUNCTION public.refuse_second_count()
RETURNS trigger LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
    IF public.count_awaiting_approval(NEW.tenant_id, NEW.store_id, NEW.material_id) THEN
        RAISE EXCEPTION 'A count for this item is already waiting for approval. A manager has to approve or reject it first.'
            USING ERRCODE = 'P0001';
    END IF;
    RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS trg_physical_count_0_lock ON public.physical_counts;
CREATE TRIGGER trg_physical_count_0_lock BEFORE INSERT ON public.physical_counts
    FOR EACH ROW EXECUTE FUNCTION public.refuse_second_count();

-- The guards below look at current_user: it is 'authenticated' for a direct
-- request and the function owner inside SECURITY DEFINER functions.
CREATE OR REPLACE FUNCTION public.guard_case_content()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF current_user NOT IN ('authenticated', 'anon') THEN RETURN NEW; END IF;
    IF (NEW.tenant_id, NEW.location_id, NEW.material_id, NEW.sku, NEW.case_type, NEW.financial_exposure, NEW.recommended_action)
       IS DISTINCT FROM
       (OLD.tenant_id, OLD.location_id, OLD.material_id, OLD.sku, OLD.case_type, OLD.financial_exposure, OLD.recommended_action) THEN
        RAISE EXCEPTION 'the figures on a case cannot be edited' USING ERRCODE = '42501';
    END IF;
    IF NEW.status IS DISTINCT FROM OLD.status THEN
        IF NEW.status = 'AWAITING_APPROVAL' THEN
            RAISE EXCEPTION 'submit a count to send a case for approval' USING ERRCODE = '42501';
        END IF;
        IF OLD.status = 'AWAITING_APPROVAL' AND NOT public.is_planner() THEN
            RAISE EXCEPTION 'this case is waiting for a manager''s approval' USING ERRCODE = '42501';
        END IF;
    END IF;
    RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS trg_guard_case_content ON public.operational_cases;
CREATE TRIGGER trg_guard_case_content BEFORE UPDATE ON public.operational_cases
    FOR EACH ROW EXECUTE FUNCTION public.guard_case_content();

CREATE OR REPLACE FUNCTION public.guard_count_task()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF current_user NOT IN ('authenticated', 'anon') THEN
        RETURN CASE WHEN TG_OP = 'DELETE' THEN OLD ELSE NEW END;
    END IF;
    IF TG_OP = 'DELETE' THEN
        RAISE EXCEPTION 'tasks cannot be deleted' USING ERRCODE = '42501';
    END IF;
    IF TG_OP = 'INSERT' THEN
        IF NEW.worker_result IS NOT NULL OR NEW.status NOT IN ('OPEN', 'ASSIGNED') THEN
            RAISE EXCEPTION 'a new task cannot already have a result' USING ERRCODE = '42501';
        END IF;
        RETURN NEW;
    END IF;
    IF OLD.status NOT IN ('OPEN', 'ASSIGNED', 'IN_PROGRESS')
       OR NEW.status NOT IN ('OPEN', 'ASSIGNED', 'IN_PROGRESS', 'CANCELLED')
       OR (NEW.tenant_id, NEW.operational_case_id, NEW.task_type, NEW.location_id, NEW.task_data, NEW.worker_result)
          IS DISTINCT FROM
          (OLD.tenant_id, OLD.operational_case_id, OLD.task_type, OLD.location_id, OLD.task_data, OLD.worker_result) THEN
        RAISE EXCEPTION 'a count is recorded by submitting it, and cannot be edited' USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS trg_guard_count_task ON public.workflow_tasks;
CREATE TRIGGER trg_guard_count_task BEFORE INSERT OR UPDATE OR DELETE ON public.workflow_tasks
    FOR EACH ROW EXECUTE FUNCTION public.guard_count_task();

-- A floor count for a CYCLE_COUNT task. A count equal to SmartStock's figure
-- closes the task and case; a difference waits for a manager; a partial count
-- is recorded and leaves the case open for a full recount.
CREATE OR REPLACE FUNCTION public.submit_task_count(p_task_id uuid, p_counted numeric, p_outcome text DEFAULT 'COUNTED')
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
    v_task workflow_tasks%ROWTYPE;
    v_case operational_cases%ROWTYPE;
    v_material uuid;
    v_expected numeric;
    v_delta numeric;
    v_partial boolean := p_outcome = 'PARTIAL';
    v_approval boolean;
    v_now timestamptz := now();
    v_result jsonb;
BEGIN
    IF auth.uid() IS NULL OR public.is_read_only() THEN
        RAISE EXCEPTION 'your account cannot record counts' USING ERRCODE = '42501';
    END IF;
    IF p_counted IS NULL OR p_counted < 0 THEN
        RAISE EXCEPTION 'the counted quantity must be zero or more' USING ERRCODE = '22023';
    END IF;

    SELECT * INTO v_task FROM workflow_tasks
     WHERE id = p_task_id AND tenant_id::text = public.current_tenant_id() AND task_type = 'CYCLE_COUNT'
       FOR UPDATE;
    IF v_task.id IS NULL OR NOT public.can_access_store(v_task.location_id) THEN
        RAISE EXCEPTION 'task not found' USING ERRCODE = '42501';
    END IF;
    IF v_task.status NOT IN ('OPEN', 'ASSIGNED', 'IN_PROGRESS') THEN
        RAISE EXCEPTION 'This task was already completed or cancelled.' USING ERRCODE = 'P0001';
    END IF;

    IF v_task.operational_case_id IS NOT NULL THEN
        SELECT * INTO v_case FROM operational_cases
         WHERE id = v_task.operational_case_id AND tenant_id = v_task.tenant_id AND location_id = v_task.location_id
           FOR UPDATE;
    END IF;
    -- The case names the item; the task's own note is used only without one.
    v_material := COALESCE(v_case.material_id, nullif(v_task.task_data ->> 'material_id', '')::uuid);
    IF v_material IS NOT NULL THEN
        IF public.count_awaiting_approval(v_task.tenant_id, v_task.location_id, v_material) THEN
            RAISE EXCEPTION 'A count for this item is already waiting for approval. A manager has to approve or reject it first.'
                USING ERRCODE = 'P0001';
        END IF;
        SELECT estimated_on_hand INTO v_expected FROM inventory_position
         WHERE tenant_id = v_task.tenant_id AND location_id = v_task.location_id AND material_id = v_material;
        v_expected := COALESCE(v_expected, 0);
    END IF;
    v_delta := round(p_counted - v_expected, 4);
    v_approval := NOT v_partial AND v_delta <> 0
        AND v_case.id IS NOT NULL AND v_case.status IN ('OPEN', 'ASSIGNED', 'IN_PROGRESS');
    v_approval := COALESCE(v_approval, false);

    v_result := jsonb_build_object('counted_qty', p_counted, 'expected_at_count', v_expected, 'difference', v_delta,
        'outcome', p_outcome, 'counted_by', auth.uid(), 'counted_at', v_now);
    UPDATE workflow_tasks
       SET status = CASE WHEN v_approval THEN 'AWAITING_APPROVAL' ELSE 'RESOLVED' END,
           resolved_at = CASE WHEN v_approval THEN NULL ELSE v_now END,
           updated_at = v_now,
           worker_result = v_result
     WHERE id = v_task.id;

    IF v_case.id IS NOT NULL AND v_case.status IN ('OPEN', 'ASSIGNED', 'IN_PROGRESS') THEN
        IF v_partial THEN
            UPDATE operational_cases
               SET status = 'OPEN', updated_at = v_now,
                   recommended_action = COALESCE(recommended_action, '{}'::jsonb) || jsonb_build_object(
                       'action', 'RECOUNT_REQUIRED',
                       'reason', format('A partial count found %s (not every location was reached). Count the whole store again before anything is adjusted.', trim_scale(p_counted)),
                       'partial_count', v_result || jsonb_build_object('count_task_id', v_task.id))
             WHERE id = v_case.id;
        ELSIF v_approval THEN
            UPDATE operational_cases
               SET status = 'AWAITING_APPROVAL', updated_at = v_now,
                   recommended_action = COALESCE(recommended_action, '{}'::jsonb) || jsonb_build_object(
                       'action', 'APPROVE_COUNT_ADJUSTMENT',
                       'reason', format('Floor count found %s; SmartStock expected %s. Approve to adjust by %s%s.',
                                        trim_scale(p_counted), trim_scale(v_expected),
                                        CASE WHEN v_delta > 0 THEN '+' ELSE '' END, trim_scale(v_delta)),
                       'counted_qty', p_counted, 'expected_at_count', v_expected, 'variance_delta', v_delta,
                       'count_task_id', v_task.id, 'counted_by', auth.uid(), 'counted_at', v_now)
             WHERE id = v_case.id;
        ELSE
            UPDATE operational_cases
               SET status = 'RESOLVED', resolved_at = v_now, updated_at = v_now,
                   resolution = jsonb_build_object(
                       'outcome', CASE WHEN v_delta = 0 THEN 'COUNT_MATCHED' ELSE 'COUNT_RECORDED' END,
                       'counted_qty', p_counted, 'expected_at_count', v_expected,
                       'counted_by', auth.uid(), 'inventory_adjusted', false)
             WHERE id = v_case.id;
        END IF;
    END IF;

    RETURN jsonb_build_object('delta', v_delta, 'needs_approval', v_approval);
END $$;
REVOKE ALL ON FUNCTION public.submit_task_count(uuid, numeric, text) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.submit_task_count(uuid, numeric, text) TO authenticated;
