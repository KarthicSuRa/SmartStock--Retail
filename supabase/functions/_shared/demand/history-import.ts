// Parsing and validation for the historical sales import. Pure, so it can be
// tested without a database.

export interface HistoryRow {
  sku: string;
  date: string; // YYYY-MM-DD, store-local
  units_sold: number;
  units_returned: number;
}

export const MAX_ROWS = 10_000;
const MAX_ERRORS = 20;

function splitLine(line: string, delimiter: string): string[] {
  const cells: string[] = [];
  let cell = "";
  let quoted = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (quoted && line[i + 1] === '"') {
        cell += '"';
        i++;
      } else quoted = !quoted;
    } else if (ch === delimiter && !quoted) {
      cells.push(cell.trim());
      cell = "";
    } else cell += ch;
  }
  cells.push(cell.trim());
  return cells;
}

/** CSV with a header: sku,date,units_sold[,units_returned]. Comma or semicolon. */
export function parseCsv(text: string): Record<string, string>[] {
  const lines = text.replace(/^\uFEFF/, "").split(/\r?\n/).filter((l) => l.trim());
  if (!lines.length) return [];
  const delimiter = lines[0].includes(";") ? ";" : ",";
  const header = splitLine(lines[0], delimiter).map((h) => h.toLowerCase());
  return lines.slice(1).map((line) => {
    const cells = splitLine(line, delimiter);
    return Object.fromEntries(header.map((name, i) => [name, cells[i] ?? ""]));
  });
}

const isDate = (value: string) =>
  /^\d{4}-\d{2}-\d{2}$/.test(value) &&
  !Number.isNaN(Date.parse(`${value}T00:00:00Z`)) &&
  new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) === value;

const units = (value: unknown): number => {
  if (typeof value === "number") return value;
  return /^\d+(\.\d+)?$/.test(String(value ?? "").trim()) ? Number(value) : NaN;
};

/** `today` is the store's current date: only finished days can be imported. */
export function validateRows(input: unknown[], today: string): { rows: HistoryRow[]; errors: string[] } {
  const rows: HistoryRow[] = [];
  const errors: string[] = [];
  const seen = new Set<string>();
  if (!input.length) return { rows, errors: ["no rows to import"] };
  if (input.length > MAX_ROWS) return { rows, errors: [`at most ${MAX_ROWS} rows per request`] };

  input.forEach((raw, index) => {
    if (errors.length >= MAX_ERRORS) return;
    const row = (raw ?? {}) as Record<string, unknown>;
    const sku = String(row.sku ?? "").trim();
    const date = String(row.date ?? "").trim();
    const sold = units(row.units_sold);
    const returned = row.units_returned === undefined || row.units_returned === "" ? 0 : units(row.units_returned);
    const at = `row ${index + 1}`;
    if (!sku) errors.push(`${at}: sku is missing`);
    else if (!isDate(date)) errors.push(`${at}: date must be YYYY-MM-DD`);
    else if (date >= today) errors.push(`${at}: ${date} has not ended yet`);
    else if (!Number.isFinite(sold) || sold < 0) errors.push(`${at}: units_sold must be a number of 0 or more`);
    else if (!Number.isFinite(returned) || returned < 0) errors.push(`${at}: units_returned must be a number of 0 or more`);
    else if (seen.has(`${sku}\u0000${date}`)) errors.push(`${at}: ${sku} on ${date} appears twice; send one total per day`);
    else {
      seen.add(`${sku}\u0000${date}`);
      rows.push({ sku, date, units_sold: sold, units_returned: returned });
    }
  });
  return { rows, errors };
}
