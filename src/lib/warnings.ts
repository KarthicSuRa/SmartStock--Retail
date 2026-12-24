// Text for the warning banner, including one when the checking itself has stopped.

const WATCHERS = ['system_admin', 'tenant_admin', 'admin', 'integration_admin'];
const STALE_MS = 20 * 60_000;

export function warningLines(
  warnings: { message: string }[],
  checkedAt: string | null,
  role: string,
  now = Date.now(),
): string[] {
  const lines = warnings.map((w) => w.message);
  if (checkedAt && WATCHERS.includes(role) && now - Date.parse(checkedAt) > STALE_MS) {
    lines.unshift(`Background checks have not run since ${new Date(checkedAt).toLocaleString()}. Scheduled work may have stopped.`);
  }
  return lines;
}
