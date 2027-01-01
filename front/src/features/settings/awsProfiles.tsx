import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ApiError } from "@/api/client";
import { spaceAwsProfiles, tiers as tiersApi, type CloudProfile } from "@/api/resources";
import type { Space } from "@/api/types";
import { useUnsavedGuard } from "@/app/unsavedGuard";
import { useIsAdmin } from "@/auth/session";
import { ProfileRowsEditor, ProfilesTable } from "@/components/AwsProfiles";
import { AwsSetupBody } from "@/components/CloudAwsSetup";
import {
  newRow,
  rowsFrom,
  rowsPayload,
  validateRows,
  type ProfileRow,
} from "@/components/cloudIntegrationModel";
import { Button } from "@/ui/Button";
import { Banner, Checkbox, Skeleton } from "@/ui/primitives";
import { ProblemBanner, QueryError } from "@/ui/ProblemBanner";
import { Section } from "./Section";

// The named AWS profiles of a space (DESIGN §5.10, SPECS §10.6): declared once, inherited by every
// environment. Any member reads them; an instance admin edits the set, saved whole.

export function SpaceAwsProfiles({ space }: { space: Space }) {
  const isAdmin = useIsAdmin();
  const query = useQuery({
    queryKey: ["space-aws-profiles", space.id],
    queryFn: () => spaceAwsProfiles.get(space.id),
  });
  const profiles = query.data;
  return (
    <Section
      id="aws-profiles"
      title={`AWS profiles of ${space.name}`}
      help={
        <>
          The profiles your Terraform names (<span className="font-data">profile = &quot;…&quot;</span> in a
          provider, a backend or a remote state), each with the roles its runs assume. Every environment of
          the space gets them: nothing to set per environment, unless one needs other roles under the same
          name (its Settings → Cloud integration).
        </>
      }
    >
      {query.isLoading && <Skeleton className="h-32 w-full max-w-[960px]" />}
      {query.isError && <QueryError error={query.error} onRetry={() => query.refetch()} />}
      {profiles && (
        <div className="flex max-w-[1100px] flex-col gap-5">
          {isAdmin ? (
            <Editor space={space} profiles={profiles} />
          ) : (
            <>
              {Object.keys(profiles).length > 0 ? (
                <ProfilesTable profiles={profiles} />
              ) : (
                <p className="text-muted">No AWS profile in {space.name} yet.</p>
              )}
              <p className="text-[13px] text-muted">
                Read-only. Changing AWS profiles requires the instance admin role.
              </p>
            </>
          )}
          {Object.keys(profiles).length > 0 && <Setup space={space} profiles={profiles} />}
        </div>
      )}
    </Section>
  );
}

/** One text per set: the API does not promise the order of the names. */
const canonical = (profiles: Record<string, CloudProfile>) =>
  JSON.stringify(
    Object.keys(profiles)
      .sort()
      .map((n) => [n, profiles[n].plan_role_arn, profiles[n].apply_role_arn, profiles[n].region ?? null]),
  );

function Editor({ space, profiles }: { space: Space; profiles: Record<string, CloudProfile> }) {
  const qc = useQueryClient();
  // The set the rows were edited from.
  const [baseline, setBaseline] = useState(profiles);
  const [rows, setRows] = useState<ProfileRow[]>(() => rowsFrom(profiles));
  const [touched, setTouched] = useState<Set<string>>(() => new Set());
  const errors = validateRows(rows);
  const invalid = Object.keys(errors).length;
  const edited = canonical(rowsPayload(rows));
  const dirty = rows.length !== Object.keys(baseline).length || edited !== canonical(baseline);
  const reload = () => {
    setBaseline(profiles);
    setRows(rowsFrom(profiles));
    setTouched(new Set());
  };
  // The stored set moved on: a refetch after a cached render, an import, another admin. Without edits
  // the form follows it; with edits the save, which replaces the whole set, would undo that change.
  const outdated = canonical(profiles) !== canonical(baseline);
  if (outdated && (!dirty || edited === canonical(profiles))) reload();
  useUnsavedGuard(dirty);
  const save = useMutation({
    mutationFn: () => spaceAwsProfiles.put(space.id, rowsPayload(rows), baseline),
    onSuccess: (next) => {
      qc.setQueryData(["space-aws-profiles", space.id], next);
      setBaseline(next);
      setRows(rowsFrom(next));
      setTouched(new Set());
    },
    onError: (e) => {
      if (e instanceof ApiError && e.status === 409)
        void qc.invalidateQueries({ queryKey: ["space-aws-profiles", space.id], exact: true });
    },
  });
  const removed = Object.keys(baseline).filter((name) => !rows.some((r) => r.name.trim() === name));
  return (
    <form
      className="flex flex-col gap-3"
      onSubmit={(e) => {
        e.preventDefault();
        if (!invalid && !outdated) save.mutate();
      }}
    >
      {rows.length === 0 && <p className="text-muted">No AWS profile in {space.name}.</p>}
      <ProfileRowsEditor
        rows={rows}
        errors={errors}
        touched={touched}
        onTouch={(name) => setTouched((t) => (t.has(name) ? t : new Set(t).add(name)))}
        onChange={(id, patch) => setRows((rs) => rs.map((r) => (r.id === id ? { ...r, ...patch } : r)))}
        onAdd={() => setRows((rs) => [...rs, newRow()])}
        onRemove={(id) => setRows((rs) => rs.filter((r) => r.id !== id))}
      />
      {removed.length > 0 && (
        <Banner tone="decision" role="status" title="Removing a profile stops the code that names it">
          <span className="font-data">{removed.join(", ")}</span> — in every environment of {space.name} that
          does not define it itself, the next run naming it fails.
        </Banner>
      )}
      {outdated && (
        <Banner
          tone="decision"
          role="status"
          title="These profiles changed while you were editing"
          action={
            <Button
              onClick={() => {
                save.reset();
                reload();
              }}
            >
              Discard my changes and load them
            </Button>
          }
        >
          Someone else saved or imported AWS profiles in {space.name}. Saving yours would undo that: load the
          current ones, then make your changes again.
        </Banner>
      )}
      <div>
        <Button
          type="submit"
          variant="primary"
          loading={save.isPending}
          disabled={invalid > 0 || !dirty || outdated}
        >
          Save
        </Button>
      </div>
      {invalid > 0 && (
        <p className="text-[13px] text-muted">
          Save is blocked: {invalid} {invalid === 1 ? "field" : "fields"} to fill in or fix.
        </p>
      )}
      {save.isSuccess && !dirty && (
        <Banner tone="info" role="status" title="Saved">
          Runs of {space.name} use these roles from their next job. AWS must trust Stackd for each of them:
          see AWS setup below. An environment&apos;s Settings → Cloud integration tests its plan roles.
        </Banner>
      )}
      {save.error && !outdated && <ProblemBanner error={save.error} title="The API refused the profiles" />}
    </form>
  );
}

/** The IAM documents for the tiers picked: nothing says which tiers a profile serves, so none is assumed. */
function Setup({ space, profiles }: { space: Space; profiles: Record<string, CloudProfile> }) {
  const [open, setOpen] = useState(false);
  const [picked, setPicked] = useState<string[]>([]);
  const catalog = useQuery({ queryKey: ["tiers"], queryFn: tiersApi.list, enabled: open });
  const query = useQuery({
    queryKey: ["space-aws-profiles", space.id, "aws-setup", picked, profiles],
    queryFn: () => spaceAwsProfiles.awsSetup(space.id, picked),
    enabled: open && picked.length > 0,
  });
  const names = [...(catalog.data ?? [])].sort((a, b) => a.position - b.position).map((t) => t.name);
  return (
    <details
      className="rounded-base border border-line px-3 py-2"
      open={open}
      onToggle={(e) => setOpen((e.target as HTMLDetailsElement).open)}
    >
      <summary className="min-h-6 cursor-pointer py-1 text-[14px] font-semibold">AWS setup</summary>
      <div className="mt-2 flex flex-col gap-3">
        <p className="text-[13px] text-muted">
          What AWS needs for the saved profiles: the OIDC identity provider of each account, and a trust
          policy per role. Pick the tiers allowed to assume a role, then copy that role&apos;s policy.
        </p>
        <fieldset className="flex flex-wrap items-center gap-x-4 gap-y-2">
          <legend className="eyebrow mb-1.5">Tiers</legend>
          {names.map((t) => (
            <label key={t} className="flex items-center gap-2 text-ui">
              <Checkbox
                checked={picked.includes(t)}
                onChange={(e) => setPicked((p) => (e.target.checked ? [...p, t] : p.filter((x) => x !== t)))}
              />
              {t}
            </label>
          ))}
        </fieldset>
        {catalog.isError && <ProblemBanner error={catalog.error} title="Could not load the tiers" />}
        {query.isLoading && <Skeleton className="h-24 w-full" />}
        {query.isError && <ProblemBanner error={query.error} title="Could not generate the AWS setup" />}
        {query.data && picked.length > 0 && <AwsSetupBody setup={query.data} />}
      </div>
    </details>
  );
}
