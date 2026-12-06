// /supabase/functions/_shared/context/providers/http.ts
//
// Provider HTTP helper with bounded retries. Weather/calendar ingestion is
// best-effort but a single transient 429/5xx or timeout should not drop a whole
// store's signal. Retries are capped and use exponential backoff; permanent
// failures (4xx other than 408/425/429) fail immediately.

export interface FetchJsonOptions {
  timeoutMs?: number;
  /** Number of retries AFTER the first attempt. */
  retries?: number;
  retryBaseMs?: number;
}

const RETRYABLE_STATUS = new Set([408, 425, 429, 500, 502, 503, 504]);

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isAbort(error: unknown): boolean {
  return (error as { name?: string } | null)?.name === 'AbortError';
}

function isNetworkError(error: unknown): boolean {
  return error instanceof TypeError;
}

export async function fetchJson<T = unknown>(
  url: string,
  timeoutOrOptions: number | FetchJsonOptions = 8000,
): Promise<T> {
  const options: FetchJsonOptions = typeof timeoutOrOptions === 'number'
    ? { timeoutMs: timeoutOrOptions }
    : timeoutOrOptions;

  const timeoutMs = options.timeoutMs ?? 8000;
  const retries = Math.max(0, Math.floor(options.retries ?? 2));
  const retryBaseMs = Math.max(0, Math.floor(options.retryBaseMs ?? 250));

  let lastError: unknown = null;

  for (let attempt = 0; attempt <= retries; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const response = await fetch(url, {
        signal: controller.signal,
        headers: { accept: 'application/json' },
      });

      if (!response.ok) {
        const error = new Error(`HTTP ${response.status} from ${new URL(url).host}`);
        if (RETRYABLE_STATUS.has(response.status) && attempt < retries) {
          lastError = error;
          await sleep(retryBaseMs * 2 ** attempt);
          continue;
        }
        throw error;
      }

      return await response.json() as T;
    } catch (error) {
      const retryable = isAbort(error) || isNetworkError(error);
      if (retryable && attempt < retries) {
        lastError = error;
        await sleep(retryBaseMs * 2 ** attempt);
        continue;
      }
      throw error;
    } finally {
      clearTimeout(timer);
    }
  }

  throw lastError ?? new Error('fetch failed');
}

export function toIsoDate(date: Date): string {
  return date.toISOString().split('T')[0];
}

export function addDays(dateStr: string, days: number): string {
  const base = new Date(`${dateStr}T00:00:00Z`).getTime();
  return new Date(base + days * 86400000).toISOString().split('T')[0];
}
