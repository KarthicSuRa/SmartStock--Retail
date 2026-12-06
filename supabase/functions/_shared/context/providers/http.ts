// /supabase/functions/_shared/context/providers/http.ts

export async function fetchJson<T = unknown>(
  url: string,
  timeoutMs = 8000,
): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, {
      signal: controller.signal,
      headers: { accept: 'application/json' },
    });
    if (!response.ok) {
      throw new Error(`HTTP ${response.status} from ${new URL(url).host}`);
    }
    return await response.json() as T;
  } finally {
    clearTimeout(timer);
  }
}

export function toIsoDate(date: Date): string {
  return date.toISOString().split('T')[0];
}

export function addDays(dateStr: string, days: number): string {
  const base = new Date(`${dateStr}T00:00:00Z`).getTime();
  return new Date(base + days * 86400000).toISOString().split('T')[0];
}
