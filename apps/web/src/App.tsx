/**
 * Application entry.
 *
 * Chooses the honest screen for the current state: sign-in, an access state,
 * or the conversation. It never renders a technical welcome panel after
 * authentication.
 */

import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { QueryClientProvider } from '@tanstack/react-query';
import { RouterProvider } from '@tanstack/react-router';
import type { User, WorkspaceSummary } from '@otis/contracts';
import { clientSignOut } from './firebase.js';
import { SessionContext, createAppRouter } from './router.js';
import { UnavailableScreen } from './components/UnavailableScreen.js';
import { UpdatePrompt } from './components/UpdatePrompt.js';

const SignInView = lazy(() =>
  import('./components/SignInView.js').then((m) => ({ default: m.SignInView })),
);
import { Button } from './components/ui/button.js';
import { Input } from './components/ui/input.js';
import { clearUserOutbox } from './api/outbox.js';
import { deleteDraftsForUser } from './api/drafts.js';
import { purgeRecordsDraftsForUser } from './components/records/recordsDraftStore.js';
import { deleteVoiceSessionsForUser } from './api/voiceSessions.js';
import { unregisterFlushOwner } from './api/flush.js';
import { clearUserQueries, createAppQueryClient } from './api/queries.js';
import { api, ApiError } from './api/client.js';
import { Alert, AlertDescription } from './components/ui/alert.js';

function extractInviteToken(): string | null {
  try {
    if (typeof window === 'undefined') return null;
    const url = new URL(window.location.href);
    return url.searchParams.get('invite');
  } catch {
    return null;
  }
}

function removeInviteParam(): void {
  try {
    if (typeof window === 'undefined') return;
    const url = new URL(window.location.href);
    if (url.searchParams.has('invite')) {
      url.searchParams.delete('invite');
      window.history.replaceState({}, '', url.pathname + (url.search ? url.search : '') + url.hash);
    }
  } catch {
    // ignore
  }
}

function NoWorkspaceView({ user, onCreated, onSignOut }: { user: User; onCreated: () => void; onSignOut: () => void }) {
  const [name, setName] = useState(user.display_name ? `${user.display_name}’s Workspace` : 'My Workspace');
  const [creating, setCreating] = useState(false);
  const [error, setError] = useState('');

  const handleCreate = async (e: React.FormEvent) => {
    e.preventDefault();
    const trimmed = name.trim();
    if (!trimmed) return;
    setCreating(true);
    setError('');
    try {
      await api.createWorkspace(trimmed);
      onCreated();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not create workspace. Try again.');
      setCreating(false);
    }
  };

  return (
    <div className="otis-entry">
      <div className="otis-entry__inner">
        <h1 className="otis-entry__title text-xl font-medium">Create your workspace</h1>
        <p className="text-sm text-muted-foreground">
          You don’t have a workspace yet. Create one now to begin remembering, organizing, and chatting with Otis.
        </p>
        <form onSubmit={handleCreate} className="flex flex-col gap-2 w-full max-w-sm mt-2">
          <label htmlFor="otis-create-ws-name" className="otis-visually-hidden">Workspace name</label>
          <Input
            id="otis-create-ws-name"
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="Workspace name"
            aria-label="Workspace name"
            disabled={creating}
            required
          />
          {error && <p className="text-xs text-destructive">{error}</p>}
          <Button type="submit" disabled={creating || !name.trim()} className="w-full">
            {creating ? 'Creating…' : 'Create workspace'}
          </Button>
        </form>
        <Button
          type="button"
          variant="ghost"
          className="otis-entry__action mt-4"
          onClick={onSignOut}
        >
          Sign out
        </Button>
      </div>
    </div>
  );
}

/** Device connectivity hint only; reachability is proven per request. */
function deviceOffline(): boolean {
  try {
    return typeof navigator !== 'undefined' && navigator.onLine === false;
  } catch {
    return false;
  }
}

type State =
  | { status: 'loading' }
  | { status: 'signed_out' }
  | { status: 'unavailable' }
  | { status: 'no_workspace'; user: User }
  | { status: 'ready'; user: User; workspaces: WorkspaceSummary[] };

/**
 * Upper bound for the server session revoke during sign-out. Local cleanup
 * never waits on the network longer than this; the sign-in screen reports a
 * revoke that did not finish instead of passing silently.
 */
export const SIGN_OUT_SERVER_TIMEOUT_MS = 8_000;
const SESSION_REVALIDATE_COOLDOWN_MS = 30_000;

function isSameSessionState(
  prev: State,
  nextUser: User,
  nextWorkspaces: WorkspaceSummary[],
): boolean {
  if (nextWorkspaces.length === 0) {
    return (
      prev.status === 'no_workspace' &&
      prev.user.id === nextUser.id &&
      prev.user.display_name === nextUser.display_name
    );
  }
  if (prev.status !== 'ready') return false;
  if (prev.user.id !== nextUser.id || prev.user.display_name !== nextUser.display_name) return false;
  if (prev.workspaces.length !== nextWorkspaces.length) return false;
  for (let i = 0; i < prev.workspaces.length; i++) {
    const a = prev.workspaces[i]!;
    const b = nextWorkspaces[i]!;
    if (a.id !== b.id || a.name !== b.name || a.role !== b.role) return false;
  }
  return true;
}

export function App() {
  const [state, setState] = useState<State>({ status: 'loading' });
  const [signOutNotice, setSignOutNotice] = useState<string | null>(null);
  const [queryClient] = useState(() => createAppQueryClient());
  const [router] = useState(() => createAppRouter());

  const sessionGeneration = useRef(0);
  const inflightSession = useRef<Promise<void> | null>(null);
  const inflightGeneration = useRef(0);
  const lastSessionCheckAt = useRef(0);

  const loadSession = useCallback(async (force = false) => {
    if (!force && lastSessionCheckAt.current > 0 && Date.now() - lastSessionCheckAt.current < SESSION_REVALIDATE_COOLDOWN_MS) {
      return;
    }
    if (inflightSession.current && inflightGeneration.current === sessionGeneration.current) {
      await inflightSession.current.catch(() => undefined);
      return;
    }
    const generation = sessionGeneration.current;
    inflightGeneration.current = generation;
    const work = (async () => {
      try {
        const response = await fetch('/api/me', { credentials: 'same-origin' });
        if (sessionGeneration.current !== generation) return;
        lastSessionCheckAt.current = Date.now();
        if (!response.ok) {
          setState({ status: response.status === 401 ? 'signed_out' : 'unavailable' });
          return;
        }
        const body = (await response.json()) as { user: User; workspaces: WorkspaceSummary[] };
        if (sessionGeneration.current !== generation) return;
        setState((prev) => {
          if (isSameSessionState(prev, body.user, body.workspaces)) return prev;
          if (body.workspaces.length === 0) {
            return { status: 'no_workspace', user: body.user };
          }
          return {
            status: 'ready',
            user: body.user,
            workspaces: body.workspaces,
          };
        });
      } catch {
        if (sessionGeneration.current !== generation) return;
        setState({ status: 'unavailable' });
      }
    })();
    inflightSession.current = work;
    try {
      await work;
    } finally {
      if (inflightSession.current === work) inflightSession.current = null;
    }
  }, []);

  useEffect(() => {
    void loadSession(true);
  }, [loadSession]);

  useEffect(() => {
    const onStorage = (event: StorageEvent) => {
      if (event.key === 'otis_auth_event') {
        void loadSession(true);
      }
    };
    const onVisibilityOrFocus = () => {
      if (document.visibilityState === 'visible' && (state.status === 'ready' || state.status === 'no_workspace')) {
        void loadSession(false);
      }
    };
    window.addEventListener('storage', onStorage);
    window.addEventListener('focus', onVisibilityOrFocus);
    document.addEventListener('visibilitychange', onVisibilityOrFocus);
    return () => {
      window.removeEventListener('storage', onStorage);
      window.removeEventListener('focus', onVisibilityOrFocus);
      document.removeEventListener('visibilitychange', onVisibilityOrFocus);
    };
  }, [state.status, loadSession]);

  const [inviteError, setInviteError] = useState<string | null>(null);

  useEffect(() => {
    const inviteToken = extractInviteToken();
    if (!inviteToken || (state.status !== 'ready' && state.status !== 'no_workspace')) return;

    let cancelled = false;
    setInviteError(null);
    api.acceptInvite(inviteToken)
      .then(async (result) => {
        if (cancelled) return;
        removeInviteParam();
        await loadSession(true);
        router.navigate({ to: '/', search: { workspace: result.workspace_id, chat: 'new' } });
      })
      .catch((err) => {
        if (cancelled) return;
        removeInviteParam();
        const msg = err instanceof ApiError ? err.message : (err instanceof Error ? err.message : 'Could not accept invitation.');
        setInviteError(msg);
      });

    return () => { cancelled = true; };
  }, [state.status, loadSession, router]);

  const performSignOut = useCallback(async (userId?: string) => {
    sessionGeneration.current += 1;
    lastSessionCheckAt.current = 0;
    inflightSession.current = null;
    setState({ status: 'signed_out' });
    const revoke = new AbortController();
    const revokeTimer = setTimeout(
      () => revoke.abort(new DOMException('Sign-out revoke timed out', 'TimeoutError')),
      SIGN_OUT_SERVER_TIMEOUT_MS,
    );
    let serverRevoked = false;
    try {
      await api.signOut(revoke.signal);
      serverRevoked = true;
    } catch {
      serverRevoked = false;
    } finally {
      clearTimeout(revokeTimer);
    }
    setSignOutNotice(
      serverRevoked
        ? null
        : 'Signed out on this device. The server session could not be revoked, so this browser may still hold it — sign in again if you need to switch accounts here.',
    );
    await clientSignOut();
    try {
      localStorage.setItem('otis_auth_event', JSON.stringify({ type: 'sign_out', userId, timestamp: Date.now() }));
    } catch {
      /* storage quota or private browsing */
    }
    if (userId) {
      unregisterFlushOwner(userId);
      clearUserQueries(queryClient, userId);
      clearUserOutbox(userId);
      purgeRecordsDraftsForUser(userId);
      await Promise.allSettled([
        deleteDraftsForUser(userId),
        deleteVoiceSessionsForUser(userId),
      ]);
    }
  }, [queryClient]);

  const readyUserId = state.status === 'ready' ? state.user.id : '';
  const readyDisplayName = state.status === 'ready' ? state.user.display_name : null;
  const readyWorkspaces = state.status === 'ready' ? state.workspaces : null;
  const refreshSessionForced = useCallback(() => loadSession(true), [loadSession]);
  const signOutCurrent = useCallback(() => {
    if (readyUserId) void performSignOut(readyUserId);
  }, [readyUserId, performSignOut]);

  const sessionContextValue = useMemo(() => {
    if (!readyUserId || !readyWorkspaces) return null;
    const members: Record<string, string> = {};
    if (readyDisplayName) members[readyUserId] = readyDisplayName;
    return {
      userId: readyUserId,
      workspaces: readyWorkspaces.map((workspace) => ({ id: workspace.id, name: workspace.name, role: workspace.role })),
      members,
      onSignOut: signOutCurrent,
      onRefreshSession: refreshSessionForced,
    };
  }, [readyUserId, readyDisplayName, readyWorkspaces, signOutCurrent, refreshSessionForced]);

  if (state.status === 'loading') {
    return (
      <main className="otis-entry">
        <div className="otis-entry__inner">
          <p className="text-sm text-muted-foreground">Loading…</p>
        </div>
      </main>
    );
  }

  if (state.status === 'unavailable') return <UnavailableScreen offline={deviceOffline()} onRetry={() => void loadSession(true)} />;

  if (state.status === 'signed_out') {
    return (
      <Suspense fallback={<main className="otis-entry"><div className="otis-entry__inner"><p className="text-sm text-muted-foreground">Loading…</p></div></main>}>
        <SignInView
          notice={signOutNotice}
          onSignedIn={() => {
            try {
              localStorage.setItem('otis_auth_event', JSON.stringify({ type: 'sign_in', timestamp: Date.now() }));
            } catch {
              /* storage quota or private browsing */
            }
            void loadSession(true);
          }}
        />
      </Suspense>
    );
  }

  if (state.status === 'no_workspace') {
    return (
      <>
        {inviteError && (
          <Alert variant="destructive" className="fixed top-2 right-2 z-50 max-w-sm">
            <AlertDescription>{inviteError}</AlertDescription>
            <Button variant="ghost" size="sm" className="mt-1 h-6 px-2 text-xs" onClick={() => setInviteError(null)}>Dismiss</Button>
          </Alert>
        )}
        <NoWorkspaceView
          user={state.user}
          onCreated={() => void loadSession(true)}
          onSignOut={() => void performSignOut(state.user.id)}
        />
      </>
    );
  }

  return (
    <QueryClientProvider client={queryClient}>
      <a href="#main-content" className="sr-only focus:not-sr-only focus:fixed focus:top-2 focus:left-2 focus:z-50 focus:p-2 focus:bg-background focus:text-foreground focus:ring-2 focus:ring-ring">
        Skip to main content
      </a>
      {inviteError && (
        <Alert variant="destructive" className="fixed top-2 right-2 z-50 max-w-sm">
          <AlertDescription>{inviteError}</AlertDescription>
          <Button variant="ghost" size="sm" className="mt-1 h-6 px-2 text-xs" onClick={() => setInviteError(null)}>Dismiss</Button>
        </Alert>
      )}
      <UpdatePrompt userId={state.user.id} />
      <SessionContext.Provider value={sessionContextValue}>
        <RouterProvider router={router} />
      </SessionContext.Provider>
    </QueryClientProvider>
  );
}