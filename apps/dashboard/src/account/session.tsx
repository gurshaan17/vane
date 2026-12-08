import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from 'react';
import type { AccountUser } from '@gateway/shared';
import { account, ApiError } from './api.js';

export type SessionState =
  | { status: 'loading' }
  | { status: 'signed-out'; error?: string }
  | { status: 'signed-in'; user: AccountUser };

interface Session {
  state: SessionState;
  /** Re-read the profile, e.g. for a fresh balance after a request. */
  refresh: () => Promise<void>;
  signIn: (user: AccountUser) => void;
  signOut: () => Promise<void>;
}

const SessionContext = createContext<Session | null>(null);

/** Holds who is signed in. The session itself is the httpOnly cookie. */
export function SessionProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState<SessionState>({ status: 'loading' });

  const refresh = useCallback(async () => {
    try {
      const { user } = await account.me();
      setState({ status: 'signed-in', user });
    } catch (error) {
      if (error instanceof ApiError && error.status === 401)
        setState({ status: 'signed-out' });
      else
        setState((previous) =>
          // A blip while signed in keeps the user; a failed first load says why.
          previous.status === 'signed-in'
            ? previous
            : {
                status: 'signed-out',
                error:
                  error instanceof Error
                    ? error.message
                    : 'Could not load your account',
              },
        );
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const value = useMemo<Session>(
    () => ({
      state,
      refresh,
      signIn: (user) => setState({ status: 'signed-in', user }),
      signOut: async () => {
        try {
          await account.logout();
        } finally {
          setState({ status: 'signed-out' });
        }
      },
    }),
    [state, refresh],
  );
  return (
    <SessionContext.Provider value={value}>{children}</SessionContext.Provider>
  );
}

export function useSession() {
  const session = useContext(SessionContext);
  if (!session) throw new Error('useSession needs a SessionProvider');
  return session;
}

/** The signed-in user; only for pages rendered inside the app shell. */
export function useUser() {
  const { state } = useSession();
  if (state.status !== 'signed-in') throw new Error('Not signed in');
  return state.user;
}
