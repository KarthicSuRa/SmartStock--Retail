'use client';

// Client-side route protection. The Supabase session lives in browser storage,
// so it is checked here rather than in Next.js middleware. Data access is still
// enforced server-side by row-level security; this gate keeps unauthenticated
// visitors off the app screens and sends them to /login.

import React, { useEffect, useState } from 'react';
import { usePathname, useRouter } from 'next/navigation';
import { supabase } from '@/lib/supabase';

export function AuthGate({ children }: { children: React.ReactNode }) {
  const router = useRouter();
  const pathname = usePathname();
  const [status, setStatus] = useState<'checking' | 'signed-in'>('checking');

  useEffect(() => {
    let active = true;
    const toLogin = () => router.replace(`/login?next=${encodeURIComponent(pathname || '/dashboard')}`);

    supabase.auth.getSession().then(({ data }) => {
      if (!active) return;
      if (data.session) setStatus('signed-in');
      else toLogin();
    });

    const { data: sub } = supabase.auth.onAuthStateChange((_event, session) => {
      if (!session) toLogin();
    });

    return () => {
      active = false;
      sub.subscription.unsubscribe();
    };
  }, [router, pathname]);

  if (status === 'checking') {
    return (
      <div className="min-h-screen flex items-center justify-center text-sm text-slate-500" aria-busy="true">
        Checking your session…
      </div>
    );
  }
  return <>{children}</>;
}
