import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { github } from "@/api/resources";
import type { GithubConnection, Space } from "@/api/types";
import { useSpaces } from "@/app/SpaceContext";
import { ConnectGithub, postManifest } from "@/features/github/ConnectGithub";
import { Button } from "@/ui/Button";
import { ConfirmPopover } from "@/ui/ConfirmPopover";
import { Dialog, DialogContent } from "@/ui/overlays";
import { Field, NativeSelect, Skeleton } from "@/ui/primitives";
import { ProblemBanner, QueryError } from "@/ui/ProblemBanner";
import { Section } from "./Section";

// GitHub connections (DESIGN §5.10, §5.12) — instance admin. One App per GitHub account; its key is
// never shown. What it may read is chosen on GitHub, so the row links there.

/** For an App deleted on GitHub, or whose key leaked: a new one for the same account. The stacks name
 *  the account, so they keep working once it is installed. */
function ReplaceApp({ connection: c }: { connection: GithubConnection }) {
  const [account, setAccount] = useState<"organization" | "personal">("organization");
  const replace = useMutation({
    mutationFn: () =>
      github.start({ organization: account === "organization" ? c.owner : null, replace_app_id: c.id }),
    onSuccess: postManifest,
  });
  return (
    <form
      className="flex flex-col gap-4"
      onSubmit={(e) => {
        e.preventDefault();
        replace.mutate();
      }}
    >
      <Field label="Account type" help={`Where GitHub creates the new App: it must be ${c.owner}.`}>
        <NativeSelect
          value={account}
          onChange={(e) => {
            setAccount(e.target.value as typeof account);
            replace.reset();
          }}
        >
          <option value="organization">Organization {c.owner}</option>
          <option value="personal">My personal account</option>
        </NativeSelect>
      </Field>
      {replace.error && <ProblemBanner error={replace.error} title="The App was not replaced" />}
      <div>
        <Button type="submit" variant="primary" loading={replace.isPending || replace.isSuccess}>
          Create the new App on GitHub
        </Button>
      </div>
    </form>
  );
}

function ConnectionRow({ connection: c, spaces }: { connection: GithubConnection; spaces: Space[] }) {
  const qc = useQueryClient();
  const onSuccess = () => qc.invalidateQueries({ queryKey: ["github"] });
  const sync = useMutation({ mutationFn: () => github.sync(c.id), onSuccess });
  const move = useMutation({
    mutationFn: (spaceId: string) => github.update(c.id, { space_id: spaceId || null }),
    onSuccess,
  });
  const remove = useMutation({ mutationFn: () => github.remove(c.id), onSuccess });
  const [replacing, setReplacing] = useState(false);
  const error = sync.error ?? move.error ?? remove.error;
  return (
    <li className="flex flex-col gap-2 py-3">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <a className="link font-medium" href={c.html_url}>
          {c.owner}
        </a>
        <span className="text-[13px]">
          {c.installed ? (
            <span className="text-st-finished">✓ Installed</span>
          ) : (
            <span className="text-st-decision">◐ Not installed</span>
          )}
          <span className="text-muted">
            {c.receives_webhooks
              ? " · pushes and pull requests received"
              : " · no webhook: GitHub cannot reach this instance, so new commits are polled"}
          </span>
        </span>
        <span className="ml-auto flex flex-wrap items-center gap-2">
          <NativeSelect
            aria-label={`Spaces that can use ${c.owner}`}
            value={c.space_id ?? ""}
            disabled={move.isPending}
            onChange={(e) => move.mutate(e.target.value)}
          >
            <option value="">Every space</option>
            {spaces.map((s) => (
              <option key={s.id} value={s.id}>
                Space {s.name}
              </option>
            ))}
          </NativeSelect>
          <Button size="sm" loading={sync.isPending} onClick={() => sync.mutate()}>
            Check installation
          </Button>
          <Button size="sm" variant="ghost" onClick={() => setReplacing(true)}>
            Replace App…
          </Button>
          <ConfirmPopover
            trigger={
              <Button size="sm" variant="ghost" loading={remove.isPending}>
                Disconnect…
              </Button>
            }
            question={`Stackd forgets the key of the ${c.owner} App. The App itself stays on GitHub until you delete it there.`}
            confirmLabel={`Disconnect ${c.owner}`}
            onConfirm={() => remove.mutate()}
          />
        </span>
      </div>
      <a className="link self-start text-[14px]" href={c.install_url}>
        Choose the repositories it may read on GitHub
      </a>
      <Dialog open={replacing} onOpenChange={setReplacing}>
        {replacing && (
          <DialogContent
            title={`Replace the ${c.owner} App`}
            description="For an App deleted on GitHub, or whose key leaked. Its stacks stay connected: their runs work again once the new App is installed on the same repositories. If the App was only uninstalled or suspended, restore it on GitHub and check the installation instead."
          >
            <ReplaceApp connection={c} />
          </DialogContent>
        )}
      </Dialog>
      {error && <ProblemBanner error={error} title={`${c.owner} was not changed`} />}
    </li>
  );
}

export function GithubConnections() {
  const { list: spaces } = useSpaces();
  const connections = useQuery({ queryKey: ["github"], queryFn: github.list });
  return (
    <Section
      id="github"
      title="GitHub"
      help="Each GitHub account connects through an App of its own. Stackd uses it to read repositories with tokens that expire within the hour, and to report plans on pull requests."
    >
      {connections.isError ? (
        <QueryError
          error={connections.error}
          title="The GitHub connections could not be loaded"
          onRetry={() => connections.refetch()}
        />
      ) : !connections.data ? (
        <Skeleton className="h-16 w-full max-w-[720px]" />
      ) : (
        connections.data.length > 0 && (
          <ul className="flex flex-col divide-y divide-line border-y border-line">
            {connections.data.map((c) => (
              <ConnectionRow key={c.id} connection={c} spaces={spaces} />
            ))}
          </ul>
        )
      )}
      <div className="flex flex-col gap-4">
        <h3 className="font-semibold">Connect an account</h3>
        <ConnectGithub spaces={spaces} />
      </div>
    </Section>
  );
}
