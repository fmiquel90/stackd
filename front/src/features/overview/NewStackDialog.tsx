import { useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import { Plus } from "lucide-react";
import { stacks, type CheckRepoResult, type NewStack } from "@/api/resources";
import { refreshEnvironments } from "@/features/data/spaceEnvs";
import type { Stack, Tool } from "@/api/types";
import { FieldHelp } from "@/features/stacks/FieldHelp";
import { repoUrlError, slugError } from "@/features/stacks/validation";
import { Button } from "@/ui/Button";
import { Dialog, DialogContent, DialogTrigger } from "@/ui/overlays";
import { Banner, Field, Input, NativeSelect } from "@/ui/primitives";
import { fieldError, ProblemBanner, problemText } from "@/ui/ProblemBanner";

// New stack (DESIGN §5.7): numbered steps; the repository check runs right after creation (step 2),
// not at the end of a long form. The API can only check a repository of an existing stack, so a
// failed check offers the way back: edit the stack (then check again) or delete it.

const EMPTY: NewStack = { name: "", repo_url: "", tool: "opentofu", tool_version: "1.12", project_root: "" };

export function NewStackDialog({ spaceId, spaceName }: { spaceId: string; spaceName: string }) {
  const qc = useQueryClient();
  const [open, setOpen] = useState(false);
  const [form, setForm] = useState<NewStack>(EMPTY);
  const [touched, setTouched] = useState(false);
  const [created, setCreated] = useState<Stack | null>(null);
  /** Back on the form after a failed check: Save edits the created stack instead of creating one. */
  const [editing, setEditing] = useState(false);
  const [check, setCheck] = useState<CheckRepoResult | null>(null);

  const runCheck = async (s: Stack) => {
    setCheck(null);
    try {
      setCheck(await stacks.checkRepo(s.id));
    } catch (e) {
      setCheck({ ok: false, branches: [], detail: problemText(e) });
    }
  };

  const save = useMutation({
    mutationFn: () => {
      const body = { ...form, project_root: form.project_root || undefined };
      return editing && created
        ? stacks.update(created.id, { ...body, project_root: form.project_root || "." })
        : stacks.create({ ...body, space_id: spaceId });
    },
    onSuccess: async (s) => {
      setCreated(s);
      setEditing(false);
      qc.invalidateQueries({ queryKey: ["stacks"] });
      refreshEnvironments(qc);
      qc.invalidateQueries({ queryKey: ["stack", s.id] });
      await runCheck(s);
    },
  });
  const remove = useMutation({
    mutationFn: () => stacks.remove(created!.id),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["stacks"] });
      refreshEnvironments(qc);
      // Back to step 1 with what was typed: fix it and create again.
      setCreated(null);
      setCheck(null);
      save.reset();
    },
  });

  const reset = (v: boolean) => {
    setOpen(v);
    if (!v) {
      setCreated(null);
      setCheck(null);
      setEditing(false);
      setTouched(false);
      save.reset();
      remove.reset();
      setForm(EMPTY);
    }
  };

  const nameError = slugError(form.name) ?? fieldError(save.error, "name");
  const urlError = repoUrlError(form.repo_url) ?? fieldError(save.error, "repo_url");
  const showForm = !created || editing;
  const stackHref = created
    ? `/s/${encodeURIComponent(spaceName)}/stacks/${encodeURIComponent(created.name)}`
    : "";

  return (
    <Dialog open={open} onOpenChange={reset}>
      <DialogTrigger asChild>
        <Button variant="primary" icon={<Plus size={14} aria-hidden />}>
          New stack
        </Button>
      </DialogTrigger>
      <DialogContent
        title={showForm ? (editing ? `1 · Edit ${created?.name}` : "1 · New stack") : "2 · Repository check"}
        description={`In space ${spaceName}.`}
      >
        {showForm ? (
          <form
            className="flex flex-col gap-4"
            onSubmit={(e) => {
              e.preventDefault();
              setTouched(true);
              if (slugError(form.name) || repoUrlError(form.repo_url)) return;
              save.mutate();
            }}
          >
            <Field
              label="Name"
              help={
                <FieldHelp
                  error={touched || form.name ? nameError : null}
                  help="Unique in the space and used in URLs: lowercase letters, digits and dashes."
                />
              }
            >
              <Input
                value={form.name}
                onChange={(e) => setForm({ ...form, name: e.target.value })}
                aria-invalid={!!nameError || undefined}
                placeholder="network"
                required
                autoFocus
              />
            </Field>
            <Field
              label="Repository URL"
              help={<FieldHelp error={touched ? urlError : fieldError(save.error, "repo_url")} />}
            >
              <Input
                value={form.repo_url}
                placeholder="https://git.example.com/org/infra.git"
                onChange={(e) => setForm({ ...form, repo_url: e.target.value })}
                onBlur={() => form.repo_url && setTouched(true)}
                aria-invalid={(touched && !!urlError) || undefined}
                required
                className="font-mono"
              />
            </Field>
            <Field
              label="Project root"
              help={
                <FieldHelp
                  error={fieldError(save.error, "project_root")}
                  help="Folder of the root module in the repository; empty for the root."
                />
              }
            >
              <Input
                value={form.project_root ?? ""}
                placeholder="path/to/module"
                onChange={(e) => setForm({ ...form, project_root: e.target.value })}
                className="font-mono"
              />
            </Field>
            <div className="flex gap-3">
              <Field label="Tool">
                <NativeSelect
                  value={form.tool}
                  onChange={(e) => setForm({ ...form, tool: e.target.value as Tool })}
                >
                  <option value="opentofu">opentofu</option>
                  <option value="terraform">terraform</option>
                </NativeSelect>
              </Field>
              <Field label="Version" help={<FieldHelp error={fieldError(save.error, "tool_version")} />}>
                <Input
                  value={form.tool_version}
                  onChange={(e) => setForm({ ...form, tool_version: e.target.value })}
                  required
                  className="w-28"
                />
              </Field>
            </div>
            {save.error && (
              <ProblemBanner
                error={save.error}
                title={editing ? "The stack was not saved" : "The stack was not created"}
              />
            )}
            <div className="flex justify-end gap-2 pt-1">
              <Button variant="ghost" onClick={() => (editing ? setEditing(false) : reset(false))}>
                {editing ? "Back" : "Cancel"}
              </Button>
              <Button type="submit" variant="primary" loading={save.isPending}>
                {editing ? "Save and check again" : "Create and check the repository"}
              </Button>
            </div>
          </form>
        ) : (
          <div className="flex flex-col gap-4">
            {!check ? (
              <p className="text-muted" role="status">
                Checking that the repository is reachable…
              </p>
            ) : check.ok ? (
              <Banner title="Repository reachable" role="status">
                Branches:{" "}
                <span className="font-data">{check.branches.slice(0, 12).join(", ") || "none"}</span>
                {check.branches.length > 12 ? ` (+${check.branches.length - 12})` : ""}
              </Banner>
            ) : (
              <Banner tone="failed" role="alert" title="The repository could not be reached">
                {check.detail ? <span className="block font-data text-[13px]">{check.detail}</span> : null}
                The stack {created!.name} exists but cannot plan yet: fix the URL, or delete it and start
                again.
              </Banner>
            )}
            {remove.error && <ProblemBanner error={remove.error} title="The stack was not deleted" />}
            <div className="flex flex-wrap justify-end gap-2">
              {check && !check.ok ? (
                <>
                  <Button variant="ghost" loading={remove.isPending} onClick={() => remove.mutate()}>
                    Delete this stack
                  </Button>
                  <Link
                    to={stackHref}
                    onClick={() => reset(false)}
                    className="inline-flex h-9 items-center rounded-base border border-control px-3.5 font-medium hover:bg-raised"
                  >
                    Open it anyway
                  </Link>
                  <Button variant="primary" onClick={() => setEditing(true)}>
                    Edit the repository
                  </Button>
                </>
              ) : (
                <Link
                  to={stackHref}
                  onClick={() => reset(false)}
                  aria-disabled={!check || undefined}
                  className="inline-flex h-9 items-center rounded-base bg-primary px-3.5 font-medium text-onfill hover:bg-primary/90"
                >
                  Open {created!.name} — add environments
                </Link>
              )}
            </div>
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
