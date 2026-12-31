import { useState, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { TriangleAlert } from "lucide-react";
import { ApiError } from "@/api/client";
import {
  environments,
  hooksApi,
  runs,
  stacks,
  stateApi,
  tiers,
  users,
  workers,
  type EnvironmentPatch,
} from "@/api/resources";
import type { Environment, Run, TierDef, User, Worker } from "@/api/types";
import { CloudPanel } from "@/components/CloudPanel";
import { HooksPanel } from "@/components/HooksPanel";
import { NotificationsPanel } from "@/components/NotificationsPanel";
import { Checkbox, LabelsEditor } from "@/components/ui";
import { FieldHelp } from "@/features/stacks/FieldHelp";
import { slugError } from "@/features/stacks/validation";
import { shortId } from "@/lib/ids";
import { fourEyesOf } from "@/lib/permissions";
import { isActive } from "@/lib/runOutcome";
import { Button } from "@/ui/Button";
import { cn } from "@/ui/cn";
import { Banner, Field, HelpLink, Input, NativeSelect, Pill, Section } from "@/ui/primitives";
import { fieldError, ProblemBanner } from "@/ui/ProblemBanner";
import { TypeNameDialog } from "@/ui/TypeNameDialog";

// Environment settings (DESIGN §5.8), one sub-section at a time like the stack settings, Danger
// zone last. Friction on the safety switches (§5.7): anything that weakens a control — protected
// or second pair of eyes off, mock / fallback apply on, a tier that drops four-eyes or widens who
// may apply, managed state off while Stackd holds a state — asks for the env name with the effect
// spelled out. Turning a safety switch on has no friction.

type Form = EnvironmentPatch & { backend_config: Record<string, string>; labels: Record<string, string> };

export type EnvSettingsSub =
  "general" | "protections" | "state" | "variables" | "hooks" | "notifications" | "cloud" | "danger";

const SUBS: { key: EnvSettingsSub; label: string; form?: boolean; admin?: boolean }[] = [
  { key: "general", label: "General", form: true },
  { key: "protections", label: "Protections", form: true },
  { key: "state", label: "State", form: true },
  { key: "variables", label: "Variables & labels", form: true },
  { key: "hooks", label: "Hooks" },
  { key: "notifications", label: "Notifications" },
  { key: "cloud", label: "Cloud (OIDC)" },
  { key: "danger", label: "Danger zone", admin: true },
];

const toStrings = (o: Record<string, unknown> | null) =>
  Object.fromEntries(Object.entries(o ?? {}).map(([k, v]) => [k, String(v)]));

/** Repo var files (SPECS §3.4), one path per line: trimmed, blank lines dropped, order kept. */
export const parseVarFiles = (text: string) =>
  text
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);

const TEXTAREA =
  "min-h-16 w-full rounded-base border border-control bg-base px-3 py-2 font-data text-[13px] text-primary placeholder:text-muted disabled:cursor-not-allowed disabled:border-dashed disabled:text-muted";

/** A switch's label: its name, then what it does in muted text (v2.1). */
function Opt({ name, children }: { name: string; children?: ReactNode }) {
  return (
    <span>
      <span className="font-medium">{name}</span>
      {children && <span className="text-muted"> — {children}</span>}
    </span>
  );
}

/** A 422 for a field, also when it points inside it (`var_files › 1`). */
function errorFor(error: unknown, field: string): string | undefined {
  if (fieldError(error, field)) return fieldError(error, field);
  if (!(error instanceof ApiError) || !error.errors) return undefined;
  return error.errors.find((e) => e.loc.map(String).includes(field))?.msg;
}

export interface WeakeningContext {
  /** The env's current tier and the form's target tier (undefined: missing from the catalog). */
  currentTier: TierDef | undefined;
  targetTier: TierDef | undefined;
  /** Stackd holds a state for this env (true), none (false), or unknown (null — fail closed). */
  hasState: boolean | null;
  stateVersions?: number;
  /**
   * People who may confirm applies on the target tier and not on the current one, from the
   * instance users (admins only can list them); null when unknown.
   */
  widenedTo: string[] | null;
}

/** Four-eyes as the API computes it: tier flag (fail-closed when missing), protected, opt-in. */
function fourEyesOn(
  tier: TierDef | undefined,
  protectedFlag: boolean | undefined,
  secondPair: boolean | undefined,
  tierName: string,
) {
  return fourEyesOf(
    { triggered_by: "manual", trigger_user_id: null },
    {
      tier: tierName,
      protected: !!protectedFlag,
      require_second_pair_of_eyes: !!secondPair,
    } as Environment,
    tier,
  );
}

/** Changes that weaken a safety control, each with what it means (DESIGN §5.7). */
export function weakenings(env: Environment, f: Form, ctx: WeakeningContext): string[] {
  const out: string[] = [];
  const tierChanged = !!f.tier && f.tier !== env.tier;
  const before = fourEyesOn(ctx.currentTier, env.protected, env.require_second_pair_of_eyes, env.tier);
  const after = fourEyesOn(ctx.targetTier, f.protected, f.require_second_pair_of_eyes, f.tier ?? env.tier);
  if (env.protected && f.protected === false)
    out.push("not protected: autodeploy becomes possible and four-eyes no longer comes from the protection");
  if (before.required && !after.required) {
    out.push(
      tierChanged
        ? `tier ${f.tier} drops four-eyes: whoever triggers a run will be able to confirm it`
        : "no second pair of eyes: whoever triggers a run will be able to confirm it",
    );
  }
  if (tierChanged) {
    if (ctx.widenedTo === null)
      out.push(
        `who may confirm applies changes: approvers allowed on tier ${f.tier} (and not on ${env.tier}) will be able to`,
      );
    else if (ctx.widenedTo.length)
      out.push(
        `${ctx.widenedTo.length} more ${ctx.widenedTo.length === 1 ? "person" : "people"} will be able to confirm applies (allowed on ${f.tier}, not on ${env.tier}): ${ctx.widenedTo.slice(0, 5).join(", ")}${ctx.widenedTo.length > 5 ? "…" : ""}`,
      );
    if (ctx.targetTier?.repo_hooks_at_apply && !ctx.currentTier?.repo_hooks_at_apply)
      out.push(`the repository's own hooks (.stackd.yml) will run at apply on tier ${f.tier}`);
  }
  if (!env.allow_mock_apply && f.allow_mock_apply)
    out.push("mocked plans can be applied: an apply may use values that are not real");
  if (!env.allow_fallback_apply && f.allow_fallback_apply)
    out.push("fallback secrets can be applied: an apply may use a value that is not the real secret");
  if (env.managed_state && f.managed_state === false && ctx.hasState !== false)
    out.push(
      `managed state off: the state stays in Stackd${ctx.stateVersions ? ` (${ctx.stateVersions} versions)` : ""}; the next init uses the repository's backend — migrate the state to it first, or the next plan starts from an empty state`,
    );
  return out;
}

/** Instance users who may confirm on `target` and may not on `current` (approver/admin, enabled). */
export function widenedApprovers(people: User[], current: string, target: string): string[] {
  return people
    .filter((u) => !u.disabled && (u.role === "approver" || u.role === "admin"))
    .filter((u) => u.allowed_tiers.includes(target) && !u.allowed_tiers.includes(current))
    .map((u) => u.email);
}

/** True when an online worker of the env's space carries every label of the env (the claim's rule,
 *  SPECS §7.2). */
export function workerCarries(labels: Record<string, string>, list: Worker[], spaceId?: string): boolean {
  const want = Object.entries(labels);
  if (!want.length) return true;
  return list.some(
    (w) =>
      w.status !== "offline" &&
      (!spaceId || w.space_id === spaceId) &&
      want.every(([k, v]) => w.labels != null && k in w.labels && String(w.labels[k]) === v),
  );
}

export function EnvSettings({
  env,
  canWrite,
  isAdmin,
  onRenamed,
  onDeleted,
  sub: subParam,
  onSub,
  stackPath,
  space,
}: {
  env: Environment;
  canWrite: boolean;
  isAdmin: boolean;
  onRenamed: (name: string) => void;
  onDeleted: () => void;
  /** The sub-section shown (from the URL); General when absent or unknown. */
  sub?: string | null;
  onSub?: (sub: EnvSettingsSub) => void;
  /** The stack page, to link its settings (stack-level hooks). */
  stackPath?: string;
  /** The env's space, whose AWS profiles it inherits. */
  space?: { id: string; name: string };
}) {
  const qc = useQueryClient();
  const catalog = useQuery({ queryKey: ["tiers"], queryFn: tiers.list });
  const initial: Form = {
    name: env.name,
    tier: env.tier,
    branch: env.branch,
    protected: env.protected,
    autodeploy: env.autodeploy,
    require_second_pair_of_eyes: env.require_second_pair_of_eyes,
    managed_state: env.managed_state,
    allow_mock_apply: env.allow_mock_apply,
    allow_fallback_apply: env.allow_fallback_apply,
    drift_check_enabled: env.drift_check_enabled,
    locked: env.locked,
    backend_config_file: env.backend_config_file ?? "",
    backend_config: toStrings(env.backend_config),
    labels: toStrings(env.labels),
  };
  const [form, setForm] = useState<Form>(initial);
  const [varFiles, setVarFiles] = useState((env.var_files ?? []).join("\n"));
  const [confirming, setConfirming] = useState(false);
  const [ownSub, setOwnSub] = useState<EnvSettingsSub>("general");
  const subs = SUBS.filter((s) => !s.admin || isAdmin);
  const sub = subs.find((s) => s.key === (subParam ?? ownSub))?.key ?? "general";
  const setSub = (s: EnvSettingsSub) => (onSub ? onSub(s) : setOwnSub(s));
  const set = (patch: Partial<Form>) => setForm((f) => ({ ...f, ...patch }));

  const currentTier = catalog.data?.find((t) => t.name === env.tier);
  const targetTier = catalog.data?.find((t) => t.name === form.tier);
  const tierChanged = form.tier !== env.tier;
  // Only admins can list the instance's users: who a tier change lets confirm applies.
  const people = useQuery({
    queryKey: ["users"],
    queryFn: users.list,
    enabled: isAdmin && tierChanged,
    staleTime: 60_000,
  });
  const versions = useQuery({
    queryKey: ["state-versions", env.id],
    queryFn: () => stateApi.versions(env.id),
    enabled: env.managed_state && form.managed_state === false,
  });
  const weak = weakenings(env, form, {
    currentTier,
    targetTier,
    hasState: versions.data ? versions.data.length > 0 : null,
    stateVersions: versions.data?.length,
    widenedTo:
      isAdmin && people.data && form.tier ? widenedApprovers(people.data, env.tier, form.tier) : null,
  });
  const dirty =
    JSON.stringify({ ...form, var_files: parseVarFiles(varFiles) }) !==
    JSON.stringify({ ...initial, var_files: env.var_files ?? [] });

  const save = useMutation({
    mutationFn: () =>
      environments.update(env.id, {
        ...form,
        backend_config_file: form.backend_config_file || null,
        backend_config: Object.keys(form.backend_config).length ? form.backend_config : null,
        var_files: parseVarFiles(varFiles),
      }),
    onSuccess: (updated) => {
      qc.invalidateQueries({ queryKey: ["environments", env.stack_id] });
      qc.invalidateQueries({ queryKey: ["environment", env.id] });
      // Labels feed variable-set selectors: what the next run injects may have changed.
      qc.invalidateQueries({ queryKey: ["resolved-variables", env.id] });
      if (updated.name !== env.name) onRenamed(updated.name);
    },
  });

  const nameError =
    (form.name !== env.name ? slugError(form.name ?? "") : null) ?? errorFor(save.error, "name");
  const disabled = !canWrite;
  const current = subs.find((s) => s.key === sub)!;

  return (
    <div className="flex flex-col gap-5 lg:grid lg:grid-cols-[176px_minmax(0,1fr)] lg:gap-10">
      <nav aria-label="Environment settings" className="flex flex-wrap gap-1 lg:flex-col lg:self-start">
        {subs.map((x) => (
          <button
            key={x.key}
            type="button"
            aria-current={x.key === sub ? "page" : undefined}
            onClick={() => setSub(x.key)}
            className={cn(
              "rounded-base px-3 py-1.5 text-left text-ui",
              x.key === sub
                ? "bg-raised font-medium text-primary"
                : "text-muted hover:bg-raised/60 hover:text-primary",
              x.key === "danger" && "lg:mt-4",
            )}
          >
            {x.label}
          </button>
        ))}
      </nav>

      <div className="flex max-w-3xl min-w-0 flex-col gap-6">
        {current.form ? (
          <form
            className="flex flex-col gap-6"
            onSubmit={(e) => {
              e.preventDefault();
              if (nameError && form.name !== env.name) return;
              if (weak.length) setConfirming(true);
              else save.mutate();
            }}
          >
            {sub === "general" && (
              <Section title="General">
                <fieldset disabled={disabled} className="flex flex-wrap items-start gap-4">
                  <legend className="sr-only">General</legend>
                  <Field label="Name" help={<FieldHelp error={nameError} />}>
                    <Input
                      value={form.name ?? ""}
                      onChange={(e) => set({ name: e.target.value })}
                      aria-invalid={!!nameError || undefined}
                      required
                    />
                  </Field>
                  <Field
                    label="Tier"
                    help={
                      <FieldHelp
                        error={errorFor(save.error, "tier")}
                        help={
                          targetTier
                            ? targetTier.requires_four_eyes
                              ? `${targetTier.name} requires four-eyes.`
                              : `${targetTier.name} does not require four-eyes.`
                            : undefined
                        }
                      />
                    }
                  >
                    <NativeSelect value={form.tier ?? ""} onChange={(e) => set({ tier: e.target.value })}>
                      {(catalog.data ?? []).map((t) => (
                        <option key={t.name} value={t.name}>
                          {t.name}
                          {t.requires_four_eyes ? " (four-eyes)" : ""}
                        </option>
                      ))}
                    </NativeSelect>
                  </Field>
                  <Field label="Branch" help={<FieldHelp error={errorFor(save.error, "branch")} />}>
                    <Input
                      value={form.branch ?? ""}
                      onChange={(e) => set({ branch: e.target.value })}
                      required
                    />
                  </Field>
                </fieldset>
              </Section>
            )}

            {sub === "protections" && (
              <Section
                title="Protections"
                description={
                  <>
                    The tier decides who may confirm; these switches act on top of it.{" "}
                    <HelpLink topic="envSettings">What each setting does</HelpLink>
                  </>
                }
              >
                <EffectiveFourEyes
                  tier={targetTier}
                  tierName={form.tier ?? env.tier}
                  protectedFlag={form.protected}
                  secondPair={form.require_second_pair_of_eyes}
                />
                <fieldset disabled={disabled} className="flex flex-col gap-2.5">
                  <legend className="sr-only">Protections</legend>
                  <Checkbox
                    checked={!!form.protected}
                    onChange={(v) => set({ protected: v })}
                    label={<Opt name="Protected">confirmation always required, four-eyes</Opt>}
                  />
                  <Checkbox
                    checked={!!form.require_second_pair_of_eyes}
                    onChange={(v) => set({ require_second_pair_of_eyes: v })}
                    label={
                      <Opt name="Second pair of eyes">
                        the triggerer cannot confirm
                        {(targetTier?.requires_four_eyes || !targetTier || form.protected) &&
                        !form.require_second_pair_of_eyes
                          ? ` (already in force through ${targetTier?.requires_four_eyes || !targetTier ? `tier ${form.tier}` : "the protection"} — this switch keeps it if that changes)`
                          : ""}
                      </Opt>
                    }
                  />
                  <Checkbox
                    checked={!!form.autodeploy}
                    onChange={(v) => set({ autodeploy: v })}
                    label={<Opt name="Autodeploy">apply a clean plan without confirmation</Opt>}
                  />
                  <Checkbox
                    checked={!!form.allow_mock_apply}
                    onChange={(v) => set({ allow_mock_apply: v })}
                    label={
                      <Opt name="Allow applying mocked plans">
                        a mock stands in for an upstream output that does not exist yet
                      </Opt>
                    }
                  />
                  <Checkbox
                    checked={!!form.allow_fallback_apply}
                    onChange={(v) => set({ allow_fallback_apply: v })}
                    label={<Opt name="Allow applying with fallback secrets" />}
                  />
                  <Checkbox
                    checked={!!form.drift_check_enabled}
                    onChange={(v) => set({ drift_check_enabled: v })}
                    label={
                      <Opt name="Drift detection">a scheduled plan reports changes made outside Stackd</Opt>
                    }
                  />
                  <Checkbox
                    checked={!!form.locked}
                    onChange={(v) => set({ locked: v })}
                    label={
                      <Opt name="Lock this environment">
                        no plan nor apply starts until it is unlocked; a job already running goes on
                      </Opt>
                    }
                  />
                </fieldset>
              </Section>
            )}

            {sub === "state" && (
              <Section
                title="State"
                description={
                  <>
                    With managed state, Terraform talks to Stackd&apos;s HTTP backend, which stores, versions
                    and locks the state. Without it, the repository&apos;s own backend holds the state.{" "}
                    <HelpLink topic="managedState">Which to choose</HelpLink>
                  </>
                }
              >
                <fieldset disabled={disabled} className="flex flex-col gap-4">
                  <legend className="sr-only">State</legend>
                  <Checkbox
                    checked={!!form.managed_state}
                    onChange={(v) => set({ managed_state: v })}
                    label={<Opt name="Managed state">Stackd's HTTP backend holds the state</Opt>}
                  />
                  {env.managed_state && form.managed_state === false && (
                    <Banner tone="decision" title="The state does not move by itself">
                      {versions.isLoading
                        ? "Checking whether Stackd holds a state for this environment…"
                        : versions.data && versions.data.length === 0
                          ? "Stackd holds no state for this environment yet: the next init simply uses the repository's backend."
                          : `The state stays in Stackd${versions.data ? ` (${versions.data.length} versions)` : ""}; the next init uses the repository's backend. Migrate the state to it first, or the next plan starts from an empty state.`}
                    </Banner>
                  )}
                  {!form.managed_state && (
                    <>
                      <Field
                        label="Backend config file"
                        help={
                          <FieldHelp
                            error={errorFor(save.error, "backend_config_file")}
                            help="Repository-relative, passed as -backend-config at init."
                          />
                        }
                      >
                        <Input
                          value={form.backend_config_file ?? ""}
                          placeholder="path/to/backend.config"
                          onChange={(e) => set({ backend_config_file: e.target.value })}
                        />
                      </Field>
                      <Field
                        label="Backend config values"
                        help={
                          <FieldHelp
                            error={errorFor(save.error, "backend_config")}
                            help="Each passed as -backend-config=key=value."
                          />
                        }
                      >
                        <LabelsEditor
                          value={form.backend_config}
                          onChange={(backend_config) => set({ backend_config })}
                          keyPlaceholder="bucket / key / region…"
                        />
                      </Field>
                    </>
                  )}
                </fieldset>
              </Section>
            )}

            {sub === "variables" && (
              <Section title="Variables and labels">
                <fieldset disabled={disabled} className="flex flex-col gap-4">
                  <legend className="sr-only">Variables and labels</legend>
                  <Field
                    label="Variable files"
                    help={
                      <FieldHelp
                        error={errorFor(save.error, "var_files")}
                        help="The repository's own tfvars files, one per line, relative to the stack's project root. Passed in this order as -var-file to plan, import and refresh — a later file wins; Stackd's variables always win over them. A missing file fails the run."
                      />
                    }
                  >
                    <textarea
                      value={varFiles}
                      rows={2}
                      spellCheck={false}
                      placeholder={"path/to/env.tfvars\npath/to/shared.tfvars"}
                      onChange={(e) => setVarFiles(e.target.value)}
                      className={TEXTAREA}
                    />
                  </Field>
                  <Field
                    label="Labels"
                    help={
                      <FieldHelp
                        error={errorFor(save.error, "labels")}
                        help="Two roles: variable sets whose selector matches these labels apply here, and only a worker carrying every one of them can run this environment's jobs."
                      />
                    }
                  >
                    <LabelsEditor value={form.labels} onChange={(labels) => set({ labels })} />
                  </Field>
                  <WorkerRouting stackId={env.stack_id} labels={form.labels} />
                </fieldset>
              </Section>
            )}

            {save.error && <ProblemBanner error={save.error} title="Settings not saved" />}
            {save.isSuccess && !save.isPending && !dirty && (
              <p role="status" className="text-[14px] text-muted">
                Saved.
              </p>
            )}
            {canWrite && (
              <div className="flex flex-wrap items-center gap-3">
                <Button type="submit" variant="primary" loading={save.isPending}>
                  Save settings
                </Button>
                {dirty && (
                  <span className="text-[14px] text-muted">
                    Unsaved changes (kept while you switch sections).
                  </span>
                )}
              </div>
            )}
          </form>
        ) : (
          <>
            {dirty && canWrite && (
              <Banner
                title="Unsaved settings"
                action={
                  <Button size="sm" variant="secondary" onClick={() => setSub("general")}>
                    Back to the settings
                  </Button>
                }
              >
                Your changes to the environment's settings are not saved yet.
              </Banner>
            )}
            {sub === "hooks" && (
              <Section title="Hooks">
                <StackHooksNote stackId={env.stack_id} stackPath={stackPath} />
                <HooksPanel scope="environments" id={env.id} />
              </Section>
            )}
            {sub === "notifications" && (
              <Section title="Notifications">
                <NotificationsPanel scope="environments" id={env.id} />
              </Section>
            )}
            {sub === "cloud" && (
              <Section title="Cloud integration (OIDC)">
                <CloudPanel
                  envId={env.id}
                  envName={env.name}
                  space={space}
                  managedState={env.managed_state}
                  backendConfig={env.backend_config}
                />
              </Section>
            )}
            {sub === "danger" && isAdmin && <DangerZone env={env} onDeleted={onDeleted} />}
          </>
        )}
      </div>

      <TypeNameDialog
        trigger={null}
        open={confirming}
        onOpenChange={setConfirming}
        title={`Weaken the safety of ${env.name}?`}
        consequence={
          <ul className="list-disc pl-5">
            {weak.map((w) => (
              <li key={w} className="first-letter:uppercase">
                {w}
              </li>
            ))}
          </ul>
        }
        name={env.name}
        confirmLabel="Save these settings"
        variant="decision"
        onConfirm={() => save.mutateAsync()}
      />
    </div>
  );
}

/** What is in force, and why — so an unticked box never reads as "no four-eyes" (UX review §2.3). */
function EffectiveFourEyes({
  tier,
  tierName,
  protectedFlag,
  secondPair,
}: {
  tier: TierDef | undefined;
  tierName: string;
  protectedFlag: boolean | undefined;
  secondPair: boolean | undefined;
}) {
  const fe = fourEyesOn(tier, protectedFlag, secondPair, tierName);
  return (
    <p className="flex flex-wrap items-center gap-2 text-[14px]">
      <span className="font-medium">Four-eyes:</span>
      <Pill>{fe.required ? "On" : "Off"}</Pill>
      <span className="text-muted">
        {fe.required
          ? `required by ${fe.because.join(", ")} — whoever triggers a run cannot confirm it.`
          : "whoever triggers a run may confirm it."}
      </span>
    </p>
  );
}

/** Labels route runs too: warn when no online worker could take this environment's jobs. */
function WorkerRouting({ labels, stackId }: { labels: Record<string, string>; stackId: string }) {
  const list = useQuery({ queryKey: ["workers"], queryFn: workers.list, staleTime: 30_000 });
  const stackList = useQuery({ queryKey: ["stacks"], queryFn: stacks.list });
  const spaceId = stackList.data?.find((s) => s.id === stackId)?.space_id;
  if (!Object.keys(labels).length || !list.data) return null;
  if (workerCarries(labels, list.data, spaceId)) return null;
  const wanted = Object.entries(labels)
    .map(([k, v]) => `${k}=${v}`)
    .join(", ");
  return (
    <Banner tone="decision" role="status" title="No online worker of this space carries these labels">
      Runs of this environment will wait in the queue until a worker labelled{" "}
      <span className="font-data">{wanted}</span> is online (a worker pool's labels, or the worker's own).
      Remove a label, or{" "}
      <Link to="/workers" className="cell-link underline">
        add it to a worker pool
      </Link>
      .
    </Banner>
  );
}

/** Stack-level hooks run on every environment of the stack: say so where the env's hooks are. */
function StackHooksNote({ stackId, stackPath }: { stackId: string; stackPath?: string }) {
  const hooks = useQuery({
    queryKey: ["hooks", "stacks", stackId],
    queryFn: () => hooksApi.list("stacks", stackId),
  });
  if (!hooks.data?.length) return null;
  return (
    <p className="text-[14px]">
      {hooks.data.length === 1
        ? "A stack-level hook also runs"
        : `${hooks.data.length} stack-level hooks also run`}{" "}
      on this environment:{" "}
      {hooks.data.map((h, i) => (
        <span key={h.id}>
          {i > 0 && ", "}
          <span className="font-medium">{h.name}</span>{" "}
          <span className="font-data text-[13px] text-muted">{h.stage}</span>
        </span>
      ))}
      .{" "}
      {stackPath && (
        <Link to={`${stackPath}?tab=settings&sub=hooks`} className="link">
          Edit them in the stack settings
        </Link>
      )}
    </p>
  );
}

/**
 * Deleting an env forgets it — it destroys nothing in the cloud. Say so, say what goes, and check for
 * an active run before asking for the typed name (the API refuses then anyway).
 */
function DangerZone({ env, onDeleted }: { env: Environment; onDeleted: () => void }) {
  const qc = useQueryClient();
  const runList = useQuery({ queryKey: ["env-runs", env.id], queryFn: () => runs.list(env.id) });
  const versions = useQuery({
    queryKey: ["state-versions", env.id],
    queryFn: () => stateApi.versions(env.id),
    enabled: env.managed_state,
  });
  const [open, setOpen] = useState(false);
  const [checking, setChecking] = useState(false);
  const [blocker, setBlocker] = useState<Run | null>(null);

  const start = async () => {
    setChecking(true);
    try {
      const fresh = await qc.fetchQuery({
        queryKey: ["env-runs", env.id],
        queryFn: () => runs.list(env.id),
        staleTime: 0,
      });
      const active = fresh.find((r) => isActive(r.state) && r.state !== "queued") ?? null;
      setBlocker(active);
      if (!active) setOpen(true);
    } catch {
      setOpen(true); // the API still refuses an active run: do not block on a failed pre-check
    } finally {
      setChecking(false);
    }
  };

  const runCount = runList.data?.length;
  const stateCount = versions.data?.length;
  const remove = () =>
    environments.remove(env.id).then(() => {
      qc.invalidateQueries({ queryKey: ["environments", env.stack_id] });
      onDeleted();
    });

  const whatGoes = [
    runCount !== undefined ? `${runCount} ${runCount === 1 ? "run" : "runs"}` : "its runs",
    env.managed_state
      ? stateCount !== undefined
        ? `${stateCount} state ${stateCount === 1 ? "version" : "versions"}`
        : "its state history"
      : null,
  ]
    .filter(Boolean)
    .join(" and ");

  return (
    <section
      aria-labelledby="danger-title"
      className="flex flex-col gap-3 rounded-base border border-st-failed px-5 py-4"
    >
      <h2 id="danger-title" className="text-section font-semibold">
        Danger zone
      </h2>
      <p className="text-[14px]">
        Deleting <span className="font-medium">{env.name}</span> removes it from Stackd with {whatGoes}.{" "}
        <span className="font-medium">Cloud resources are not destroyed</span>: Stackd only forgets them. To
        remove them, plan a destroy and apply it first. This cannot be undone.
      </p>
      {blocker && (
        <Banner
          tone="failed"
          role="alert"
          title="A run is in progress on this environment"
          icon={<TriangleAlert size={16} strokeWidth={1.5} className="text-st-failed" aria-hidden />}
        >
          Cancel or discard{" "}
          <Link to={`/runs/${blocker.id}`} className="link">
            run <span className="font-data">{shortId(blocker.id)}</span>
          </Link>
          , or let it finish, before deleting the environment.
        </Banner>
      )}
      <div>
        <Button variant="danger" loading={checking} onClick={() => void start()}>
          Delete environment {env.name}
        </Button>
      </div>
      <TypeNameDialog
        trigger={null}
        open={open}
        onOpenChange={setOpen}
        title={`Delete ${env.name}`}
        consequence={
          <>
            <p>
              Removes this environment with {whatGoes}
              {env.managed_state ? "" : " (the state stays in your own backend)"}.
            </p>
            <p className="mt-2 font-medium">Cloud resources are not destroyed by Stackd.</p>
          </>
        }
        name={env.name}
        confirmLabel={`Delete ${env.name}`}
        onConfirm={remove}
      />
    </section>
  );
}
