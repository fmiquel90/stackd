import { describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { Link, MemoryRouter, Route, Routes, useLocation } from "react-router-dom";

const listeners = vi.hoisted(() => new Set<(u: unknown) => void>());
vi.mock("@/api/client", () => ({
  onSessionChange: (l: (u: unknown) => void) => {
    listeners.add(l);
    return () => listeners.delete(l);
  },
}));

const { signedOutReason, useOnline, useSessionExpiryReason } = await import("./connectivity");
const { confirmLeave, UNSAVED_MESSAGE, useUnsavedGuard } = await import("./unsavedGuard");

function Probe() {
  useSessionExpiryReason();
  const location = useLocation();
  const online = useOnline();
  return (
    <p>
      {location.pathname}
      {location.search} · {signedOutReason(location.state) ?? "signed in"} · {online ? "online" : "offline"}
    </p>
  );
}

describe("session expiry", () => {
  it("tags the current URL with the reason when the session is lost by itself", () => {
    render(
      <MemoryRouter initialEntries={["/s/acme/stacks/net?tab=runs"]}>
        <Routes>
          <Route path="*" element={<Probe />} />
        </Routes>
      </MemoryRouter>,
    );
    expect(screen.getByText(/signed in/)).toHaveTextContent("/s/acme/stacks/net?tab=runs");
    act(() => listeners.forEach((l) => l(null)));
    expect(screen.getByText(/expired/)).toHaveTextContent("/s/acme/stacks/net?tab=runs · expired");
  });

  it("clears a stale reason once signed in again", () => {
    render(
      <MemoryRouter initialEntries={[{ pathname: "/runs/x", state: { signedOut: "expired" } }]}>
        <Routes>
          <Route path="*" element={<Probe />} />
        </Routes>
      </MemoryRouter>,
    );
    expect(screen.getByText(/runs\/x/)).toHaveTextContent("signed in");
  });

  it("follows the browser's offline and online events", () => {
    render(
      <MemoryRouter>
        <Probe />
      </MemoryRouter>,
    );
    const spy = vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    act(() => void window.dispatchEvent(new Event("offline")));
    expect(screen.getByText(/offline/)).toBeInTheDocument();
    spy.mockReturnValue(true);
    act(() => void window.dispatchEvent(new Event("online")));
    expect(screen.getByText(/· online/)).toBeInTheDocument();
    spy.mockRestore();
  });
});

function Guarded({ dirty }: { dirty: boolean }) {
  useUnsavedGuard(dirty);
  const { pathname } = useLocation();
  return (
    <>
      <p>at {pathname}</p>
      <Link to="/elsewhere">Elsewhere</Link>
    </>
  );
}

describe("unsaved guard", () => {
  const mount = (dirty: boolean) =>
    render(
      <MemoryRouter initialEntries={["/settings/users"]}>
        <Routes>
          <Route path="*" element={<Guarded dirty={dirty} />} />
        </Routes>
      </MemoryRouter>,
    );

  it("asks before an in-app link drops staged edits, and stays on Cancel", () => {
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    mount(true);
    fireEvent.click(screen.getByRole("link", { name: "Elsewhere" }));
    expect(confirm).toHaveBeenCalledWith(UNSAVED_MESSAGE);
    expect(screen.getByText("at /settings/users")).toBeInTheDocument();
    confirm.mockReturnValue(true);
    fireEvent.click(screen.getByRole("link", { name: "Elsewhere" }));
    expect(screen.getByText("at /elsewhere")).toBeInTheDocument();
    confirm.mockRestore();
  });

  it("does not ask when nothing is pending", () => {
    const confirm = vi.spyOn(window, "confirm");
    mount(false);
    fireEvent.click(screen.getByRole("link", { name: "Elsewhere" }));
    expect(confirm).not.toHaveBeenCalled();
    expect(screen.getByText("at /elsewhere")).toBeInTheDocument();
    confirm.mockRestore();
  });

  it("arms the browser's own prompt on reload or close", () => {
    mount(true);
    const e = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(e);
    expect(e.defaultPrevented).toBe(true);
  });

  it("answers navigations that are not links through confirmLeave", () => {
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(false);
    expect(confirmLeave()).toBe(true); // nothing pending: no question
    expect(confirm).not.toHaveBeenCalled();
    const { unmount } = mount(true);
    expect(confirmLeave()).toBe(false);
    expect(confirm).toHaveBeenCalledWith(UNSAVED_MESSAGE);
    unmount();
    expect(confirmLeave()).toBe(true);
    confirm.mockRestore();
  });
});
