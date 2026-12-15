import { Component, type ReactNode } from "react";
import { useLocation } from "react-router-dom";
import { Button } from "./Button";
import { Banner } from "./primitives";

// A render error (an unexpected payload shape, a missing catalog entry) replaces the failing part of
// the screen with a short message and a retry, instead of unmounting the whole app. The boundary
// resets itself when `resetKey` changes (the route's path, the run being shown). React itself
// reports the caught error to the console.

export interface ErrorBoundaryProps {
  children: ReactNode;
  /** What failed, for the message: "The logs", "This page"… */
  what: string;
  resetKey?: unknown;
}

/** A route chunk that failed to download (offline, a deploy replaced the old chunks). */
export function isChunkLoadError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return (
    error.name === "ChunkLoadError" ||
    /failed to fetch dynamically imported module|error loading dynamically imported module|importing a module script failed|unable to preload css/i.test(
      error.message,
    )
  );
}

export class ErrorBoundary extends Component<ErrorBoundaryProps, { error: Error | null }> {
  state: { error: Error | null } = { error: null };

  static getDerivedStateFromError(error: unknown) {
    return { error: error instanceof Error ? error : new Error(String(error)) };
  }

  componentDidUpdate(prev: ErrorBoundaryProps) {
    if (this.state.error && prev.resetKey !== this.props.resetKey) this.setState({ error: null });
  }

  render() {
    const { error } = this.state;
    if (!error) return this.props.children;
    if (isChunkLoadError(error))
      // React.lazy keeps the rejected import: only a reload fetches the page's code again.
      return (
        <Banner
          tone="failed"
          role="alert"
          title="Stackd could not load this page — check your connection."
          action={
            <Button size="sm" onClick={() => window.location.reload()}>
              Retry
            </Button>
          }
        >
          {navigator.onLine === false
            ? "You are offline. Retry once the connection is back."
            : "The page's code did not download. Retry reloads the page."}
        </Banner>
      );
    return (
      <Banner
        tone="failed"
        role="alert"
        title={`${this.props.what} failed to display.`}
        action={
          <Button size="sm" onClick={() => this.setState({ error: null })}>
            Retry
          </Button>
        }
      >
        <span className="font-data text-[13px]">{error.message || error.name}</span>
      </Banner>
    );
  }
}

/** Around the routes: the shell stays usable, and navigating away leaves the crashed page behind. */
export function RouteErrorBoundary({ children }: { children: ReactNode }) {
  const { pathname } = useLocation();
  return (
    <ErrorBoundary what="This page" resetKey={pathname}>
      {children}
    </ErrorBoundary>
  );
}
