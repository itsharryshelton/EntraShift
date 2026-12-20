/**
 * Session context. Loads GET /api/me once at boot and exposes the current
 * engineer identity + auth state to the app. The session itself is a
 * server-side HttpOnly cookie — this holds only the non-sensitive identity
 * (upn/displayName/groupOk) plus the CSRF token used by api.ts.
 *
 * There is no client-side token storage. States:
 *  - unauthenticated: /api/me returned 401, or any request dispatched
 *    `entrashift:unauthorized` (session expired mid-use → `expired: true`).
 *  - forbidden: signed in but not in the MSP security group (403 `forbidden`).
 *  - error: the control plane could not be reached at all — shown with a retry
 *    instead of pretending the engineer is signed out.
 */
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from 'react';
import { API_EVENTS, ApiError, getMe, type Me } from './api';

export type AuthState =
  | { status: 'loading' }
  | { status: 'authenticated'; me: Me }
  | { status: 'unauthenticated'; expired: boolean }
  | { status: 'forbidden' }
  | { status: 'error'; message: string };

interface SessionContextValue {
  state: AuthState;
  reload: () => Promise<void>;
}

const SessionContext = createContext<SessionContextValue | null>(null);

export function SessionProvider({ children }: { children: ReactNode }) {
  const [state, setState] = useState<AuthState>({ status: 'loading' });

  const reload = useCallback(async () => {
    try {
      const me = await getMe();
      setState(me.groupOk ? { status: 'authenticated', me } : { status: 'forbidden' });
    } catch (e) {
      if (e instanceof ApiError && e.code === 'forbidden') {
        setState({ status: 'forbidden' });
      } else if (e instanceof ApiError && e.code === 'unauthorized') {
        setState({ status: 'unauthenticated', expired: false });
      } else {
        setState({
          status: 'error',
          message:
            e instanceof ApiError && e.code !== 'network'
              ? e.message
              : 'The control plane could not be reached.',
        });
      }
    }
  }, []);

  useEffect(() => {
    void reload();
    const onUnauth = () =>
      setState((prev) =>
        prev.status === 'unauthenticated'
          ? prev
          : { status: 'unauthenticated', expired: prev.status === 'authenticated' },
      );
    const onForbidden = () => setState({ status: 'forbidden' });
    window.addEventListener(API_EVENTS.unauthorized, onUnauth);
    window.addEventListener(API_EVENTS.forbidden, onForbidden);
    return () => {
      window.removeEventListener(API_EVENTS.unauthorized, onUnauth);
      window.removeEventListener(API_EVENTS.forbidden, onForbidden);
    };
  }, [reload]);

  const value = useMemo(() => ({ state, reload }), [state, reload]);
  return <SessionContext.Provider value={value}>{children}</SessionContext.Provider>;
}

export function useSession(): SessionContextValue {
  const ctx = useContext(SessionContext);
  if (!ctx) throw new Error('useSession must be used within a SessionProvider');
  return ctx;
}
