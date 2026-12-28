import { QueryError } from "@/ui/ProblemBanner";
import { Button } from "@/ui/Button";
import { Banner } from "@/ui/primitives";
import { Brand } from "./Brand";

// The session could not be checked at boot (rate limit, API down, no network). That is not a
// sign-out: showing the login page instead would say something untrue (DESIGN §6). A session
// the API refuses goes to the login page as before.

export function SessionUnavailable({
  error,
  retrying,
  onRetry,
  onSignIn,
}: {
  /** Null while the request is held back because the browser is offline: it resumes by itself. */
  error: unknown;
  retrying: boolean;
  onRetry: () => void;
  onSignIn: () => void;
}) {
  return (
    <main className="flex min-h-full items-center justify-center bg-base p-4">
      <div className="flex w-full max-w-[420px] flex-col gap-6 rounded-base border border-line bg-surface p-8 max-md:p-5">
        <h1>
          <Brand markSize={26} textClass="text-[24px]" />
        </h1>
        {error ? (
          <QueryError error={error} title="Your session could not be checked.">
            <span className="block">You have not been signed out.</span>
          </QueryError>
        ) : (
          <Banner tone="failed" role="alert" title="You are offline.">
            Stackd opens as soon as the connection is back. You have not been signed out.
          </Banner>
        )}
        <div className="flex flex-wrap gap-2">
          {!!error && (
            <Button variant="primary" loading={retrying} onClick={onRetry}>
              Retry
            </Button>
          )}
          <Button variant="ghost" onClick={onSignIn}>
            Go to sign-in
          </Button>
        </div>
      </div>
    </main>
  );
}
