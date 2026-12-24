'use client';

// /src/app/(desktop)/layout.tsx
// SmartStock Experience — Enterprise Shell with Fully Responsive Mobile & Desktop Layout

import React, { useState, useEffect, useRef } from 'react';
import Link from 'next/link';
import { usePathname, useRouter } from 'next/navigation';
import { useStoreContext } from '@/hooks/useStoreContext';
import { useNavItems } from '@/hooks/useNavItems';
import { ToastProvider } from '@/hooks/useToast';
import { AuthGate } from '@/components/domain/AuthGate';
import { PageGuard } from '@/components/domain/PageGuard';
import { SystemWarnings } from '@/components/domain/SystemWarnings';
import { SimulatedDataBanner } from '@/components/domain/SimulatedDataBanner';
import { StoreSelector } from '@/components/domain/StoreSelector';
import { SearchModal } from '@/components/ui/SearchModal';
import { supabase } from '@/lib/supabase';
import { useI18n, LANGUAGES, LangCode } from '@/lib/i18n';
import { ROLES } from '@/lib/roles';
import { setActivityActor, logActivity } from '@/lib/activity-log';
import { fetchOpenCases, sortCases, CASE_TYPE_LABEL, humanize } from '@/lib/live';
import { formatAgo } from '@/lib/operations';
import {
  Search,
  Bell,
  SlidersHorizontal,
  LogOut,
  Menu,
  X,
  ChevronRight,
  Check,
  Globe2
} from 'lucide-react';

export default function DesktopLayout({ children }: { children: React.ReactNode }) {
  const pathname = usePathname();
  const router = useRouter();
  const { role, setRole, density, setDensity, tenantId, activeStoreId, verifiedRole, availableStores } = useStoreContext();
  // Previewing another role's screens is an admin tool. Everyone else sees
  // their own role only; the server enforces permissions either way.
  const canPreviewRoles = verifiedRole === 'system_admin' || verifiedRole === 'tenant_admin' || verifiedRole === 'admin';
  const navItems = useNavItems(role);
  const { t, lang, setLang } = useI18n();

  // Every audit / transaction log entry carries the signed-in user and active role
  useEffect(() => {
    let cancelled = false;
    supabase.auth.getUser().then(({ data }) => {
      if (cancelled) return;
      const u = data?.user;
      const name = (u?.user_metadata?.full_name as string | undefined) || u?.email || 'Unknown user';
      setCurrentUser({ name, email: u?.email ?? '' });
      setActivityActor(name, role);
    });
    return () => { cancelled = true; };
  }, [role]);

  const changeRole = (next: string) => {
    if (next === role || !canPreviewRoles) return;
    logActivity({ module: 'auth', action: 'Role view switched', entity: `${role} → ${next}`, status: 'success', role: next });
    setRole(next);
  };

  const [currentUser, setCurrentUser] = useState<{ name: string; email: string }>({ name: '', email: '' });
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const [notificationsOpen, setNotificationsOpen] = useState(false);
  const [profileOpen, setProfileOpen] = useState(false);

  const notifRef = useRef<HTMLDivElement>(null);
  const profileRef = useRef<HTMLDivElement>(null);

  // Close mobile drawer on route change
  useEffect(() => {
    setMobileNavOpen(false);
  }, [pathname]);

  // Close dropdowns on outside click
  useEffect(() => {
    const handleClickOutside = (event: MouseEvent) => {
      if (notifRef.current && !notifRef.current.contains(event.target as Node)) {
        setNotificationsOpen(false);
      }
      if (profileRef.current && !profileRef.current.contains(event.target as Node)) {
        setProfileOpen(false);
      }
    };
    document.addEventListener('mousedown', handleClickOutside);
    return () => document.removeEventListener('mousedown', handleClickOutside);
  }, []);

  // Cmd+K global shortcut
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key === 'k') {
        e.preventDefault();
        setSearchOpen((prev) => !prev);
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, []);

  // Live alerts: the most urgent open cases for the active store.
  const [notifications, setNotifications] = useState<
    { id: string; title: string; description: string; time: string; type: 'critical' | 'warning' | 'healthy'; href: string }[]
  >([]);
  useEffect(() => {
    if (!tenantId || !activeStoreId) { setNotifications([]); return; }
    let cancelled = false;
    const load = async () => {
      try {
        const cases = sortCases(await fetchOpenCases(activeStoreId)).slice(0, 8);
        if (cancelled) return;
        setNotifications(cases.map((c) => ({
          id: c.id,
          title: `${CASE_TYPE_LABEL[c.case_type] ?? humanize(c.case_type)}${c.sku ? ` · ${c.sku}` : ''}`,
          description: String(c.recommended_action?.reason ?? c.recommended_action?.action ?? humanize(c.status)).replace(/_/g, ' '),
          time: formatAgo(c.detected_at),
          type: c.severity === 'CRITICAL' ? 'critical' : c.severity === 'HIGH' ? 'warning' : 'healthy',
          href: '/actions',
        })));
      } catch {
        if (!cancelled) setNotifications([]);
      }
    };
    load();
    const timer = window.setInterval(load, 60_000);
    return () => { cancelled = true; window.clearInterval(timer); };
  }, [tenantId, activeStoreId]);

  const handleSignOut = async () => {
    try {
      await supabase.auth.signOut();
    } catch {
      // ignore
    }
    router.push('/login');
  };

  const renderNavLinks = (onItemClick?: () => void) => (
    <nav className="space-y-0.5 pt-1">
      {navItems.map(({ label, href, icon: Icon, badge, badgeType, startsGroup }) => {
        const active = pathname === href || (href !== '/home' && href !== '/' && pathname.startsWith(href));

        return (
          <React.Fragment key={href}>
          {startsGroup && <hr className="!my-2 mx-3 border-[#EAECF0]" />}
          <Link
            href={href}
            onClick={onItemClick}
            aria-current={active ? 'page' : undefined}
            className={`flex items-center justify-between px-3 py-2 rounded-md text-xs font-medium transition-colors ${
              active
                ? 'bg-[#E8F4F3] text-[#14706B] font-semibold'
                : 'text-[#475467] hover:bg-[#F9FAFB] hover:text-[#101828]'
            }`}
          >
            <div className="flex items-center gap-2.5 min-w-0">
              <Icon className={`w-4 h-4 shrink-0 ${active ? 'text-[#14706B]' : 'text-[#667085]'}`} />
              <span className="truncate">{t(label)}</span>
            </div>

            {badge && (
              <span
                className={`text-2xs font-mono px-1.5 py-0.2 rounded font-bold shrink-0 ${
                  badgeType === 'critical'
                    ? 'bg-[#FEF3F2] text-[#D92D20] border border-[#FECDCA]'
                    : badgeType === 'healthy'
                    ? 'bg-emerald-50 text-emerald-700 border border-emerald-200'
                    : 'bg-[#F2F4F7] text-[#475467]'
                }`}
              >
                {badge}
              </span>
            )}
          </Link>
          </React.Fragment>
        );
      })}
    </nav>
  );

  return (
    <AuthGate>
    <ToastProvider>
      <div className="flex h-screen w-screen overflow-hidden bg-[#F7F8FA] text-[#101828] font-sans antialiased">
        
        {/* ── DESKTOP PERSISTENT SIDEBAR (Hidden on mobile & tablet < md) ── */}
        <aside className="hidden md:flex w-60 flex-shrink-0 bg-white border-r border-[#E4E7EC] flex-col justify-between p-3.5 h-full z-20 select-none">
          <div className="space-y-4">
            {/* Wordmark Header */}
            <Link href="/" className="px-2.5 py-1 flex items-center justify-between group">
              <div className="flex items-center gap-2">
                <div className="w-7 h-7 rounded-lg bg-[#14706B] flex items-center justify-center text-white font-black text-xs ">
                  SS
                </div>
                <div>
                  <span className="text-sm font-bold tracking-tight text-[#101828] group-hover:text-[#14706B] transition-colors">
                    SmartStock
                  </span>
                  <span className="text-2xs block text-[#667085] font-mono ">LiveRetail PRO</span>
                </div>
              </div>
            </Link>

            <div className="overflow-y-auto max-h-[calc(100vh-230px)]">
              {renderNavLinks()}
            </div>
          </div>

          {/* Role Switcher */}
          <div className="p-2.5 rounded-xl bg-[#F9FAFB] border border-[#EAECF0] space-y-2 text-2xs">
            <div className="flex items-center justify-between text-[#667085]">
              <span className="font-semibold">{t('Role View')}</span>
              <select
                value={role}
                onChange={(e) => changeRole(e.target.value)}
                className="bg-white border border-[#D0D5DD] text-2xs font-bold rounded px-1.5 py-0.5 text-[#101828] cursor-pointer"
              >
                {ROLES.filter((r) => canPreviewRoles || r.key === role).map((r) => (
                  <option key={r.key} value={r.key}>{r.label}</option>
                ))}
              </select>
            </div>
            <div className="flex items-center justify-between text-[#667085] text-2xs font-mono">
              <span>Tenant</span>
              <span>{tenantId ? `${availableStores.length} store${availableStores.length === 1 ? '' : 's'}` : '(tenant not set)'}</span>
            </div>
          </div>
        </aside>

        {/* ── MOBILE SLIDE-OUT DRAWER OVERLAY ── */}
        {mobileNavOpen && (
          <div className="fixed inset-0 z-50 flex md:hidden animate-in fade-in duration-150">
            {/* Backdrop */}
            <div
              className="fixed inset-0 bg-black/60 backdrop-blur-xs"
              onClick={() => setMobileNavOpen(false)}
            />

            {/* Slide-out Menu Panel */}
            <div className="relative flex-1 flex flex-col max-w-xs w-full bg-white h-full z-50 shadow-2xl p-4 justify-between animate-in slide-in-from-left duration-200">
              <div className="space-y-4">
                <div className="flex items-center justify-between pb-3 border-b border-[#EAECF0]">
                  <Link href="/" onClick={() => setMobileNavOpen(false)} className="flex items-center gap-2">
                    <div className="w-7 h-7 rounded-lg bg-[#14706B] flex items-center justify-center text-white font-black text-xs">
                      SS
                    </div>
                    <span className="text-sm font-bold text-[#101828]">SmartStock</span>
                  </Link>
                  <button
                    onClick={() => setMobileNavOpen(false)}
                    className="p-1.5 rounded-lg text-slate-500 hover:text-slate-600 hover:bg-slate-100"
                  >
                    <X className="w-5 h-5" />
                  </button>
                </div>

                <div className="overflow-y-auto max-h-[calc(100vh-200px)]">
                  {renderNavLinks(() => setMobileNavOpen(false))}
                </div>
              </div>

              {/* Mobile Role Switcher */}
              <div className="p-3 rounded-xl bg-[#F9FAFB] border border-[#EAECF0] space-y-2 text-xs">
                <div className="flex items-center justify-between">
                  <span className="font-semibold text-slate-600">Active Role</span>
                  <select
                    value={role}
                    onChange={(e) => changeRole(e.target.value)}
                    className="bg-white border border-[#D0D5DD] text-xs font-bold rounded px-2 py-1 text-[#101828]"
                  >
                {ROLES.filter((r) => canPreviewRoles || r.key === role).map((r) => (
                  <option key={r.key} value={r.key}>{r.label}</option>
                ))}
                  </select>
                </div>
                <button
                  onClick={handleSignOut}
                  className="w-full py-2 bg-rose-50 text-rose-700 font-bold rounded-lg text-xs flex items-center justify-center gap-2 mt-1"
                >
                  <LogOut className="w-3.5 h-3.5" />
                  <span>{t('Sign Out')}</span>
                </button>
              </div>
            </div>
          </div>
        )}

        {/* ── MAIN CONTENT AREA ── */}
        <div className="flex-1 flex flex-col overflow-hidden bg-[#F7F8FA]">
          {/* Top Header Bar */}
          <header className="h-14 bg-white border-b border-[#E4E7EC] px-2 sm:px-6 flex items-center justify-between gap-2 flex-shrink-0 z-30">
            <div className="flex min-w-0 items-center gap-1 sm:gap-4">
              {/* Mobile Hamburger Button */}
              <button
                onClick={() => setMobileNavOpen(true)}
                className="md:hidden p-2 rounded-lg text-[#475467] hover:text-[#101828] hover:bg-[#F2F4F7] transition-colors"
                aria-label="Open Navigation Menu"
              >
                <Menu className="w-5 h-5" />
              </button>

              <div className="min-w-0 max-w-[140px] sm:max-w-none [&_select]:max-w-full [&_select]:truncate [&>div]:max-w-full">
                <StoreSelector />
              </div>

              {/* Global Cmd+K Search Bar */}
              <button
                onClick={() => setSearchOpen(true)}
                aria-label={t('Search')}
                className="flex shrink-0 items-center justify-center gap-1.5 sm:gap-2 px-2.5 sm:px-3 py-1.5 rounded-lg bg-[#F9FAFB] hover:bg-[#F2F4F7] border border-[#D0D5DD] text-xs text-[#667085] transition-colors"
              >
                <Search className="w-3.5 h-3.5 text-[#667085]" />
                <span className="hidden md:inline">Search SKU, actions, docs...</span>
                <kbd className="hidden sm:inline text-2xs font-mono px-1 py-0.5 rounded bg-white border border-[#D0D5DD] text-[#475467]">
                  ⌘K
                </kbd>
              </button>
            </div>

            {/* Header Right Action Items */}
            <div className="flex shrink-0 items-center gap-0.5 sm:gap-3">
              
              {/* Language Switcher */}
              <label className="relative flex items-center gap-1 text-[#667085]" title={t('Language')}>
                <Globe2 className="hidden sm:block w-4 h-4" />
                <select
                  value={lang}
                  onChange={(e) => setLang(e.target.value as LangCode)}
                  aria-label={t('Language')}
                  className="bg-transparent text-2xs font-semibold text-[#344054] cursor-pointer max-w-[72px] sm:max-w-none"
                >
                  {LANGUAGES.map((l) => (
                    <option key={l.code} value={l.code}>{l.native}</option>
                  ))}
                </select>
              </label>

              {/* Density Mode Toggle (Hidden on mobile) */}
              <button
                onClick={() => setDensity(density === 'compact' ? 'comfortable' : 'compact')}
                className="hidden sm:block p-2 rounded-lg text-[#667085] hover:text-[#101828] hover:bg-[#F2F4F7] transition-all relative group"
                title={`Toggle table row density (Currently: ${density})`}
              >
                <SlidersHorizontal className="w-4 h-4" />
                <span className="sr-only">Toggle Density</span>
              </button>

              {/* Notification Alerts Dropdown */}
              <div className="relative" ref={notifRef}>
                <button
                  onClick={() => setNotificationsOpen(!notificationsOpen)}
                  className={`p-2 rounded-lg transition-all relative ${
                    notificationsOpen ? 'bg-[#E8F4F3] text-[#14706B]' : 'text-[#667085] hover:text-[#101828] hover:bg-[#F2F4F7]'
                  }`}
                  aria-label="Alerts"
                >
                  <Bell className="w-4 h-4" />
                  {notifications.length > 0 && (
                    <span className="absolute top-1.5 right-1.5 w-2 h-2 rounded-full bg-[#D92D20] ring-2 ring-white" />
                  )}
                </button>

                {/* Notifications Popover */}
                {notificationsOpen && (
                  <div className="absolute right-0 mt-2 w-72 sm:w-96 bg-white rounded-xl shadow-2xl border border-[#E4E7EC] overflow-hidden z-50 animate-in fade-in zoom-in-95 duration-100">
                    <div className="p-3 bg-slate-50 border-b border-[#EAECF0] flex items-center justify-between">
                      <div className="flex items-center gap-1.5 font-bold text-xs text-[#101828]">
                        <Bell className="w-3.5 h-3.5 text-[#14706B]" />
                        <span>Live Operational Alerts ({notifications.length})</span>
                      </div>
                      <button
                        onClick={() => setNotifications([])}
                        className="text-2xs text-[#14706B] hover:underline font-semibold"
                      >
                        Clear all
                      </button>
                    </div>

                    <div className="divide-y divide-[#EAECF0] max-h-72 overflow-y-auto">
                      {notifications.length === 0 ? (
                        <div className="p-6 text-center text-xs text-[#667085]">
                          <Check className="w-5 h-5 text-emerald-500 mx-auto mb-1" />
                          <span>All operational alerts resolved</span>
                        </div>
                      ) : (
                        notifications.map((n) => (
                          <Link
                            key={n.id}
                            href={n.href}
                            onClick={() => setNotificationsOpen(false)}
                            className="p-3 hover:bg-[#F9FAFB] block transition-colors space-y-0.5"
                          >
                            <div className="flex items-center justify-between">
                              <span className="font-bold text-xs text-[#101828] flex items-center gap-1.5">
                                <span
                                  className={`w-1.5 h-1.5 rounded-full ${
                                    n.type === 'critical' ? 'bg-[#D92D20]' : n.type === 'warning' ? 'bg-amber-500' : 'bg-emerald-500'
                                  }`}
                                />
                                {n.title}
                              </span>
                              <span className="text-2xs text-[#667085] font-mono">{n.time}</span>
                            </div>
                            <p className="text-2xs text-[#475467] leading-relaxed line-clamp-2">{n.description}</p>
                          </Link>
                        ))
                      )}
                    </div>

                    <div className="p-2.5 bg-slate-50 border-t border-[#EAECF0] text-center">
                      <Link
                        href="/actions"
                        onClick={() => setNotificationsOpen(false)}
                        className="text-xs font-bold text-[#14706B] hover:underline inline-flex items-center gap-1"
                      >
                        <span>Open Action Matrix</span>
                        <ChevronRight className="w-3 h-3" />
                      </Link>
                    </div>
                  </div>
                )}
              </div>

              {/* User Profile & Session Dropdown */}
              <div className="relative pl-1.5 sm:pl-2 border-l border-[#E4E7EC]" ref={profileRef}>
                <button
                  onClick={() => setProfileOpen(!profileOpen)}
                  className="flex items-center gap-2 p-1 rounded-full hover:ring-2 hover:ring-[#14706B]/30 transition-all cursor-pointer"
                >
                  <div className="w-7 h-7 sm:w-8 sm:h-8 rounded-full bg-[#14706B] text-white flex items-center justify-center font-bold text-xs ">
                    {(currentUser.name || '?').split(/[\s@.]+/).filter(Boolean).slice(0, 2).map((w) => w[0]?.toUpperCase()).join('') || '?'}
                  </div>
                </button>

                {/* Profile Popover */}
                {profileOpen && (
                  <div className="absolute right-0 mt-2 w-60 sm:w-64 bg-white rounded-xl shadow-2xl border border-[#E4E7EC] p-3 space-y-3 z-50 animate-in fade-in zoom-in-95 duration-100">
                    <div className="p-2 border-b border-[#EAECF0] space-y-1">
                      <p className="font-bold text-xs text-[#101828]">{currentUser.name}</p>
                      <p className="text-2xs font-mono text-[#667085] truncate">{currentUser.email}</p>
                      <div className="pt-1">
                        <span className="text-2xs font-bold font-mono px-2 py-0.5 rounded bg-[#E8F4F3] text-[#14706B] capitalize ">
                          {role.replace(/_/g, ' ')}
                        </span>
                      </div>
                    </div>

                    <div className="space-y-1 text-xs">
                      <Link
                        href="/admin"
                        onClick={() => setProfileOpen(false)}
                        className="p-2 rounded-lg hover:bg-[#F9FAFB] flex items-center justify-between text-[#344054]"
                      >
                        <span>Admin Console</span>
                        <ChevronRight className="w-3.5 h-3.5 text-[#667085]" />
                      </Link>
                      <Link
                        href="/dashboard"
                        onClick={() => setProfileOpen(false)}
                        className="p-2 rounded-lg hover:bg-[#F9FAFB] flex items-center justify-between text-[#344054]"
                      >
                        <span>Intelligent Radar</span>
                        <ChevronRight className="w-3.5 h-3.5 text-[#667085]" />
                      </Link>
                    </div>

                    <div className="pt-2 border-t border-[#EAECF0]">
                      <button
                        onClick={handleSignOut}
                        className="w-full p-2 rounded-lg text-rose-600 hover:bg-rose-50 text-xs font-bold flex items-center gap-2 transition-colors"
                      >
                        <LogOut className="w-3.5 h-3.5" />
                        <span>{t('Sign Out')}</span>
                      </button>
                    </div>
                  </div>
                )}
              </div>

            </div>
          </header>

          {/* Dynamic Page Workspace with Responsive Padding */}
          <main className="flex-1 overflow-y-auto p-3.5 sm:p-6 bg-[#F7F8FA]">
            <div className="max-w-7xl mx-auto space-y-4 sm:space-y-6"><SimulatedDataBanner /><SystemWarnings /><PageGuard>{children}</PageGuard></div>
          </main>
        </div>

        {/* Global Search Modal */}
        <SearchModal isOpen={searchOpen} onClose={() => setSearchOpen(false)} />
      </div>
    </ToastProvider>
    </AuthGate>
  );
}
