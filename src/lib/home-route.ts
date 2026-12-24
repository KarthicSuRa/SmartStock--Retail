/** Where a signed-in person starts, by the role an administrator gave them. */
export function homeRoute(role: string | null | undefined): string {
  if (role === 'floor_staff' || role === 'floor_worker') return '/floor';
  if (role === 'integration_admin') return '/admin/integrations';
  return '/dashboard';
}
