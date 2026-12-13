import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "react-router-dom";
import { type StackPatch, stacks } from "@/api/resources";
import type { RepoAuthKind, Stack, Tool } from "@/api/types";
import { useSpaces } from "@/app/SpaceContext";
import { useIsAdmin, useSession } from "@/auth/session";
import { Button as UiButton } from "@/ui/Button";
import { TypeNameDialog } from "@/ui/TypeNameDialog";
import { Field as HelpField } from "@/ui/primitives";
import { Button, Field, LabelsEditor, Select, TextInput } from "@/components/ui";

// Deleting a stack cascades its environments, runs and state — high impact, so it sits behind the
// typed name (DESIGN §5.7 friction table).
function DeleteStackPanel({ stackId, name }: { stackId: string; name: string }) {
  const qc = useQueryClient();
  const navigate = useNavigate();
  const { spacePath } = useSpaces();
  return (
    <section
      aria-labelledby="stack-danger"
      className="flex flex-col gap-2 rounded-base border border-st-failed px-5 py-4"
    >
      <h2 id="stack-danger" className="text-section font-semibold">
        Danger zone
      </h2>
      <p className="text-[14px] text-muted">
        Deleting this stack removes all its environments, runs, state history and configuration. This cannot
        be undone.
      </p>
      <div>
        <TypeNameDialog
          trigger={<UiButton variant="danger">Delete stack {name}</UiButton>}
          title={`Delete ${name}`}
          consequence="Removes the stack with every environment, run and state version it holds."
          name={name}
          confirmLabel={`Delete ${name}`}
          onConfirm={() =>
            stacks.remove(stackId).then(() => {
              qc.invalidateQueries({ queryKey: ["stacks"] });
              navigate(spacePath());
            })
          }
        />
      </div>
    </section>
  );
}

const TEXTAREA =
  "min-h-16 w-full rounded-base border border-control bg-base px-3 py-2 font-data text-[13px] text-primary placeholder:text-muted";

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
    webhook_secret: "",
    labels: Object.fromEntries(Object.entries(stack.labels ?? {}).map(([k, v]) => [k, String(v)])),
  }));

  const save = useMutation({
    mutationFn: (body: StackPatch) => stacks.update(stackId, body),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["stack", stackId] });
      qc.invalidateQueries({ queryKey: ["stacks"] });
    },
  });
  const check = useMutation({ mutationFn: () => stacks.checkRepo(stackId) });

  const stackName = stack.name;

  const submit = () => {
    const body: StackPatch = {
      name: form.name,
      description: form.description || null,
      repo_url: form.repo_url,
      project_root: form.project_root,
      trigger_paths: form.trigger_paths
        .split("\n")
        .map((l) => l.trim())
        .filter(Boolean),
      tool: form.tool,
      tool_version: form.tool_version,
      repo_auth_kind: form.repo_auth_kind,
      labels: form.labels,
    };
    if (form.repo_secret) body.repo_secret = form.repo_secret; // omit → keep the stored secret
    if (canWrite && form.webhook_secret) body.webhook_secret = form.webhook_secret;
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
            <Field label="Name">
              <TextInput value={form.name} onChange={(e) => set({ name: e.target.value })} required />
            </Field>
            <Field label="Tool">
              <Select value={form.tool} onChange={(e) => set({ tool: e.target.value as Tool })}>
                <option value="opentofu">OpenTofu</option>
                <option value="terraform">Terraform</option>
              </Select>
            </Field>
            <Field label="Tool version">
              <TextInput
                value={form.tool_version}
                onChange={(e) => set({ tool_version: e.target.value })}
                required
              />
            </Field>
          </div>

          <Field label="Description">
            <TextInput value={form.description} onChange={(e) => set({ description: e.target.value })} />
          </Field>

          <Field label="Labels (matched by variable-set selectors)">
            <LabelsEditor value={form.labels} onChange={(labels) => set({ labels })} />
          </Field>

          <div className="flex flex-wrap items-end gap-4">
            <Field label="Repository URL">
              <TextInput
                className="w-[30rem] max-w-full font-mono text-[13px]"
                value={form.repo_url}
                onChange={(e) => set({ repo_url: e.target.value })}
                required
              />
            </Field>
            <Field label="Project root">
              <TextInput
                className="font-mono text-[13px]"
                value={form.project_root}
                onChange={(e) => set({ project_root: e.target.value })}
              />
            </Field>
          </div>

          <HelpField
            label="Trigger paths"
            help="One glob per line, relative to the repository root. A push touching one of them concerns this stack like a change under its project root (autodeploy, staleness). A pattern matching a folder covers everything in it; ** spans folders."
          >
            <textarea
              value={form.trigger_paths}
              rows={3}
              spellCheck={false}
              placeholder={"modules/**\nconfig/shared.hcl"}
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
          {form.repo_auth_kind !== "none" && (
            <p className="text-[14px] text-muted">
              {form.repo_auth_kind === "deploy_key"
                ? "Needs an ssh:// or git@host:path URL. The same key lets init download the private modules of this repository."
                : "Also sent with init's module downloads from this repository's host."}
            </p>
          )}

          {/* Webhook HMAC secret (§3.1) — writer, like the rest of the stack. Write-only: blank keeps
              the stored value. */}
          {canWrite && (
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
            {save.isSuccess && <span className="text-[14px] text-st-finished">✓ Saved</span>}
          </div>
        </form>

        {save.isError && (
          <div className="mt-3 text-[14px] text-st-failed">{(save.error as Error).message}</div>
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
