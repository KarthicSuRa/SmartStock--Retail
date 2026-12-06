// /supabase/functions/_shared/context/scope.ts
//
// Calendar events are scoped nationally, regionally or per store. Region codes
// are inconsistent across systems ("NL-NH", "NH", "Noord-Holland"), so matching
// is deliberately tolerant but deterministic.

export interface StoreScope {
  storeId: string;
  countryCode: string | null;
  regionCode: string | null;
}

export interface EventScope {
  scopeType: 'NATIONAL' | 'REGION' | 'STORE' | string;
  scopeId: string;
}

function normalise(value: string | null | undefined): string {
  return String(value ?? '').trim().toUpperCase();
}

export function regionMatches(eventRegion: string, storeRegion: string): boolean {
  const a = normalise(eventRegion);
  const b = normalise(storeRegion);
  if (!a || !b) return false;
  if (a === b) return true;
  // Accept "NL-NH" vs "NH" and vice versa without matching unrelated suffixes.
  return a.endsWith(`-${b}`) || b.endsWith(`-${a}`);
}

export function scopeMatchesStore(event: EventScope, store: StoreScope): boolean {
  if (event.scopeType === 'NATIONAL') {
    return normalise(event.scopeId) === normalise(store.countryCode);
  }
  if (event.scopeType === 'REGION') {
    return regionMatches(event.scopeId, store.regionCode ?? '');
  }
  if (event.scopeType === 'STORE') {
    return normalise(event.scopeId) === normalise(store.storeId);
  }
  return false;
}
