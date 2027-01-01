/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { Component, ErrorInfo, ReactNode, useCallback, useEffect, useState } from 'react';
import { onAuthStateChanged, signOut, User } from 'firebase/auth';
import {
  AlertCircle,
  Loader2,
  Lock,
  LogIn,
  LogOut,
  RefreshCw,
} from 'lucide-react';
import { auth, clearDriveAccessToken, signInWithStudioGoogle } from './firebase';
import { STUDIO_OWNER_EMAIL } from './types';
import { loadStudioBundle, StudioDataBundle } from './services/studioService';
import { syncAllStudioVideosToDriveOnEntry } from './services/driveService';
import { VideoStudioView } from './components/VideoStudioView';
import { EditingInitialSelection, VideoEditingView } from './components/VideoEditingView';
import { CharacterVaultView } from './components/CharacterVaultView';
import { TeamRosterView } from './components/TeamRosterView';
import { LiveFeedView } from './components/LiveFeedView';
import { BharatDisplayMode, BharatHeritageLiveView } from './components/BharatHeritageLiveView';
import { TempleBackdrop, TempleStation } from './temple/TempleBackdrop';
import { TempleIcon, TempleIconName } from './temple/TempleIcon';

type ActiveTab = 'home' | 'studio' | 'editing' | 'characters' | 'team' | 'livefeed';

function getRouteDisplayMode(): BharatDisplayMode | null {
  if (typeof window === 'undefined') return null;
  const p = window.location.pathname.replace(/\/+$/, '').toLowerCase();
  if (p === '/kiosk' || p === '/bharat-heritage-live/kiosk') return 'kiosk';
  if (p === '/hologram' || p === '/bharat-heritage-live/hologram') return 'hologram';
  const param = new URLSearchParams(window.location.search).get('display')?.toLowerCase();
  if (param === 'kiosk' || param === 'hologram') return param;
  return null;
}

/** Where each page stands in the temple. */
const TAB_STATIONS: Record<ActiveTab, TempleStation> = {
  home: 'gate',
  studio: 'languages',
  editing: 'sanctum',
  characters: 'verses',
  team: 'stories',
  livefeed: 'languages',
};

interface ErrorBoundaryState {
  hasError: boolean;
  errorText: string;
}

class StudioErrorBoundary extends Component<{ children: ReactNode }, ErrorBoundaryState> {
  state: ErrorBoundaryState = { hasError: false, errorText: '' };

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return { hasError: true, errorText: error.message || 'Unexpected application error.' };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error('Studio boundary caught error:', error, info);
  }

  render() {
    if (this.state.hasError) {
      let friendly = this.state.errorText;
      if (friendly.includes('Quota exceeded')) {
        friendly =
          'Daily Firestore free-tier quota was reached. Quota resets tomorrow, or the project can be upgraded in the Firebase Console.';
      }
      return (
        <div className="min-h-screen flex items-center justify-center p-6">
          <div className="max-w-lg w-full liquid-glass p-8 space-y-4">
            <div className="flex items-center gap-2 text-red-400">
              <AlertCircle className="w-5 h-5 shrink-0" />
              <h1 className="text-xl font-semibold tracking-tight text-stone-100">Studio Notice</h1>
            </div>
            <p className="text-xs text-stone-300 leading-relaxed break-words">{friendly}</p>
            <button
              type="button"
              onClick={() => window.location.reload()}
              className="px-4 py-2 text-xs font-semibold liquid-btn-dark cursor-pointer"
            >
              Reload Studio
            </button>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}

function StudioShell() {
  const [authReady, setAuthReady] = useState(false);
  const [user, setUser] = useState<User | null>(null);
  const [bundle, setBundle] = useState<StudioDataBundle | null>(null);
  const [loadingData, setLoadingData] = useState(false);
  const [authError, setAuthError] = useState('');
  const [activeTab, setActiveTab] = useState<ActiveTab>(() =>
    typeof window !== 'undefined' && window.location.pathname === '/management/monitor'
      ? 'livefeed'
      : 'home'
  );
  const [previewDisplayMode, setPreviewDisplayMode] = useState<BharatDisplayMode | null>(null);
  const [editingSelection, setEditingSelection] = useState<EditingInitialSelection | null>(null);

  const refreshInFlightRef = React.useRef<Promise<void> | null>(null);
  const queuedRefreshUserRef = React.useRef<User | null>(null);
  const lastAutoSyncedUidRef = React.useRef<string | null>(null);

  const refreshStudio = useCallback(async (currentUser: User) => {
    if (refreshInFlightRef.current) {
      queuedRefreshUserRef.current = currentUser;
      await refreshInFlightRef.current;
      // Wait for the queued post-mutation refresh if it is now running
      if (refreshInFlightRef.current) {
        await refreshInFlightRef.current;
      }
      return;
    }

    const executeLoop = async (targetUser: User) => {
      setLoadingData(true);
      setAuthError('');
      try {
        const data = await loadStudioBundle(targetUser);
        setBundle(data);
      } catch (err: unknown) {
        setAuthError(err instanceof Error ? err.message : 'Unable to load studio workspace.');
      } finally {
        const nextUser = queuedRefreshUserRef.current;
        queuedRefreshUserRef.current = null;
        if (nextUser) {
          const followUp = executeLoop(nextUser);
          refreshInFlightRef.current = followUp;
          await followUp;
        } else {
          setLoadingData(false);
          refreshInFlightRef.current = null;
        }
      }
    };

    const run = executeLoop(currentUser);
    refreshInFlightRef.current = run;
    return run;
  }, []);

  const handleRefreshStudio = useCallback(async () => {
    if (!user) return;
    await refreshStudio(user);
  }, [user, refreshStudio]);

  useEffect(() => {
    const unsub = onAuthStateChanged(auth, (firebaseUser) => {
      setUser(firebaseUser);
      setAuthReady(true);
      if (firebaseUser) {
        void refreshStudio(firebaseUser);
      } else {
        lastAutoSyncedUidRef.current = null;
        setBundle(null);
      }
    });
    return () => unsub();
  }, [refreshStudio]);

  // Automatically sync Studio videos to Google Drive every time an authorized user enters the app
  useEffect(() => {
    if (!user || !bundle?.isAuthorized || !bundle.studio) return;
    if (lastAutoSyncedUidRef.current === user.uid) return;
    lastAutoSyncedUidRef.current = user.uid;
    void syncAllStudioVideosToDriveOnEntry({
      user,
      isAdmin: bundle.isAdmin,
      videos: bundle.videos,
      projects: bundle.projects,
      onArchiveVideosUpdated: handleRefreshStudio,
    });
  }, [user, bundle, handleRefreshStudio]);

  const handleGoogleSignIn = async () => {
    setAuthError('');
    try {
      await signInWithStudioGoogle();
    } catch (err: unknown) {
      const code = (err as { code?: string })?.code || '';
      if (code === 'auth/unauthorized-domain') {
        const host = typeof window !== 'undefined' ? window.location.hostname : 'hinduheritagehall.com';
        setAuthError(
          `Sign-in is not yet authorized for domain "${host}". Add "${host}" in Firebase Console → Authentication → Settings → Authorized domains.`
        );
      } else if (code === 'auth/popup-closed-by-user' || code === 'auth/cancelled-popup-request') {
        setAuthError('The Google window closed before sign-in finished. Please try again.');
      } else if (code === 'auth/popup-blocked') {
        setAuthError('Your browser blocked the Google window. Allow pop-ups for this site, then try again.');
      } else {
        setAuthError(err instanceof Error ? err.message : 'Google sign-in was cancelled.');
      }
    }
  };

  const handleSwitchAccount = async () => {
    clearDriveAccessToken();
    await signOut(auth);
    setBundle(null);
    setActiveTab('home');
    await handleGoogleSignIn();
  };

  const handleSignOut = async () => {
    clearDriveAccessToken();
    await signOut(auth);
    setBundle(null);
    setActiveTab('home');
  };

  // Redirect away from Core-Admin-only Live Feed tab if caller is not Core Admin
  useEffect(() => {
    if (bundle && activeTab === 'livefeed' && !bundle.isCoreAdmin) {
      setActiveTab('home');
    }
  }, [activeTab, bundle]);

  const navItems: Array<{ id: ActiveTab; label: string; icon: TempleIconName }> = [
    { id: 'home', label: 'Entrance', icon: 'gate' },
    { id: 'studio', label: 'Video Studio', icon: 'studio' },
    { id: 'editing', label: 'Editing', icon: 'editing' },
    { id: 'characters', label: 'Characters', icon: 'characters' },
    { id: 'team', label: 'Team', icon: 'team' },
    ...(bundle?.isCoreAdmin
      ? [{ id: 'livefeed' as const, label: 'Live Feed', icon: 'livefeed' as const }]
      : []),
  ];
  const isInside = Boolean(user && bundle?.isAuthorized && bundle.studio);
  const station = TAB_STATIONS[isInside ? activeTab : 'home'];
  const isGate = station === 'gate';

  // Every page opens at its top, and its doorway stays in view on narrow screens.
  useEffect(() => {
    window.scrollTo({ top: 0 });
    document
      .querySelector('.nav-arch[aria-current="page"]')
      ?.scrollIntoView({ inline: 'center', block: 'nearest' });
  }, [activeTab]);

  const actorName =
    bundle?.selfMember?.displayName ||
    user?.displayName ||
    (user?.email ? user.email.split('@')[0] : 'Studio Member');

  if (previewDisplayMode) {
    return (
      <BharatHeritageLiveView
        mode={previewDisplayMode}
        characters={bundle?.characters}
        isPreview
        onSwitchMode={(nextMode) => setPreviewDisplayMode(nextMode)}
        onExitPreview={() => setPreviewDisplayMode(null)}
      />
    );
  }

  return (
    <div className="liquid-studio-root relative min-h-screen flex flex-col text-stone-100">
      <TempleBackdrop
        station={station}
        pace={isGate ? 'full' : activeTab === 'livefeed' ? 'rest' : 'gentle'}
      />

      <header className="temple-header">
        {isGate ? (
          <span />
        ) : (
          <button type="button" onClick={() => setActiveTab('home')} className="temple-wordmark">
            Hindu Heritage Hall
          </button>
        )}
        {user && (
          <button type="button" onClick={handleSignOut} className="temple-header-action">
            <LogOut className="w-4 h-4" />
            <span>Sign Out</span>
          </button>
        )}
      </header>

      {/* Main Content Area */}
      <main
        key={isInside ? activeTab : 'gate'}
        className={`temple-page flex-1 w-full mx-auto px-4 sm:px-6 lg:px-8 ${
          isInside ? 'has-nav' : ''
        } ${
          activeTab === 'livefeed' || activeTab === 'editing'
            ? 'max-w-[1560px]'
            : isGate
              ? 'max-w-[1480px]'
              : 'max-w-[1200px]'
        }`}
      >
        {!authReady || (loadingData && !bundle) ? (
          <div className="py-24 flex justify-center">
            <div className="liquid-glass px-8 py-7 text-center space-y-3">
              <Loader2 className="w-6 h-6 animate-spin text-amber-400 mx-auto" />
              <p className="text-xs font-medium text-stone-300">
                Verifying Livermore Shiva-Vishnu Temple studio credentials...
              </p>
            </div>
          </div>
        ) : !user ? (
          /* Signed-out entrance: the temple, one line and one button */
          <section className="temple-gate">
              <div className="gate-heading">
                <span lang="sa" className="gate-om gilded" aria-hidden="true">
                  ॐ
                </span>
                <h1>Hindu Heritage Hall Studio</h1>
                <p>
                  The private studio of the Livermore Shiva-Vishnu Temple for heritage videos,
                  characters and hologram guides.
                </p>
              </div>
              <div className="gate-actions">
                <button type="button" onClick={handleGoogleSignIn} className="temple-button is-gold">
                  <LogIn className="w-5 h-5" />
                  <span>Member Sign In</span>
                </button>
                {authError && (
                  <p role="alert" className="gate-error">
                    {authError}
                  </p>
                )}
              </div>
            </section>
        ) : authError && !bundle ? (
          /* Workspace Connection / Database Load Error */
          <section className="max-w-xl mx-auto my-12 liquid-glass p-8 space-y-5">
            <div className="flex items-center gap-2.5 text-red-400">
              <AlertCircle className="w-5 h-5 shrink-0" />
              <h1 className="text-2xl font-semibold text-stone-100">
                Unable to Initialize Studio Workspace
              </h1>
            </div>
            <p className="text-sm text-stone-300 leading-relaxed">
              Signed in as <strong className="font-mono text-stone-100">{user.email}</strong>,
              but the workspace could not finish syncing with Firestore.
            </p>
            <div className="p-4 liquid-banner-err text-xs font-mono text-red-200 break-words">
              {authError}
            </div>
            <div className="flex items-center gap-3 pt-2">
              <button
                type="button"
                onClick={() => refreshStudio(user)}
                className="px-4 py-2.5 text-xs font-semibold liquid-btn-primary inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer"
              >
                <RefreshCw className="w-3.5 h-3.5" />
                <span>Retry Workspace Sync</span>
              </button>
              <button
                type="button"
                onClick={handleSignOut}
                className="px-4 py-2.5 text-xs font-medium liquid-btn-secondary whitespace-nowrap shrink-0 cursor-pointer"
              >
                Sign Out
              </button>
            </div>
          </section>
        ) : !bundle?.isAuthorized || !bundle.studio ? (
          /* Signed-in User NOT on the Authorized Gmail Allowlist */
          <section className="max-w-xl mx-auto my-12 liquid-glass p-8 space-y-5">
            <div className="space-y-1">
              <p className="text-xs font-semibold text-red-400">
                Unauthorized Gmail Account
              </p>
              <div className="flex items-center gap-2.5 text-red-400">
                <Lock className="w-5 h-5 shrink-0" />
                <h1 className="text-2xl sm:text-3xl font-semibold text-stone-100">
                  Access Denied
                </h1>
              </div>
            </div>
            <p className="text-sm text-stone-300 leading-relaxed">
              The account <strong className="font-mono text-stone-100">{user.email}</strong> is not
              authorized to access the Hindu Heritage Hall Studio. Only approved Gmail accounts on
              the Hindu Heritage Hall roster may enter.
            </p>
            <div className="p-4 liquid-glass-warm text-xs text-stone-300 space-y-1">
              <p className="font-semibold text-stone-100">Need Studio Access?</p>
              <p>
                Ask the Hindu Heritage Hall Studio Owner (
                <span className="font-mono text-amber-300">{STUDIO_OWNER_EMAIL}</span>) or a Core
                Admin to add <span className="font-mono text-amber-300">{user.email}</span> to the
                authorized <strong className="text-stone-100">Team</strong> roster.
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-3 pt-2">
              <button
                type="button"
                onClick={handleSwitchAccount}
                className="px-4 py-2.5 text-xs font-semibold liquid-btn-primary inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer"
              >
                <LogIn className="w-3.5 h-3.5" />
                <span>Sign In with Another Gmail</span>
              </button>
              <button
                type="button"
                onClick={() => refreshStudio(user)}
                className="px-4 py-2.5 text-xs font-medium liquid-btn-secondary inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 cursor-pointer"
              >
                <RefreshCw className="w-3.5 h-3.5" />
                <span>Re-Check Access</span>
              </button>
              <button
                type="button"
                onClick={handleSignOut}
                className="px-4 py-2.5 text-xs font-medium text-stone-400 hover:text-stone-100 whitespace-nowrap shrink-0 cursor-pointer"
              >
                Sign Out
              </button>
            </div>
          </section>
        ) : (
          /* Authorized Studio Workspace */
          <div className="space-y-8">
            {activeTab === 'home' && (
              <section className="temple-gate">
              <div className="gate-heading">
                <span lang="sa" className="gate-om gilded" aria-hidden="true">
                  ॐ
                </span>
                <h1>Hindu Heritage Hall Studio</h1>
                <p>Namaste, {actorName}</p>
              </div>
              <div className="gate-actions">
                <button
                  type="button"
                  onClick={() => setActiveTab('studio')}
                  className="temple-button is-gold"
                >
                  Open Video Studio
                </button>
                <button
                  type="button"
                  onClick={() => setActiveTab('characters')}
                  className="temple-button"
                >
                  Meet the Characters
                </button>
              </div>
            </section>
            )}

            {activeTab === 'studio' && (
              <VideoStudioView
                user={user}
                actorName={actorName}
                isAdmin={bundle.isAdmin}
                selfRole={bundle.selfRole}
                selfMember={bundle.selfMember}
                studio={bundle.studio}
                characters={bundle.characters}
                videos={bundle.videos}
                projects={bundle.projects}
                onRefresh={handleRefreshStudio}
                onNavigateTab={(tab) => setActiveTab(tab)}
                onOpenInEditing={(selection) => {
                  setEditingSelection(selection);
                  setActiveTab('editing');
                }}
              />
            )}

            {activeTab === 'editing' && (
              <VideoEditingView
                user={user}
                actorName={actorName}
                isAdmin={bundle.isAdmin}
                studio={bundle.studio}
                characters={bundle.characters}
                projects={bundle.projects}
                videos={bundle.videos}
                initialSelection={editingSelection}
                onRefresh={handleRefreshStudio}
              />
            )}

            {activeTab === 'characters' && (
              <CharacterVaultView
                user={user}
                actorName={actorName}
                isAdmin={bundle.isAdmin}
                studio={bundle.studio}
                characters={bundle.characters}
                videos={bundle.videos}
                projects={bundle.projects}
                onRefresh={handleRefreshStudio}
              />
            )}

            {activeTab === 'team' && (
              <TeamRosterView
                user={user}
                isOwner={bundle.isOwner}
                isCoreAdmin={bundle.isCoreAdmin}
                isAdmin={bundle.isAdmin}
                selfRole={bundle.selfRole}
                studio={bundle.studio}
                selfMember={bundle.selfMember}
                seats={bundle.seats}
                rosterMembers={bundle.rosterMembers}
                onRefresh={handleRefreshStudio}
              />
            )}

            {activeTab === 'livefeed' && bundle.isCoreAdmin && (
              <LiveFeedView
                user={user}
                actorName={actorName}
                isCoreAdmin={bundle.isCoreAdmin}
                isOwner={bundle.isOwner}
                onOpenDisplayPreview={(mode) => setPreviewDisplayMode(mode)}
              />
            )}
          </div>
        )}
      </main>

      {isInside && (
        <nav className="temple-nav" aria-label="Studio pages">
          <div className="temple-nav-row">
            {navItems.map((item) => (
              <button
                key={item.id}
                type="button"
                className="nav-arch"
                aria-current={activeTab === item.id ? 'page' : undefined}
                onClick={() => setActiveTab(item.id)}
              >
                <TempleIcon name={item.icon} />
                <span>{item.label}</span>
              </button>
            ))}
          </div>
        </nav>
      )}
    </div>
  );
}

export default function App() {
  const [routeMode, setRouteMode] = useState<BharatDisplayMode | null>(() => getRouteDisplayMode());

  useEffect(() => {
    const onPop = () => setRouteMode(getRouteDisplayMode());
    window.addEventListener('popstate', onPop);
    return () => window.removeEventListener('popstate', onPop);
  }, []);

  if (routeMode) {
    return (
      <StudioErrorBoundary>
        <BharatHeritageLiveView
          mode={routeMode}
          onSwitchMode={(nextMode) => {
            setRouteMode(nextMode);
            try {
              window.history.replaceState({}, '', `/${nextMode}`);
            } catch {
              // Ignore history errors in sandboxed iframes
            }
          }}
        />
      </StudioErrorBoundary>
    );
  }

  return (
    <StudioErrorBoundary>
      <StudioShell />
    </StudioErrorBoundary>
  );
}
