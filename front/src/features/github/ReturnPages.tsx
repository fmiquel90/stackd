import { useEffect, useRef } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import { github } from "@/api/resources";
import type { GithubConnection } from "@/api/types";
import { useSpaces } from "@/app/SpaceContext";
import { useIsAdmin } from "@/auth/session";
import { Banner } from "@/ui/primitives";
import { ProblemBanner } from "@/ui/ProblemBanner";

// Where GitHub sends the browser back (DESIGN §5.12). Both pages act once on load, then move on.

/** Leave the SPA for a GitHub page (its own function so tests can replace it). */
export const leave = { to: (url: string) => window.location.assign(url) };

/** `/github/callback?code=&state=`: the App exists; exchange the code, then go and install it. */
export function GithubCallbackPage() {
  const [params, setParams] = useSearchParams();
  const code = params.get("code");
  const state = params.get("state");
  const sent = useRef(false); // the code works once: never sent twice, even by a double effect
  const finish = useMutation({
    mutationFn: github.finish,
    onSuccess: (app) => leave.to(app.install_url),
  });
  const { mutate } = finish;
  useEffect(() => {
    if (!code || !state || sent.current) return;
    sent.current = true;
    mutate({ code, state });
    setParams({}, { replace: true }); // the code leaves the address bar and the history
  }, [code, state, mutate, setParams]);

  if (finish.error)
    return (
      <div className="flex max-w-[72ch] flex-col items-start gap-3">
        <h1 className="text-title font-semibold">Connect GitHub</h1>
        <ProblemBanner error={finish.error} title="GitHub was not connected" />
        <Link className="link" to="/settings?section=github">
          Back to the GitHub connections
        </Link>
      </div>
    );
  if (finish.isIdle && (!code || !state))
    return (
      <div className="flex flex-col items-start gap-2">
        <h1 className="text-title font-semibold">Connect GitHub</h1>
        <p className="text-muted">This page only answers GitHub, right after an App is created.</p>
        <Link className="link" to="/settings?section=github">
          GitHub connections
        </Link>
      </div>
    );
  return (
    <p role="status" className="text-muted">
      Connected. Opening GitHub to choose the repositories Stackd may read…
    </p>
  );
}

/** `/github/installed`: the App was installed, or its repositories changed. What the URL says is not
 *  trusted — anyone can write it —: the API asks GitHub. */
export function GithubInstalledPage() {
  const [params] = useSearchParams();
  const requested = params.get("setup_action") === "request";
  const isAdmin = useIsAdmin();
  const { list: spaces, current, loading } = useSpaces();
  const navigate = useNavigate();
  const qc = useQueryClient();
  const done = useRef(false);
  const sync = useMutation({
    mutationFn: async () => {
      const apps = await github.list();
      // Only an admin records it; for anyone else GitHub's own event does.
      if (!isAdmin) return { apps, installed: [] };
      const missing = apps.filter((a) => !a.installed);
      const synced = await Promise.all(missing.map((a) => github.sync(a.id)));
      return { apps, installed: synced.filter((a) => a.installed) };
    },
    onSuccess: ({ apps, installed }: { apps: GithubConnection[]; installed: GithubConnection[] }) => {
      void qc.invalidateQueries({ queryKey: ["github"] });
      // The one just installed (new, or its App replaced), else the connection made last.
      const [last] = [...(installed.length ? installed : apps)].sort((a, b) =>
        b.created_at.localeCompare(a.created_at),
      );
      const space = spaces.find((s) => s.id === last?.space_id) ?? current;
      if (space) navigate(`/s/${encodeURIComponent(space.name)}/import`, { replace: true });
    },
  });
  const { mutate } = sync;
  useEffect(() => {
    if (requested || loading || done.current) return;
    done.current = true;
    mutate();
  }, [requested, loading, mutate]);

  if (requested)
    return (
      <Banner title="Waiting for an owner of the GitHub organization">
        GitHub asked them to approve the installation. Once they have, open{" "}
        <Link className="link" to="/settings?section=github">
          the GitHub connections
        </Link>{" "}
        and check the installation.
      </Banner>
    );
  if (sync.error) return <ProblemBanner error={sync.error} title="The installation could not be checked" />;
  return (
    <p role="status" className="text-muted">
      Checking the installation on GitHub…
    </p>
  );
}
