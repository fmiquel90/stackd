import { useState, type ReactNode } from "react";
import { Plus } from "lucide-react";
import { Link } from "react-router-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  cloudApi,
  spaceAwsProfiles,
  type CloudIntegration,
  type CloudProfile,
  type CloudTestReport,
} from "@/api/resources";
import { useIsAdmin } from "@/auth/session";
import { Button } from "@/ui/Button";
import { Banner, EmptyState, Field, NativeSelect, Pill, Skeleton } from "@/ui/primitives";
import { ProblemBanner } from "@/ui/ProblemBanner";
import { TypeNameDialog } from "@/ui/TypeNameDialog";
import { Checked, ProfileRowsEditor, ProfilesTable } from "./AwsProfiles";
import { AwsSetupSection, PlanRoleTestResults, awsSetupKey } from "./CloudAwsSetup";
import {
  MAX_PROFILES,
  formFrom,
  inheritedProfiles,
  newRow,
  toPayload,
  validateCloudForm,
  type CloudForm,
  type ProfileRow,
} from "./cloudIntegrationModel";

// The environment's cloud integration (DESIGN §5.8, SPECS §10): OIDC default plan/apply roles, the
// state backend identity of an unmanaged backend, then the named AWS profiles — its own, and the ones
// it inherits from its space. Readable by every member; written by instance admins only, as the API
// enforces.

const ADMIN_ONLY = "Changing the cloud integration requires the instance admin role.";

export function CloudPanel({
  envId,
  envName,
  space,
  managedState,
  backendConfig,
}: {
  envId: string;
  envName: string;
  /** The env's space, whose profiles it inherits (SPECS §10.6); undefined while it loads. */
  space?: { id: string; name: string };
  /** The env's saved `managed_state`: a managed backend needs no AWS identity (SPECS §11). */
  managedState: boolean;
  backendConfig: Record<string, unknown> | null;
}) {
  const isAdmin = useIsAdmin();
  const [creating, setCreating] = useState(false);
  // What the last save or test of this visit says: the confirmation under Save, and whether the AWS
  // setup opens by itself (an integration just created, or a plan role AWS refused, is not working yet).
  const [saved, setSaved] = useState<"created" | "updated" | null>(null);
  const [setupOpen, setSetupOpen] = useState(false);
  const query = useQuery({ queryKey: ["cloud-integration", envId], queryFn: () => cloudApi.get(envId) });
  const spaceQuery = useQuery({
    queryKey: ["space-aws-profiles", space?.id],
    queryFn: () => spaceAwsProfiles.get(space!.id),
    enabled: !!space,
  });

  if (query.isLoading || spaceQuery.isLoading) return <Skeleton className="h-32 w-full" />;
  if (query.isError)
    return <ProblemBanner error={query.error} title="Could not load the cloud integration" />;
  if (spaceQuery.isError)
    return <ProblemBanner error={spaceQuery.error} title="Could not load the space's AWS profiles" />;
  const ci = query.data ?? null;
  const ofSpace = spaceQuery.data ?? {};
  const inherited = inheritedProfiles(ofSpace, ci);
  const inheritedList = space && Object.keys(inherited).length > 0 && (
    <InheritedProfiles profiles={inherited} space={space} />
  );

  if (!ci && !creating && inheritedList)
    return (
      <div className="flex flex-col gap-4">
        {inheritedList}
        <p className="text-[13px] text-muted">
          Code that names no profile gets no OIDC identity: it uses the static AWS credentials of this
          environment&apos;s variables, else the worker&apos;s own.
        </p>
        {isAdmin ? (
          <InheritedActions
            envId={envId}
            inherited={inherited}
            space={space}
            onConfigure={() => setCreating(true)}
          />
        ) : (
          <p className="text-[13px] text-muted">Read-only. {ADMIN_ONLY}</p>
        )}
      </div>
    );
  if (!ci && !creating)
    return (
      <EmptyState
        title="No cloud integration"
        action={
          isAdmin ? (
            <Button variant="primary" onClick={() => setCreating(true)}>
              Configure OIDC
            </Button>
          ) : (
            <p className="text-[13px] text-muted">{ADMIN_ONLY}</p>
          )
        }
      >
        Runs on this environment get no OIDC credentials: they use the static AWS credentials of its variables
        (a variable set such as <span className="font-data">aws-credentials</span>), else the worker&apos;s
        own.
      </EmptyState>
    );

  return (
    <div className="flex flex-col gap-3">
      {ci?.warnings.map((w) => (
        <Banner key={w.code} tone="decision" role="status" title="Static AWS credentials are ignored">
          <span className="font-data">{w.variables.join(", ")}</span> — {w.detail}
        </Banner>
      ))}
      {isAdmin ? (
        <CloudEditor
          key={ci?.id ?? "new"}
          envId={envId}
          envName={envName}
          ci={ci}
          ofSpace={ofSpace}
          space={space}
          managedState={managedState}
          backendProfile={"profile" in (backendConfig ?? {})}
          onClosed={() => {
            setCreating(false);
            setSaved(null);
            setSetupOpen(false);
          }}
          saved={saved}
          onSaved={(created) => {
            setSaved(created ? "created" : "updated");
            if (created) setSetupOpen(true);
          }}
          onTested={(report) => {
            if (!report.ok) setSetupOpen(true);
          }}
        />
      ) : (
        <CloudReadOnly ci={ci!} managedState={managedState} />
      )}
      {inheritedList}
      {ci && <AwsSetupSection envId={envId} open={setupOpen} onOpenChange={setSetupOpen} />}
    </div>
  );
}

/** The space's profiles this environment uses as they are. */
function InheritedProfiles({
  profiles,
  space,
}: {
  profiles: Record<string, CloudProfile>;
  space: { id: string; name: string };
}) {
  return (
    <section className="flex flex-col gap-2 pt-2">
      <h4 className="eyebrow">Inherited from space {space.name}</h4>
      <p className="text-[13px] text-muted">
        Every environment of the space gets these named profiles; its code uses the ones it names (
        <span className="font-data">profile = &quot;…&quot;</span>). A profile of the same name set here
        replaces the space&apos;s.{" "}
        <Link className="link" to={`/settings?section=aws-profiles&space=${encodeURIComponent(space.name)}`}>
          AWS profiles of {space.name}
        </Link>
      </p>
      <ProfilesTable profiles={profiles} />
    </section>
  );
}

function InheritedActions({
  envId,
  inherited,
  space,
  onConfigure,
}: {
  envId: string;
  inherited: Record<string, CloudProfile>;
  space?: { name: string };
  onConfigure: () => void;
}) {
  const test = useMutation({ mutationFn: () => cloudApi.test(envId) });
  return (
    <>
      <div className="flex flex-wrap items-center gap-2">
        <Button onClick={onConfigure}>Set roles for this environment</Button>
        <Button loading={test.isPending} onClick={() => test.mutate()}>
          Test plan roles
        </Button>
      </div>
      {test.data && <PlanRoleTestResults ci={null} inherited={inherited} space={space} report={test.data} />}
      {test.error && <ProblemBanner error={test.error} title="The test could not run" />}
    </>
  );
}

function StateNote({ managedState }: { managedState: boolean }) {
  return managedState ? (
    <p className="text-[13px] text-muted">
      State is managed by Stackd: Terraform reaches it through Stackd&apos;s HTTP backend with a per-job
      token, so it needs no AWS identity.
    </p>
  ) : null;
}

function CloudReadOnly({ ci, managedState }: { ci: CloudIntegration; managedState: boolean }) {
  return (
    <div className="flex flex-col gap-3">
      <dl className="grid grid-cols-[auto_1fr] gap-x-6 gap-y-2 text-[14px]">
        <dt className="text-muted">Provider</dt>
        <dd>AWS</dd>
        <dt className="text-muted">Plan role</dt>
        <dd className="font-data break-all">{ci.plan_role_arn ?? "none"}</dd>
        <dt className="text-muted">Apply role</dt>
        <dd className="font-data break-all">{ci.apply_role_arn ?? "none"}</dd>
        <dt className="text-muted">Region</dt>
        <dd className="font-data">{ci.region ?? "—"}</dd>
        <dt className="text-muted">Session duration</dt>
        <dd className="tabular-nums">{ci.session_duration} s</dd>
        {!managedState && (
          <>
            <dt className="text-muted">State backend identity</dt>
            <dd>{ci.state_profile ? `profile ${ci.state_profile}` : "none"}</dd>
          </>
        )}
      </dl>
      <StateNote managedState={managedState} />
      {Object.keys(ci.profiles).length > 0 && (
        <ProfilesTable
          profiles={ci.profiles}
          note={(name) =>
            name === ci.state_profile && !managedState && <Pill className="ml-2">State backend</Pill>
          }
        />
      )}
      <p className="text-[13px] text-muted">Read-only. {ADMIN_ONLY}</p>
    </div>
  );
}

function CloudEditor({
  envId,
  envName,
  ci,
  ofSpace,
  space,
  managedState,
  backendProfile,
  onClosed,
  saved = null,
  onSaved,
  onTested,
}: {
  envId: string;
  envName: string;
  ci: CloudIntegration | null;
  /** The profiles of the env's space. */
  ofSpace: Record<string, CloudProfile>;
  space?: { name: string };
  managedState: boolean;
  backendProfile: boolean;
  onClosed: () => void;
  /** The last save of this visit, confirmed under Save until the form changes again. */
  saved?: "created" | "updated" | null;
  onSaved?: (created: boolean) => void;
  onTested?: (report: CloudTestReport) => void;
}) {
  const qc = useQueryClient();
  const key = ["cloud-integration", envId];
  const [form, setForm] = useState<CloudForm>(() => formFrom(ci));
  const [touched, setTouched] = useState<Set<string>>(() => new Set());
  const touch = (name: string) => setTouched((t) => (t.has(name) ? t : new Set(t).add(name)));
  const set = (patch: Partial<CloudForm>) => setForm((f) => ({ ...f, ...patch }));
  const setRow = (id: number, patch: Partial<ProfileRow>) =>
    setForm((f) => ({ ...f, rows: f.rows.map((r) => (r.id === id ? { ...r, ...patch } : r)) }));

  const errors = validateCloudForm(form, { backendProfile });
  const invalid = Object.keys(errors).length;
  const dirty = !ci || JSON.stringify(toPayload(form)) !== JSON.stringify(toPayload(formFrom(ci)));

  const save = useMutation({
    mutationFn: () => cloudApi.put(envId, toPayload(form)),
    onSuccess: (next) => {
      onSaved?.(!ci);
      qc.setQueryData(key, next);
      void qc.invalidateQueries({ queryKey: awsSetupKey(envId) });
    },
  });
  const test = useMutation({ mutationFn: () => cloudApi.test(envId), onSuccess: (r) => onTested?.(r) });
  const remove = useMutation({
    mutationFn: () => cloudApi.remove(envId),
    onSuccess: () => {
      qc.setQueryData(key, null);
      onClosed();
    },
  });

  const stateRow = managedState ? undefined : form.rows.find((r) => r.id === form.stateRow);
  const tableRows = form.rows.filter((r) => r !== stateRow);
  const rowField = (r: ProfileRow, field: keyof Omit<ProfileRow, "id">, label: string) => (
    <Checked
      name={`row:${r.id}:${field}`}
      label={label}
      value={r[field]}
      errors={errors}
      touched={touched}
      onTouch={touch}
      onChange={(v) => setRow(r.id, { [field]: v })}
    />
  );
  const field = (
    name: "plan_role_arn" | "apply_role_arn" | "region" | "session_duration",
    label: string,
    help?: ReactNode,
    type?: string,
  ) => (
    <Checked
      name={name}
      label={label}
      value={form[name]}
      errors={errors}
      touched={touched}
      onTouch={touch}
      onChange={(v) => set({ [name]: v })}
      help={help}
      type={type}
    />
  );

  return (
    <form
      className="flex flex-col gap-4"
      onSubmit={(e) => {
        e.preventDefault();
        if (!invalid) save.mutate();
      }}
    >
      <div className="flex flex-col gap-3">
        <div className="flex items-center gap-2 text-[13px]">
          <span className="eyebrow">Provider</span>
          <Pill>AWS</Pill>
        </div>
        <div className="grid gap-3 md:grid-cols-2">
          {field("plan_role_arn", "Plan role ARN", "Assumed by plan jobs: read-only.")}
          {field("apply_role_arn", "Apply role ARN", "Assumed by applies and mutating commands.")}
          {field("region", "Region (optional)")}
          {field(
            "session_duration",
            "Session duration (seconds)",
            "Plan jobs are capped at 30 min, apply jobs at the apply window.",
            "number",
          )}
        </div>
      </div>

      <fieldset className="flex flex-col gap-2">
        <legend className="eyebrow mb-1.5">State backend identity</legend>
        {managedState ? (
          <StateNote managedState />
        ) : (
          <>
            <p className="text-[13px] text-muted">
              The identity <span className="font-data">init</span> uses to reach this environment&apos;s own
              backend, often in a shared account. It is passed last, as{" "}
              <span className="font-data">-backend-config=profile=&lt;name&gt;</span>: it wins over a profile
              in the repo&apos;s backend configuration, and an <span className="font-data">assume_role</span>{" "}
              there chains from it.
            </p>
            {stateRow ? (
              <div className="flex flex-col gap-3 rounded-base border border-line p-3">
                <div className="grid gap-3 md:grid-cols-2">
                  {rowField(stateRow, "name", "State profile name")}
                  {rowField(stateRow, "region", "State profile region (optional)")}
                  <div className="flex flex-col gap-1">
                    {rowField(stateRow, "plan_role_arn", "State plan role ARN")}
                    <span className="text-[13px] text-muted">
                      Reads the state and takes the lock: <span className="font-data">s3:GetObject</span>,{" "}
                      <span className="font-data">s3:ListBucket</span>, and Put/Delete on{" "}
                      <span className="font-data">&lt;key&gt;.tflock</span> (or the DynamoDB lock table).
                    </span>
                  </div>
                  <div className="flex flex-col gap-1">
                    {rowField(stateRow, "apply_role_arn", "State apply role ARN")}
                    <span className="text-[13px] text-muted">Also writes the state object.</span>
                  </div>
                </div>
                <p className="text-[13px] text-muted">
                  It is a named profile like those below: a{" "}
                  <span className="font-data">terraform_remote_state</span> block naming it reads with it too;
                  one naming no profile uses the default role.
                </p>
                <div>
                  <Button size="sm" variant="ghost" onClick={() => set({ stateRow: null })}>
                    Stop using it for the state
                  </Button>
                </div>
              </div>
            ) : (
              <div className="flex flex-wrap items-end gap-2">
                <p className="w-full text-[13px] text-muted">
                  None: <span className="font-data">init</span> uses the backend&apos;s own configuration,
                  else the default role.
                </p>
                {tableRows.some((r) => r.name.trim()) && (
                  <Field label="Use a profile">
                    <NativeSelect
                      value=""
                      onChange={(e) => e.target.value && set({ stateRow: Number(e.target.value) })}
                    >
                      <option value="">Choose…</option>
                      {tableRows
                        .filter((r) => r.name.trim())
                        .map((r) => (
                          <option key={r.id} value={r.id}>
                            {r.name}
                          </option>
                        ))}
                    </NativeSelect>
                  </Field>
                )}
                <Button
                  size="sm"
                  disabled={form.rows.length >= MAX_PROFILES}
                  icon={<Plus size={13} strokeWidth={1.75} aria-hidden />}
                  onClick={() => {
                    const row = newRow();
                    setForm((f) => ({ ...f, rows: [...f.rows, row], stateRow: row.id }));
                  }}
                >
                  New state profile
                </Button>
              </div>
            )}
            {errors.state && (
              <p role="alert" className="text-[13px] text-st-failed">
                {errors.state}
              </p>
            )}
          </>
        )}
      </fieldset>

      <fieldset className="flex flex-col gap-2">
        <legend className="eyebrow mb-1.5">Named AWS profiles</legend>
        <p className="text-[13px] text-muted">
          For Terraform that names a profile (<span className="font-data">profile = &quot;…&quot;</span> in a
          provider, a backend or a remote state): each name assumes its own plan or apply role with the
          run&apos;s token. Code that names no profile uses the default roles above; leave both empty when
          every provider and backend names a profile.
        </p>
        <ProfileRowsEditor
          rows={tableRows}
          total={form.rows.length}
          errors={errors}
          touched={touched}
          onTouch={touch}
          onChange={setRow}
          onAdd={() => set({ rows: [...form.rows, newRow()] })}
          onRemove={(id) =>
            setForm((f) => ({
              ...f,
              rows: f.rows.filter((x) => x.id !== id),
              stateRow: f.stateRow === id ? null : f.stateRow,
            }))
          }
          note={(r) =>
            r.id === form.stateRow ? (
              <Pill className="mt-1">State backend (unused: managed state)</Pill>
            ) : r.name.trim() in ofSpace ? (
              <Pill className="mt-1">Replaces the space&apos;s</Pill>
            ) : null
          }
        />
      </fieldset>

      <div className="flex flex-wrap items-center gap-2">
        <Button type="submit" variant="primary" loading={save.isPending} disabled={invalid > 0 || !dirty}>
          Save
        </Button>
        {ci ? (
          <>
            <Button loading={test.isPending} disabled={dirty} onClick={() => test.mutate()}>
              Test plan roles
            </Button>
            <TypeNameDialog
              trigger={<Button variant="ghost">Remove integration</Button>}
              title={`Remove the cloud integration of ${envName}`}
              consequence={
                <>
                  Runs on <span className="font-medium">{envName}</span> will no longer get OIDC credentials:
                  they fall back to the static AWS credentials of their variables, else the worker&apos;s own.
                  Its named profiles and state backend identity go with it
                  {Object.keys(ofSpace).length > 0 && "; the profiles of its space stay"}.
                </>
              }
              name={envName}
              confirmLabel="Remove integration"
              onConfirm={() => remove.mutateAsync()}
            />
          </>
        ) : (
          <Button variant="ghost" onClick={onClosed}>
            Cancel
          </Button>
        )}
      </div>
      {invalid > 0 && (
        <p className="text-[13px] text-muted">
          Save is blocked: {invalid} {invalid === 1 ? "field" : "fields"} to fill in or fix.
        </p>
      )}
      {invalid === 0 && ci && dirty && (
        <p className="text-[13px] text-muted">
          Unsaved changes. The test assumes the saved plan roles: save first.
        </p>
      )}
      {saved && ci && !dirty && !save.error && (
        <Banner tone="info" role="status" title={saved === "created" ? "Cloud integration saved" : "Saved"}>
          {saved === "created"
            ? "Runs on this environment get these roles from their next job. AWS must trust Stackd first: create the OIDC identity provider and the trust policies listed in AWS setup below, then test the plan roles."
            : "Runs on this environment use these roles from their next job. Test the plan roles to check that AWS accepts them."}
        </Banner>
      )}
      {save.error && <ProblemBanner error={save.error} title="The API refused the cloud integration" />}
      {test.data && ci && (
        <PlanRoleTestResults
          ci={ci}
          inherited={inheritedProfiles(ofSpace, ci)}
          space={space}
          report={test.data}
        />
      )}
      {test.error && <ProblemBanner error={test.error} title="The test could not run" />}
    </form>
  );
}
