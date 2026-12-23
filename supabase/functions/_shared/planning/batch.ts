// Runs a planning job over a few claimed store × material items (0970).

export type PlanningJob = "velocity" | "forecast" | "evaluate" | "reorder";

export interface PlanningItem {
  store_id: string;
  material_id: string;
}

export interface BatchSummary {
  status: "completed";
  job: PlanningJob;
  claimed: number;
  done: number;
  failed: number;
  released: number;
  errors: string[];
}

/** The scheduler waits 30 seconds, so stop taking items well before that. */
const BUDGET_MS = 20_000;
const MAX_LIMIT = 100;

// deno-lint-ignore no-explicit-any
type Db = any;

/** `handle` throws when an item fails; it is then retried later. */
export async function runPlanningBatch(
  db: Db,
  input: { tenantId: string; job: PlanningJob; limit: unknown; budgetMs?: number },
  handle: (item: PlanningItem) => Promise<void>,
): Promise<BatchSummary> {
  const limit = Math.min(MAX_LIMIT, Math.max(1, Math.floor(Number(input.limit)) || 10));
  const { data, error } = await db.rpc("claim_planning_items", {
    p_tenant: input.tenantId,
    p_job: input.job,
    p_limit: limit,
  });
  if (error) throw new Error(`claim_planning_items failed: ${error.message}`);
  const items = (data ?? []) as PlanningItem[];

  const summary: BatchSummary = {
    status: "completed", job: input.job, claimed: items.length, done: 0, failed: 0, released: 0, errors: [],
  };
  const save = async (item: PlanningItem, values: Record<string, unknown>) => {
    const { error: saveError } = await db
      .from("planning_job_state")
      .update(values)
      .eq("tenant_id", input.tenantId)
      .eq("job", input.job)
      .eq("store_id", item.store_id)
      .eq("material_id", item.material_id);
    if (saveError) console.error(`[planning:${input.job}] state not saved: ${saveError.message}`);
  };

  const started = Date.now();
  for (const item of items) {
    if (Date.now() - started > (input.budgetMs ?? BUDGET_MS)) {
      // Not started: hand it back so the next run takes it.
      await save(item, { run_day: null, attempts: 0 });
      summary.released++;
      continue;
    }
    try {
      await handle(item);
      await save(item, { finished_at: new Date().toISOString(), last_error: null });
      summary.done++;
    } catch (err) {
      const message = (err as Error).message ?? String(err);
      await save(item, { finished_at: new Date().toISOString(), last_error: message.slice(0, 500) });
      summary.failed++;
      if (summary.errors.length < 5) summary.errors.push(message);
    }
  }
  return summary;
}
