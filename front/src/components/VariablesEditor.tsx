import { useId, useState } from "react";
import { type QueryKey, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Lock, Pencil } from "lucide-react";
import { type NewVariable, type VariablePatch } from "@/api/resources";
import type { Variable, VariableKind } from "@/api/types";
import { Button, Checkbox, DeleteButton, Field, ItemTile, TextInput } from "@/components/ui";
import { FieldHelp } from "@/features/stacks/FieldHelp";
import { variableNameError } from "@/features/stacks/validation";
import { Button as UiButton } from "@/ui/Button";
import { Field as HelpField, Pill } from "@/ui/primitives";
import { fieldError, problemText } from "@/ui/ProblemBanner";

// The two kinds of variable (SPECS §3.3), named by what they become in the run. "environment" is
// the API value, but in the UI it would read as a Stackd environment (dev/prod) — which a variable
// set attaches to on the same page — so the UI always says "shell environment variable".
export const KIND_META: Record<
  VariableKind,
  { label: string; heading: string; help: string; reference: (name: string) => string }
> = {
  terraform: {
    label: "Terraform variable",
    heading: "Terraform variables",
    help: "Passed to OpenTofu as an input: your code reads it as var.<name>.",
    reference: (name) => `var.${name || "<name>"}`,
  },
  environment: {
    label: "Shell environment variable",
    heading: "Shell environment variables",
    help: "Exported in the run's shell, e.g. AWS_REGION for a provider, and available to hooks. Your code does not see it as var.<name>.",
    reference: (name) => `$${name || "<NAME>"}`,
  },
};

const KINDS: VariableKind[] = ["terraform", "environment"];

// Reusable view+add+edit+remove for a list of variables (stack-level, env-level or variable-set
// members). All carry the same layered-resolution semantics (SPECS §3.4); sensitive values stay
// masked (write-only) — editing one means typing a new value, the old one is never returned.
export function VariablesEditor({
  queryKey,
  list,
  add,
  update,
  remove,
  onChanged,
}: {
  queryKey: QueryKey;
  list: () => Promise<Variable[]>;
  add: (body: NewVariable) => Promise<unknown>;
  update?: (varId: string, body: VariablePatch) => Promise<unknown>;
  remove: (varId: string) => Promise<unknown>;
  /** After any change: refresh what depends on these values (an env's resolved inputs). */
  onChanged?: () => void;
}) {
  const qc = useQueryClient();
  const { data, error: listError, refetch } = useQuery({ queryKey, queryFn: list });
  const [form, setForm] = useState<NewVariable>({ kind: "terraform", name: "", value: "", sensitive: false });
  const [editingId, setEditingId] = useState<string | null>(null);
  const [touched, setTouched] = useState(false);
  const uid = useId();
  const invalidate = () => {
    void qc.invalidateQueries({ queryKey });
    onChanged?.();
  };

  const addMut = useMutation({
    mutationFn: () => add(form),
    onSuccess: () => {
      invalidate();
      setTouched(false);
      setForm((f) => ({ ...f, name: "", value: "", sensitive: false }));
    },
  });
  // Checked before submit: `bad name!` would otherwise be injected as `TF_VAR_bad name!`.
  const nameError = variableNameError(form.kind, form.name) ?? fieldError(addMut.error, "name");
  const updateMut = useMutation({
    mutationFn: (args: { varId: string; body: VariablePatch }) => update!(args.varId, args.body),
    onSuccess: () => {
      invalidate();
      setEditingId(null);
    },
  });
  const removeMut = useMutation({ mutationFn: (varId: string) => remove(varId), onSuccess: invalidate });

  return (
    <div className="flex flex-col gap-6">
      {KINDS.map((kind) => {
        const vars = (data ?? []).filter((v) => v.kind === kind);
        if (vars.length === 0) return null;
        return (
          <section key={kind} className="flex flex-col gap-1" aria-label={KIND_META[kind].heading}>
            <div className="mb-1">
              <h3 className="text-[14px] font-semibold">{KIND_META[kind].heading}</h3>
              <p className="text-[14px] text-muted">{KIND_META[kind].help}</p>
            </div>
            {vars.map((v) =>
              editingId === v.id ? (
                <EditRow
                  key={v.id}
                  variable={v}
                  pending={updateMut.isPending}
                  onCancel={() => setEditingId(null)}
                  onSave={(body) => updateMut.mutate({ varId: v.id, body })}
                />
              ) : (
                <div
                  key={v.id}
                  className="flex flex-wrap items-center gap-x-4 gap-y-1 border-b border-line py-2.5"
                >
                  <div className="flex min-w-0 flex-wrap items-center gap-2">
                    <span className="font-data text-[14px] font-medium">{v.name}</span>
                    <Pill className="font-data text-[12px]">{KIND_META[v.kind].reference(v.name)}</Pill>
                    {v.hcl && <Pill>HCL</Pill>}
                    {/* Neutral: magenta is reserved for mocked values (DESIGN §3.2). */}
                    {v.sensitive && (
                      <Pill title="Write-only: the value is never shown again">
                        <Lock size={12} strokeWidth={1.75} aria-hidden /> Sensitive
                      </Pill>
                    )}
                  </div>
                  <div className="font-data min-w-0 flex-1 basis-40 truncate text-[13px] text-muted">
                    {v.sensitive ? "•••" : (v.value ?? "")}
                  </div>
                  <div className="flex shrink-0 items-center gap-1">
                    {update && (
                      <UiButton
                        size="sm"
                        variant="ghost"
                        onClick={() => setEditingId(v.id)}
                        icon={<Pencil size={13} strokeWidth={1.75} aria-hidden />}
                      >
                        Edit
                      </UiButton>
                    )}
                    <DeleteButton label={`Delete ${v.name}`} onClick={() => removeMut.mutate(v.id)} />
                  </div>
                </div>
              ),
            )}
          </section>
        );
      })}
      {listError && !data ? (
        <div role="alert" className="flex flex-wrap items-center gap-3 text-[14px]">
          <span className="font-medium text-st-failed">
            <span aria-hidden>✕ </span>The variables could not be loaded: {problemText(listError)}
          </span>
          <UiButton size="sm" variant="secondary" onClick={() => void refetch()}>
            Retry
          </UiButton>
        </div>
      ) : (
        data && data.length === 0 && <span className="text-[14px] text-muted">No variables yet.</span>
      )}

      <form
        className="flex flex-wrap items-end gap-3 rounded-base bg-surface p-4"
        onSubmit={(e) => {
          e.preventDefault();
          setTouched(true);
          if (variableNameError(form.kind, form.name)) return;
          addMut.mutate();
        }}
      >
        <fieldset className="flex w-full flex-col gap-1.5">
          <legend className="mb-2 text-[14px] font-semibold">Add a variable</legend>
          <div className="flex flex-wrap gap-4">
            {KINDS.map((kind) => (
              <label key={kind} className="flex items-center gap-2 text-ui">
                <input
                  type="radio"
                  name={`${uid}-kind`}
                  className="size-4 accent-ring"
                  checked={form.kind === kind}
                  onChange={() => setForm({ ...form, kind })}
                />
                {KIND_META[kind].label}
              </label>
            ))}
          </div>
          <span className="text-[14px] text-muted">{KIND_META[form.kind].help}</span>
        </fieldset>
        <HelpField
          label="Name"
          help={(touched || form.name) && nameError ? <FieldHelp error={nameError} /> : undefined}
        >
          <TextInput
            value={form.name}
            onChange={(e) => setForm({ ...form, name: e.target.value })}
            aria-describedby={`${uid}-reference`}
            aria-invalid={!!nameError || undefined}
            spellCheck={false}
            required
          />
        </HelpField>
        <HelpField
          label="Value"
          help={
            fieldError(addMut.error, "value") ? (
              <FieldHelp error={fieldError(addMut.error, "value")} />
            ) : undefined
          }
        >
          <TextInput
            type={form.sensitive ? "password" : "text"}
            value={form.value}
            onChange={(e) => setForm({ ...form, value: e.target.value })}
            required
          />
        </HelpField>
        <Checkbox
          className="pb-2"
          checked={form.sensitive ?? false}
          onChange={(v) => setForm({ ...form, sensitive: v })}
          label="Sensitive"
        />
        <Button type="submit" disabled={addMut.isPending}>
          Add {KIND_META[form.kind].label.toLowerCase()}
        </Button>
        <span id={`${uid}-reference`} className="w-full text-[14px] text-muted">
          Used as{" "}
          <span className="font-data text-[13px] text-primary">
            {KIND_META[form.kind].reference(form.name)}
          </span>
        </span>
      </form>
      {(addMut.isError || removeMut.isError || updateMut.isError) && (
        <div role="alert" className="text-[14px] text-st-failed">
          <span aria-hidden>✕ </span>
          {problemText(addMut.error ?? removeMut.error ?? updateMut.error)}
        </div>
      )}
    </div>
  );
}

// Inline editor for one variable. `value` is left blank for sensitive vars (write-only) and is only
// submitted when non-empty, so toggling hcl/sensitive on a secret never clobbers its stored value.
function EditRow({
  variable,
  pending,
  onSave,
  onCancel,
}: {
  variable: Variable;
  pending: boolean;
  onSave: (body: VariablePatch) => void;
  onCancel: () => void;
}) {
  const wasSensitive = variable.sensitive;
  const [value, setValue] = useState(wasSensitive ? "" : (variable.value ?? ""));
  const [sensitive, setSensitive] = useState(wasSensitive);
  const [hcl, setHcl] = useState(variable.hcl);
  const [error, setError] = useState<string | null>(null);

  return (
    <ItemTile>
      <form
        className="flex flex-wrap items-end gap-3"
        onSubmit={(e) => {
          e.preventDefault();
          // Turning a sensitive var non-sensitive would expose its stored value in cleartext — the
          // editor can't read it (write-only), so a fresh value must be retyped (invariant #3).
          if (wasSensitive && !sensitive && value === "") {
            setError("Re-enter the value to make this variable non-sensitive.");
            return;
          }
          setError(null);
          const body: VariablePatch = { sensitive, hcl };
          // For a sensitive var the field is write-only: send the value only if a new one was typed
          // (blank = keep the stored secret). For a non-sensitive var the value is visible, so always
          // send it — that's what lets the user clear it to empty.
          if (!wasSensitive || value !== "") body.value = value;
          onSave(body);
        }}
      >
        <span className="font-data pb-1.5 text-[14px] font-medium">{variable.name}</span>
        <span className="pb-1.5">
          <Pill className="font-data text-[12px]">{KIND_META[variable.kind].reference(variable.name)}</Pill>
        </span>
        <Field label={sensitive ? "New value (write-only)" : "Value"}>
          <TextInput
            type={sensitive ? "password" : "text"}
            value={value}
            placeholder={variable.sensitive ? "leave blank to keep" : undefined}
            onChange={(e) => setValue(e.target.value)}
          />
        </Field>
        <Checkbox className="pb-2" checked={sensitive} onChange={setSensitive} label="Sensitive" />
        {/* hcl only shapes how a terraform variable is written to tfvars (SPECS §3.4). */}
        {(variable.kind === "terraform" || variable.hcl) && (
          <Checkbox className="pb-2" checked={hcl} onChange={setHcl} label="HCL" />
        )}
        <Button type="submit" variant="accent" disabled={pending}>
          Save
        </Button>
        <Button type="button" onClick={onCancel}>
          Cancel
        </Button>
      </form>
      {error && <div className="mt-2 text-[14px] text-st-failed">{error}</div>}
    </ItemTile>
  );
}
