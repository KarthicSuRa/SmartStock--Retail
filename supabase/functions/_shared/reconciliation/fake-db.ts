// In-memory stand-in for the supabase-js query builder, for tests: enough for
// select/insert/update/upsert with eq/in/gt/gte/lt/lte filters, order (no-op)
// and range.
// deno-lint-ignore-file no-explicit-any

export type Row = Record<string, any>;

export function fakeDb(tables: Record<string, Row[]>) {
  let seq = 0;
  return {
    tables,
    from(table: string) {
      tables[table] ??= [];
      const filters: Array<(r: Row) => boolean> = [];
      let op: "select" | "insert" | "update" | "upsert" = "select";
      let payload: any = null;
      let conflict: string[] = [];
      let window: [number, number] | null = null;
      const run = () => {
        const rows = tables[table];
        if (op === "insert") {
          const inserted = (Array.isArray(payload) ? payload : [payload]).map((r: Row) => ({ id: `id-${++seq}`, ...r }));
          rows.push(...inserted);
          return { data: inserted, error: null };
        }
        if (op === "upsert") {
          for (const r of Array.isArray(payload) ? payload : [payload]) {
            const existing = rows.find((x) => conflict.every((k) => x[k] === r[k]));
            if (existing) Object.assign(existing, r);
            else rows.push({ ...r });
          }
          return { data: null, error: null };
        }
        let matched = rows.filter((r) => filters.every((f) => f(r)));
        if (op === "update") matched.forEach((r) => Object.assign(r, payload));
        if (window) matched = matched.slice(window[0], window[1] + 1);
        return { data: matched, error: null };
      };
      const time = (r: Row, k: string) => Date.parse(r[k]);
      const b: any = {
        select: () => b,
        insert: (p: any) => { op = "insert"; payload = p; return b; },
        update: (p: any) => { op = "update"; payload = p; return b; },
        upsert: (p: any, o?: { onConflict?: string }) => { op = "upsert"; payload = p; conflict = (o?.onConflict ?? "id").split(","); return b; },
        eq: (k: string, v: any) => { filters.push((r) => r[k] === v); return b; },
        gt: (k: string, v: any) => { filters.push((r) => time(r, k) > Date.parse(v)); return b; },
        gte: (k: string, v: any) => { filters.push((r) => time(r, k) >= Date.parse(v)); return b; },
        lt: (k: string, v: any) => { filters.push((r) => time(r, k) < Date.parse(v)); return b; },
        lte: (k: string, v: any) => { filters.push((r) => time(r, k) <= Date.parse(v)); return b; },
        in: (k: string, v: any[]) => { filters.push((r) => v.includes(r[k])); return b; },
        order: () => b,
        range: (from: number, to: number) => { window = [from, to]; return b; },
        maybeSingle: () => Promise.resolve({ data: run().data?.[0] ?? null, error: null }),
        then: (res: any, rej: any) => Promise.resolve(run()).then(res, rej),
      };
      return b;
    },
  };
}
