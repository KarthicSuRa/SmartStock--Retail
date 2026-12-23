// src/app/login/page.tsx
'use client';

import React, { useState } from 'react';
import { useRouter } from 'next/navigation';
import Link from 'next/link';
import { supabase } from '@/lib/supabase';
import { ArrowLeft, Mail, KeyRound, User, UserPlus, Shield, CheckCircle2, Building, Sparkles } from 'lucide-react';

export default function LoginPage() {
  const router = useRouter();
  const [fullName, setFullName] = useState('');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [successMsg, setSuccessMsg] = useState<string | null>(null);
  const [view, setView] = useState<'signin' | 'signup' | 'magic' | 'forgot'>('signin');

  const handleLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setSuccessMsg(null);
    setLoading(true);
    try {
      const { data, error: authError } = await supabase.auth.signInWithPassword({ email, password });
      if (authError) throw authError;
      // Role is assigned by an administrator (app_metadata); users cannot choose it.
      const role = data.user?.app_metadata?.live_retail_claims?.role ?? data.user?.app_metadata?.role;
      if (role === 'floor_staff' || role === 'floor_worker') {
        router.push('/floor');
      } else if (role === 'integration_admin') {
        router.push('/admin/integrations');
      } else {
        router.push('/dashboard');
      }
    } catch (err: any) {
      if (/failed to fetch|network/i.test(err?.message ?? '')) {
        setError('Cannot reach the sign-in service. Check your network connection and try again.');
        return;
      }
      setError(err.message || 'Login failed. Please check your credentials.');
    } finally {
      setLoading(false);
    }
  };

  const handleSignUp = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!email || !password) {
      setError('Please fill in all required fields.');
      return;
    }
    if (password.length < 6) {
      setError('Password must be at least 6 characters.');
      return;
    }
    setError(null);
    setSuccessMsg(null);
    setLoading(true);
    try {
      const { data, error: signUpError } = await supabase.auth.signUp({
        email,
        password,
        options: {
          // Profile only. Role, tenant and store access are granted by an
          // administrator; anything placed here is user-editable and untrusted.
          data: {
            full_name: fullName || email.split('@')[0],
          },
        },
      });
      if (signUpError) throw signUpError;

      setSuccessMsg('Account registered. An administrator must assign your store and role before you can see inventory data. Confirm your email, then sign in.');
      if (data.session) await supabase.auth.signOut();
      setView('signin');
    } catch (err: any) {
      setError(err.message || 'Account registration failed.');
    } finally {
      setLoading(false);
    }
  };

  const handleMagicLink = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!email) { setError('Enter your email first'); return; }
    setError(null);
    setSuccessMsg(null);
    setLoading(true);
    try {
      const { error: magicError } = await supabase.auth.signInWithOtp({
        email,
        options: {
          emailRedirectTo: typeof window !== 'undefined' ? `${window.location.origin}/dashboard` : undefined,
        },
      });
      if (magicError) throw magicError;
      setSuccessMsg('Magic sign-in link sent! Check your inbox to log in immediately.');
    } catch (err: any) {
      setError(err.message || 'Could not send magic link.');
    } finally {
      setLoading(false);
    }
  };

  const handleForgotPassword = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!email) { setError('Please enter your account email'); return; }
    setError(null);
    setSuccessMsg(null);
    setLoading(true);
    try {
      const { error: resetError } = await supabase.auth.resetPasswordForEmail(email, {
        redirectTo: typeof window !== 'undefined' ? `${window.location.origin}/login` : undefined,
      });
      if (resetError) throw resetError;
      setSuccessMsg('Password reset instructions sent to your email.');
    } catch (err: any) {
      setError(err.message || 'Could not initiate password reset.');
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="min-h-screen bg-[#F7F8FA] text-[#101828] flex flex-col justify-between p-4 sm:p-6 selection:bg-[#14706B]">
      {/* Top bar back link */}
      <div className="max-w-md mx-auto w-full flex justify-between items-center py-2">
        <Link href="/" className="text-xs text-[#475467] hover:text-[#101828] flex items-center gap-1.5 transition-colors">
          <ArrowLeft className="w-3.5 h-3.5" />
          <span>Back to Landing Page</span>
        </Link>
      </div>

      <div className="w-full max-w-sm mx-auto space-y-5 my-auto py-4">
        {/* Branding */}
        <div className="text-center">
          <div className="w-12 h-12 rounded-lg bg-[#14706B] flex items-center justify-center text-white font-semibold text-base mx-auto mb-3">
            SS
          </div>
          <h1 className="text-2xl font-semibold text-[#101828]">SmartStock LiveRetail</h1>
          <p className="text-[#475467] text-xs mt-1">Enterprise Inventory Intelligence & POS Hub</p>
        </div>

        {/* View Switcher Tabs */}
        <div className="flex bg-[#EAECF0] p-1 rounded-lg text-xs">
          <button
            onClick={() => { setView('signin'); setError(null); setSuccessMsg(null); }}
            className={`flex-1 py-2 rounded-md font-semibold ${
              view === 'signin' ? 'bg-white text-[#101828] shadow-sm' : 'text-[#475467] hover:text-[#101828]'
            }`}
          >
            Sign In
          </button>
          <button
            onClick={() => { setView('signup'); setError(null); setSuccessMsg(null); }}
            className={`flex-1 py-2 rounded-md font-semibold ${
              view === 'signup' ? 'bg-white text-[#101828] shadow-sm' : 'text-[#475467] hover:text-[#101828]'
            }`}
          >
            Create Account
          </button>
          <button
            onClick={() => { setView('magic'); setError(null); setSuccessMsg(null); }}
            className={`flex-1 py-2 rounded-md font-semibold ${
              view === 'magic' ? 'bg-white text-[#101828] shadow-sm' : 'text-[#475467] hover:text-[#101828]'
            }`}
          >
            Magic Link
          </button>
        </div>

        {/* Feedback alerts */}
        {error && (
          <div className="bg-[#FEF3F2] border border-[#FECDCA] rounded-lg p-3.5 text-[#B42318] text-xs font-semibold">
            {error}
          </div>
        )}

        {successMsg && (
          <div className="bg-[#EDFDF5] border border-[#A6F4C5] rounded-lg p-3.5 text-[#027A48] text-xs font-semibold">
            {successMsg}
          </div>
        )}

        {/* ── PASSWORD SIGN IN FORM ── */}
        {view === 'signin' && (
          <form onSubmit={handleLogin} className="space-y-4">
            <div>
              <label className="block text-xs font-semibold text-[#344054] mb-1.5">Work Email</label>
              <input
                type="email"
                value={email}
                onChange={e => setEmail(e.target.value)}
                required
                placeholder="you@retailco.com"
                className="w-full px-4 py-3 bg-white border border-[#98A2B3] text-[#101828] rounded-md text-sm placeholder-[#667085] focus:outline-none focus:ring-2 focus:ring-[#14706B] focus:border-[#14706B]"
              />
            </div>
            <div>
              <div className="flex justify-between items-center mb-1.5">
                <label className="text-xs font-semibold text-[#344054] ">Password</label>
                <button
                  type="button"
                  onClick={() => setView('forgot')}
                  className="text-xs text-[#14706B] hover:underline"
                >
                  Forgot?
                </button>
              </div>
              <input
                type="password"
                value={password}
                onChange={e => setPassword(e.target.value)}
                required
                placeholder="••••••••"
                className="w-full px-4 py-3 bg-white border border-[#98A2B3] text-[#101828] rounded-md text-sm placeholder-[#667085] focus:outline-none focus:ring-2 focus:ring-[#14706B] focus:border-[#14706B]"
              />
            </div>

            <button
              type="submit"
              disabled={loading}
              className="w-full py-3.5 bg-[#14706B] hover:bg-[#0E5652] disabled:opacity-50 text-white font-semibold rounded-md text-sm"
            >
              {loading ? 'Authenticating...' : 'Sign In'}
            </button>

            <div className="text-center pt-1">
              <button
                type="button"
                onClick={() => { setView('signup'); setError(null); setSuccessMsg(null); }}
                className="text-xs text-[#344054] hover:text-[#0E5652]"
              >
                Don't have an account? <strong className="text-[#14706B]">Create Account</strong>
              </button>
            </div>
          </form>
        )}

        {/* ── CREATE ACCOUNT FORM ── */}
        {view === 'signup' && (
          <form onSubmit={handleSignUp} className="space-y-3.5">
            <div>
              <label className="block text-xs font-semibold text-[#344054] mb-1">Full Name</label>
              <input
                type="text"
                value={fullName}
                onChange={e => setFullName(e.target.value)}
                required
                placeholder="Alex Smith"
                className="w-full px-3.5 py-2.5 bg-white border border-[#98A2B3] text-[#101828] rounded-md text-sm placeholder-[#667085] focus:outline-none focus:ring-2 focus:ring-[#14706B]"
              />
            </div>

            <div>
              <label className="block text-xs font-semibold text-[#344054] mb-1">Work Email</label>
              <input
                type="email"
                value={email}
                onChange={e => setEmail(e.target.value)}
                required
                placeholder="you@retailco.com"
                className="w-full px-3.5 py-2.5 bg-white border border-[#98A2B3] text-[#101828] rounded-md text-sm placeholder-[#667085] focus:outline-none focus:ring-2 focus:ring-[#14706B]"
              />
            </div>

            <div>
              <label className="block text-xs font-semibold text-[#344054] mb-1">Password (6+ characters)</label>
              <input
                type="password"
                value={password}
                onChange={e => setPassword(e.target.value)}
                required
                minLength={6}
                placeholder="••••••••"
                className="w-full px-3.5 py-2.5 bg-white border border-[#98A2B3] text-[#101828] rounded-md text-sm placeholder-[#667085] focus:outline-none focus:ring-2 focus:ring-[#14706B]"
              />
            </div>

            <p className="text-2xs text-[#344054] leading-relaxed">
              Your role and store access are assigned by your SmartStock administrator after registration.
            </p>

            <button
              type="submit"
              disabled={loading}
              className="w-full py-3 bg-[#14706B] hover:bg-[#0E5652] disabled:opacity-50 text-white font-semibold rounded-md text-sm flex items-center justify-center gap-2"
            >
              <UserPlus className="w-4 h-4" />
              <span>{loading ? 'Creating account...' : 'Create New Account'}</span>
            </button>

            <div className="text-center pt-1">
              <button
                type="button"
                onClick={() => { setView('signin'); setError(null); setSuccessMsg(null); }}
                className="text-xs text-[#344054] hover:text-[#0E5652]"
              >
                Already have an account? <strong className="text-[#14706B]">Sign In</strong>
              </button>
            </div>
          </form>
        )}

        {/* ── MAGIC LINK FORM ── */}
        {view === 'magic' && (
          <form onSubmit={handleMagicLink} className="space-y-4">
            <div>
              <label className="block text-xs font-semibold text-[#344054] mb-1.5">Work Email</label>
              <input
                type="email"
                value={email}
                onChange={e => setEmail(e.target.value)}
                required
                placeholder="you@retailco.com"
                className="w-full px-4 py-3 bg-white border border-[#98A2B3] text-[#101828] rounded-md text-sm placeholder-[#667085] focus:outline-none focus:ring-2 focus:ring-[#14706B]"
              />
            </div>

            <button
              type="submit"
              disabled={loading}
              className="w-full py-3.5 bg-[#14706B] hover:bg-[#0E5652] disabled:opacity-50 text-white font-semibold rounded-md text-sm flex items-center justify-center gap-2"
            >
              <Mail className="w-4 h-4" />
              <span>{loading ? 'Sending link...' : 'Send Magic Sign-In Link'}</span>
            </button>
          </form>
        )}

        {/* ── FORGOT PASSWORD FORM ── */}
        {view === 'forgot' && (
          <form onSubmit={handleForgotPassword} className="space-y-4">
            <div>
              <label className="block text-xs font-semibold text-[#344054] mb-1.5">Account Email</label>
              <input
                type="email"
                value={email}
                onChange={e => setEmail(e.target.value)}
                required
                placeholder="you@retailco.com"
                className="w-full px-4 py-3 bg-white border border-[#98A2B3] text-[#101828] rounded-md text-sm placeholder-[#667085] focus:outline-none focus:ring-2 focus:ring-[#14706B]"
              />
              <p className="text-2xs text-[#344054] mt-1.5">
                We will email you a secure link to reset your password.
              </p>
            </div>

            <button
              type="submit"
              disabled={loading}
              className="w-full py-3.5 bg-[#14706B] hover:bg-[#0E5652] disabled:opacity-50 text-white font-semibold rounded-md text-sm flex items-center justify-center gap-2"
            >
              <KeyRound className="w-4 h-4" />
              <span>{loading ? 'Sending...' : 'Send Reset Link'}</span>
            </button>
          </form>
        )}
      </div>

      <div className="text-center text-xs text-[#667085] py-2">
        Secured by Supabase Auth · Built on released SAP S/4HANA OData APIs
      </div>
    </div>
  );
}
