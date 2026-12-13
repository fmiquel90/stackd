import { useCallback, useRef } from "react";

// A dialog opened without a Radix Trigger (⌘K, `?`, a menu item) has nothing to return focus to by
// itself: Esc would leave focus on <body>, and a keyboard user starts again from the top (WCAG
// 2.4.3). `capture()` remembers the opener when the dialog opens; `onCloseAutoFocus` sends focus
// back to it — for a menu item, to the menu's button — or to the main content when the opener is
// gone or was the page itself (a shortcut pressed with nothing focused).

export function useReturnFocus(fallbackId = "content") {
  const opener = useRef<HTMLElement | null>(null);

  const capture = useCallback(() => {
    const el = document.activeElement;
    if (!(el instanceof HTMLElement) || el === document.body) {
      opener.current = null;
      return;
    }
    // A menu item closes with its menu: return to the button that opened the menu (Radix labels
    // the menu content with its trigger's id).
    const menu = el.closest('[role="menu"]');
    const triggerId = menu?.getAttribute("aria-labelledby");
    opener.current = menu ? (triggerId ? document.getElementById(triggerId) : null) : el;
  }, []);

  const onCloseAutoFocus = useCallback(
    (e: Event) => {
      const el = opener.current;
      opener.current = null;
      e.preventDefault();
      if (el?.isConnected) el.focus();
      else document.getElementById(fallbackId)?.focus();
    },
    [fallbackId],
  );

  return { capture, onCloseAutoFocus };
}
