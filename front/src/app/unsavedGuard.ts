import { useEffect } from "react";

// Staged edits (users, members) must not be lost silently (DESIGN §5.7). The app runs under a
// <BrowserRouter> — no data router, so no `useBlocker` — hence two guards while edits are pending:
// the browser's own prompt when the tab is closed or reloaded (`beforeunload`), and a confirm on
// any click on an in-app link (sidebar, breadcrumb, a settings section), caught before React
// Router handles it. Code that navigates without a link (a picker, the command palette, a shortcut)
// asks `confirmLeave` first. Nothing is stored: leaving after "OK" drops the edits, as the prompt says.

export const UNSAVED_MESSAGE = "You have unsaved changes. Leave this page and lose them?";

// The messages of the guards now armed, one entry per mounted editor with pending edits.
const armed = new Map<symbol, string>();

/** Before a navigation that is not a link click: false when the user stays to keep pending edits. */
export function confirmLeave(): boolean {
  const [message] = armed.values();
  return message === undefined || window.confirm(message);
}

/** True when a click on `a` would navigate inside the app (same origin, same tab, plain click). */
function isInAppNavigation(e: MouseEvent, a: HTMLAnchorElement): boolean {
  if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return false;
  if (a.target && a.target !== "_self") return false;
  if (a.hasAttribute("download")) return false;
  const url = new URL(a.href, window.location.href);
  if (url.origin !== window.location.origin) return false;
  // A link to the very same URL changes nothing.
  return url.pathname + url.search !== window.location.pathname + window.location.search;
}

export function useUnsavedGuard(dirty: boolean, message = UNSAVED_MESSAGE): void {
  useEffect(() => {
    if (!dirty) return;
    const id = Symbol();
    armed.set(id, message);
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      // Legacy browsers show the prompt only when returnValue is set.
      e.returnValue = message;
    };
    const onClick = (e: MouseEvent) => {
      const a = (e.target as Element | null)?.closest?.("a[href]");
      if (!(a instanceof HTMLAnchorElement) || !isInAppNavigation(e, a)) return;
      if (!window.confirm(message)) {
        e.preventDefault();
        e.stopPropagation();
      }
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    // Capture phase: before React's own listener on the root, so the navigation never starts.
    document.addEventListener("click", onClick, true);
    return () => {
      armed.delete(id);
      window.removeEventListener("beforeunload", onBeforeUnload);
      document.removeEventListener("click", onClick, true);
    };
  }, [dirty, message]);
}
