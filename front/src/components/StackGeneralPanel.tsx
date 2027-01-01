import { useState } from "react";
import { useMutation, useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate } from "react-router-dom";
import { runs, type StackPatch, stacks } from "@/api/resources";
import { refreshEnvironments } from "@/features/data/spaceEnvs";
import type { RepoAuthKind, Run, Stack, Tool } from "@/api/types";
import { FieldHelp } from "@/features/stacks/FieldHelp";
import { repoUrlError, slugError } from "@/features/stacks/validation";
import { summarizeEnv } from "@/lib/envSummary";
import { shortId } from "@/lib/ids";
import { isActive } from "@/lib/runOutcome";
import { Banner } from "@/ui/primitives";
import { fieldError, ProblemBanner } from "@/ui/ProblemBanner";
import { useSpaces } from "@/app/SpaceContext";
import { useIsAdmin, useSession } from "@/auth/session";
import { Button as UiButton } from "@/ui/Button";
import { TypeNameDialog } from "@/ui/TypeNameDialog";
import { Field as HelpField } from "@/ui/primitives";
import { Button, Field, LabelsEditor, Select, TextInput } from "@/components/ui";

// Deleting a stack cascades its environments, runs and state — high impact, so it sits behind the
// typed name (DESIGN §5.7 friction table). It forgets the infrastructure, it does not destroy it:
// the dialog says so, says what goes, and checks for an active run before asking for the name.
function DeleteStackPanel({ stackId, name }: { stackId: string; name: string }) {
  const qc = useQueryClient();
  const navigate = useNavigate();
  const { spacePath } = useSpaces();
  const envs = useQuery({ queryKey: ["environments", stackId], queryFn: () => stacks.environments(stackId) });
  const envList = envs.data ?? [];
  const runQueries = useQueries({
    queries: envList.map((e) => ({ queryKey: ["env-runs", e.id], queryFn: () => runs.list(e.id) })),
  });
  const [open, setOpen] = useState(false);
  const [checking, setChecking] = useState(false);
  const [blocker, setBlocker] = useState<{ run: Run; env: string } | null>(null);
  const applied = envList.filter((e, i) => summarizeEnv(e, runQueries[i]?.data ?? []).deployedSha).length;
  const runsKnown = runQueries.every((q) => q.data);

  const start = async () => {
    setChecking(true);
    setBlocker(null);
    try {
      for (const e of envList) {
        const list = await qc.fetchQuery({
          queryKey: ["env-runs", e.id],
          queryFn: () => runs.list(e.id),
          staleTime: 0,
        });
        const active = list.find((r) => isActive(r.state) && r.state !== "queued");
        if (active) {
          setBlocker({ run: active, env: e.name });
          return;
        }
      }
      setOpen(true);
    } catch {
      setOpen(true); // the API refuses an active run anyway: never block on a failed pre-check
    } finally {
      setChecking(false);
    }
  };

  const envCount = envs.data
    ? `${envList.length} ${envList.length === 1 ? "environment" : "environments"}`
    : "every environment";
  const states =
    runsKnown && envs.data
      ? applied
        ? `, ${applied} of them with an applied state`
        : ", none of them applied yet"
      : "";
  return (
    <section
      aria-labelledby="stack-danger"
      className="flex flex-col gap-3 rounded-base border border-st-failed px-5 py-4"
    >
      <h2 id="stack-danger" className="text-section font-semibold">
        Danger zone
      </h2>
      <p className="text-[14px]">
        Deleting <span className="font-medium">{name}</span> removes it from Stackd with {envCount}
        {states}, their runs, state history and configuration.{" "}
        <span className="font-medium">Cloud resources are not destroyed</span>: Stackd only forgets them —
        plan a destroy on each environment first if they must go. This cannot be undone.
      </p>
      {blocker && (
        <Banner tone="failed" role="alert" title={`A run is in progress on ${blocker.env}`}>
          Cancel or discard{" "}
          <Link to={`/runs/${blocker.run.id}`} className="link">
            run <span className="font-data">{shortId(blocker.run.id)}</span>
          </Link>
          , or let it finish, before deleting the stack.
        </Banner>
      )}
      <div>
        <UiButton variant="danger" loading={checking} onClick={() => void start()}>
          Delete stack {name}
        </UiButton>
      </div>
      <TypeNameDialog
        trigger={null}
        open={open}
        onOpenChange={setOpen}
        title={`Delete ${name}`}
        consequence={
          <>
            <p>
              Removes the stack with {envCount}
              {states}, and every run and state version they hold.
            </p>
            <p className="mt-2 font-medium">Cloud resources are not destroyed by Stackd.</p>
          </>
        }
        name={name}
        confirmLabel={`Delete ${name}`}
        onConfirm={() =>
          stacks.remove(stackId).then(() => {
            qc.invalidateQueries({ queryKey: ["stacks"] });
            refreshEnvironments(qc);
            navigate(spacePath());
          })
        }
      />
    </section>
  );
}

const TEXTAREA =
  "min-h-16 w-full rounded-base border border-control bg-base px-3 py-2 font-data text-[13px] text-primary placeholder:text-muted";

const lines = (text: string) =>
  text
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);

interface FormState {
  name: string;
  description: string;
  repo_url: string;
  project_root: string;
  trigger_paths: string; // one glob per line
  tool: Tool;
  tool_version: string;
  repo_auth_kind: RepoAuthKind;
  repo_secret: string; // empty = leave the stored credential untouched
  module_repos: string; // one repository name per line
  webhook_secret: string; // empty = leave the stored HMAC secret untouched
  labels: Record<string, string>;
}

// Edit a stack's identity & source: repo URL/auth, project root, and the IaC tool + version. The
// repo credential is write-only (only sent when a new value is typed).
export function StackGeneralPanel({ stackId }: { stackId: string }) {
  const { data: stack } = useQuery({ queryKey: ["stack", stackId], queryFn: () => stacks.get(stackId) });
  if (!stack) return <span className="text-muted">Loading…</span>;
  // Keyed on the stack: the form initialises once and a background refetch never clobbers edits.
  return <StackGeneralForm key={stack.id} stack={stack} />;
}

function StackGeneralForm({ stack }: { stack: Stack }) {
  const stackId = stack.id;
  const qc = useQueryClient();
  const isAdmin = useIsAdmin();
  // Same gate as the API's PATCH /stacks/{id} (writer), which carries the webhook secret too.
  const me = useSession().data;
  const canWrite = !!me && !me.disabled && me.role !== "reader";
  const [form, setForm] = useState<FormState>(() => ({
    name: stack.name,
    description: stack.description ?? "",
    repo_url: stack.repo_url,
    project_root: stack.project_root,
    trigger_paths: stack.trigger_paths.join("\n"),
    tool: stack.tool,
    tool_version: stack.tool_version,
    repo_auth_kind: stack.repo_auth_kind,
    repo_secret: "",
    module_repos: stack.module_repos.join("\n"),
    webhook_secret: "",
    labels: Object.fromEntries(Object.entries(stack.labels ?? {}).map(([k, v]) => [k, String(v)])),
  }));

  const save = useMutation({
    mutationFn: (body: StackPatch) => stacks.update(stackId, body),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["stack", stackId] });
      qc.invalidateQueries({ queryKey: ["stacks"] });
      refreshEnvironments(qc);
    },
  });
  const check = useMutation({ mutationFn: () => stacks.checkRepo(stackId) });

  const stackName = stack.name;

  const nameError =
    (form.name !== stack.name ? slugError(form.name) : null) ?? fieldError(save.error, "name");
  const urlError =
    (form.repo_url !== stack.repo_url ? repoUrlError(form.repo_url) : null) ??
    fieldError(save.error, "repo_url");
  const err = (field: string) => fieldError(save.error, field);

  const usesApp = form.repo_auth_kind === "github_app";

  const submit = () => {
    if (nameError || urlError) return;
    const body: StackPatch = {
      name: form.name,
      description: form.description || null,
      repo_url: form.repo_url,
      project_root: form.project_root,
      trigger_paths: lines(form.trigger_paths),
      tool: form.tool,
      tool_version: form.tool_version,
      repo_auth_kind: form.repo_auth_kind,
      labels: form.labels,
    };
    if (usesApp) body.module_repos = lines(form.module_repos);
    else if (form.repo_secret) body.repo_secret = form.repo_secret; // omit → keep the stored secret
    if (canWrite && !usesApp && form.webhook_secret) body.webhook_secret = form.webhook_secret;
    save.mutate(body);
  };

  const set = (patch: Partial<FormState>) => setForm((f) => ({ ...f, ...patch }));

  return (
    <div className="flex max-w-3xl flex-col gap-10">
      <div>
        <form
          className="flex flex-col gap-4"
          onSubmit={(e) => {
            e.preventDefault();
            submit();
          }}
        >
          <div className="flex flex-wrap items-end gap-4">
            <HelpField label="Name" help={nameError ? <FieldHelp error={nameError} /> : undefined}>
              <TextInput
                value={form.name}
                onChange={(e) => set({ name: e.target.value })}
                aria-invalid={!!nameError || undefined}
                required
              />
            </HelpField>
            <Field label="Tool">
              <Select value={form.tool} onChange={(e) => set({ tool: e.target.value as Tool })}>
                <option value="opentofu">OpenTofu</option>
                <option value="terraform">Terraform</option>
              </Select>
            </Field>
            <HelpField
              label="Tool version"
              help={err("tool_version") ? <FieldHelp error={err("tool_version")} /> : undefined}
            >
              <TextInput
                value={form.tool_version}
                onChange={(e) => set({ tool_version: e.target.value })}
                required
              />
            </HelpField>
          </div>

          <Field label="Description">
            <TextInput value={form.description} onChange={(e) => set({ description: e.target.value })} />
          </Field>

          <Field label="Labels (matched by variable-set selectors)">
            <LabelsEditor value={form.labels} onChange={(labels) => set({ labels })} />
          </Field>

          <div className="flex flex-wrap items-end gap-4">
            <HelpField label="Repository URL" help={urlError ? <FieldHelp error={urlError} /> : undefined}>
              <TextInput
                className="w-[30rem] max-w-full font-mono text-[13px]"
                value={form.repo_url}
                onChange={(e) => set({ repo_url: e.target.value })}
                aria-invalid={!!urlError || undefined}
                required
              />
            </HelpField>
            <HelpField
              label="Project root"
              help={err("project_root") ? <FieldHelp error={err("project_root")} /> : undefined}
            >
              <TextInput
                className="font-mono text-[13px]"
                value={form.project_root}
                onChange={(e) => set({ project_root: e.target.value })}
              />
            </HelpField>
          </div>

          <HelpField
            label="Trigger paths"
            help={
              <FieldHelp
                error={err("trigger_paths")}
                help="One glob per line, relative to the repository root. A push touching one of them concerns this stack like a change under its project root (autodeploy, staleness). A pattern matching a folder covers everything in it; ** spans folders."
              />
            }
          >
            <textarea
              value={form.trigger_paths}
              rows={3}
              spellCheck={false}
              placeholder={"path/to/modules/**\npath/to/shared.hcl"}
              onChange={(e) => set({ trigger_paths: e.target.value })}
              className={TEXTAREA}
            />
          </HelpField>

          <div className="flex flex-wrap items-end gap-4">
            <Field label="Repository authentication">
              <Select
                value={form.repo_auth_kind}
                onChange={(e) => set({ repo_auth_kind: e.target.value as RepoAuthKind })}
              >
                <option value="none">None</option>
                <option value="github_app">GitHub App</option>
                <option value="token">Token</option>
                <option value="deploy_key">Deploy key</option>
              </Select>
            </Field>
            {form.repo_auth_kind === "token" && (
              <Field label={`Token${stack.has_repo_secret ? " (set — leave blank to keep)" : ""}`}>
                <TextInput
                  type="password"
                  value={form.repo_secret}
                  placeholder={stack.has_repo_secret ? "••••••••" : "read-only access token"}
                  onChange={(e) => set({ repo_secret: e.target.value })}
                />
              </Field>
            )}
          </div>
          {form.repo_auth_kind === "deploy_key" && (
            // A private key spans lines: a textarea keeps them (an <input> would drop them).
            // Write-only like the token: never filled back, blank keeps the stored key.
            <Field
              label={`Deploy key — SSH private key, no passphrase${stack.has_repo_secret ? " (set — leave blank to keep)" : ""}`}
            >
              <textarea
                value={form.repo_secret}
                rows={4}
                spellCheck={false}
                autoComplete="off"
                placeholder={
                  stack.has_repo_secret
                    ? "••••••••"
                    : "SSH private key, as ssh-keygen writes it (several lines)"
                }
                onChange={(e) => set({ repo_secret: e.target.value })}
                className={TEXTAREA}
              />
            </Field>
          )}
          {usesApp && (
            <HelpField
              label="Private module repositories"
              help={
                <FieldHelp
                  error={err("module_repos")}
                  help="Other repositories of the same GitHub account that init downloads modules from, one name per line. Grant them to the App on GitHub too."
                />
              }
            >
              <textarea
                value={form.module_repos}
                rows={2}
                spellCheck={false}
                placeholder="terraform-modules"
                onChange={(e) => set({ module_repos: e.target.value })}
                className={TEXTAREA}
              />
            </HelpField>
          )}
          {form.repo_auth_kind !== "none" && (
            <p className="text-[14px] text-muted">
              {usesApp
                ? "Nothing is stored on the stack: each job gets its own read-only GitHub token, valid for an hour. Pushes and pull requests arrive through the App, so no webhook secret is needed."
                : form.repo_auth_kind === "deploy_key"
                  ? "Needs an ssh:// or git@host:path URL. The same key lets init download the private modules of this repository."
                  : "Also sent with init's module downloads from this repository's host."}
            </p>
          )}

          {/* Webhook HMAC secret (§3.1) — writer, like the rest of the stack. Write-only: blank keeps
              the stored value. */}
          {canWrite && !usesApp && (
            <Field label={`Webhook secret${stack.has_webhook_secret ? " (set — leave blank to keep)" : ""}`}>
              <TextInput
                type="password"
                value={form.webhook_secret}
                placeholder={stack.has_webhook_secret ? "••••••••" : "HMAC secret for GitHub webhooks"}
                onChange={(e) => set({ webhook_secret: e.target.value })}
              />
            </Field>
          )}

          <div className="flex items-center gap-3 pt-2">
            <Button type="submit" variant="accent" disabled={save.isPending}>
              Save
            </Button>
            <Button type="button" onClick={() => check.mutate()} disabled={check.isPending}>
              Check repository
            </Button>
            {save.isSuccess && (
              <span role="status" className="text-[14px] text-st-finished">
                ✓ Saved
              </span>
            )}
          </div>
        </form>

        {save.isError && (
          <div className="mt-3">
            <ProblemBanner error={save.error} title="The stack was not saved" />
          </div>
        )}
        {check.data && (
          <div className="mt-3 text-[14px]">
            <span className={check.data.ok ? "text-st-finished" : "text-st-failed"}>
              {check.data.ok ? "✓ Reachable" : "✕ Unreachable"}
            </span>
            {check.data.branches.length > 0 && (
              <span className="text-muted"> · {check.data.branches.length} branches</span>
            )}
            {check.data.detail && <span className="text-muted"> · {check.data.detail}</span>}
          </div>
        )}
      </div>
      {isAdmin && <DeleteStackPanel stackId={stackId} name={stackName} />}
    </div>
  );
}
