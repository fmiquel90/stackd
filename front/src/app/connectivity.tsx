import { useEffect, useRef, useSyncExternalStore } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { onSessionChange } from "@/api/client";

// Connectivity and session loss, said plainly (DESIGN §7): the browser's own online flag, and the
// reason the login page shows after a session ends by itself. Nothing is stored: the reason rides
// on the router state of the page the user was on, which the login page renders in place — the
// URL stays, so signing in again returns to it.

function subscribe(cb: () => void): () => void {
  window.addEventListener("online", cb);
  window.addEventListener("offline", cb);
  return () => {
    window.removeEventListener("online", cb);
    window.removeEventListener("offline", cb);
  };
}

/** `navigator.onLine`, live. True when the browser cannot tell (it only knows "certainly offline"). */
export function useOnline(): boolean {
  return useSyncExternalStore(
    subscribe,
    () => navigator.onLine !== false,
    () => true,
  );
}

/** Router state set on the current entry when the session was lost (refresh refused, token gone). */
export interface SignedOutState {
  signedOut?: "expired";
}

export function signedOutReason(state: unknown): SignedOutState["signedOut"] {
  return (state as SignedOutState | null)?.signedOut;
}

/**
 * While signed in: when the session is lost by itself, tag the current history entry with the
 * reason — the login page replaces the shell on the same URL and reads it. A manual sign-out does
 * not go through the session listeners, so it shows no "expired" line. A stale tag left on the
 * entry from an earlier expiry is cleared once the user is back in.
 */
export function useSessionExpiryReason(): void {
  const navigate = useNavigate();
  const location = useLocation();
  const where = useRef(location);
  useEffect(() => {
    where.current = location;
  });

  useEffect(() => {
    if (!signedOutReason(where.current.state)) return;
    const { pathname, search, hash, state } = where.current;
    navigate(
      { pathname, search, hash },
      { replace: true, state: { ...(state as object), signedOut: undefined } },
    );
  }, [navigate]);

  useEffect(
    () =>
      onSessionChange((user) => {
        if (user) return;
        const { pathname, search, hash, state } = where.current;
        navigate(
          { pathname, search, hash },
          { replace: true, state: { ...((state as object | null) ?? {}), signedOut: "expired" } },
        );
      }),
    [navigate],
  );
}
