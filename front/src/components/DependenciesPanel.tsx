import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { TriangleAlert } from "lucide-react";
import { dependenciesApi, environments, graphApi, stacks } from "@/api/resources";
import { Button, DeleteButton, Select, TextInput } from "@/components/ui";
import { FieldHelp } from "@/features/stacks/FieldHelp";
import { inputNameError } from "@/features/stacks/validation";
import { shortId } from "@/lib/ids";
import { Button as UiButton } from "@/ui/Button";
import { Field, Pill, Section } from "@/ui/primitives";
import { fieldError, ProblemBanner, QueryError } from "@/ui/ProblemBanner";

const TRIGGER_LABEL: Record<string, string> = {
  on_output_change: "On output change",
  always: "Always",
  never: "Never",
};

/** The select's way out to free text, for an output the upstream has not produced yet. */
const TYPE_IT = "__type__";

export function DependenciesPanel({ envId }: { envId: string }) {
  const qc = useQueryClient();
  const key = ["dependencies", envId];
  const deps = useQuery({ queryKey: key, queryFn: () => dependenciesApi.list(envId) });
  const graph = useQuery({ queryKey: ["graph"], queryFn: graphApi.get });
  const stackList = useQuery({ queryKey: ["stacks"], queryFn: stacks.list });

  const stackName = (sid: string) => stackList.data?.find((s) => s.id === sid)?.name ?? shortId(sid);
  const envOptions = (graph.data?.nodes ?? [])
    .filter((n) => n.id !== envId)
    .map((n) => ({ id: n.id, label: `${stackName(n.stack_id)}/${n.name}` }))
    .sort((a, b) => a.label.localeCompare(b.label));
  const labelFor = (id: string) => envOptions.find((o) => o.id === id)?.label ?? shortId(id);

  const [form, setForm] = useState({
    upstream_env_id: "",
    output_name: "",
    input_name: "",
    mock_value: "",
    trigger_policy: "on_output_change",
  });
  const [typeOutput, setTypeOutput] = useState(false);
  const [touched, setTouched] = useState(false);
  // The upstream's real outputs, as its Outputs tab reads them: the output becomes a choice, not a
  // name to type (a typo used to fail the run with a raw code).
  const outputs = useQuery({
    queryKey: ["env-outputs", form.upstream_env_id],
    queryFn: () => environments.outputs(form.upstream_env_id),
    enabled: !!form.upstream_env_id,
  });
  const usable = (outputs.data ?? []).filter((o) => !o.sensitive);
  const sensitiveCount = (outputs.data ?? []).length - usable.length;
  const freeText = typeOutput || (outputs.isSuccess && usable.length === 0) || outputs.isError;

  const invalidate = () => {
    void qc.invalidateQueries({ queryKey: key });
    void qc.invalidateQueries({ queryKey: ["graph"] });
    // What the next run injects changes with the mapping.
    void qc.invalidateQueries({ queryKey: ["resolved-variables", envId] });
  };
  const create = useMutation({
    mutationFn: () =>
      dependenciesApi.create(envId, {
        upstream_env_id: form.upstream_env_id,
        trigger_policy: form.trigger_policy,
        references: [
          {
            output_name: form.output_name,
            input_name: form.input_name,
            mock_value: form.mock_value || null,
          },
        ],
      }),
    onSuccess: () => {
      invalidate();
      setTouched(false);
      setForm({ ...form, output_name: "", input_name: "", mock_value: "" });
    },
  });
  const remove = useMutation({
    mutationFn: (depId: string) => dependenciesApi.remove(depId),
    onSuccess: invalidate,
  });

  const inputError = inputNameError(form.input_name) ?? fieldError(create.error, "input_name");

  return (
    <div className="flex flex-col gap-8">
      <Section
        title="Upstream dependencies"
        description="Environments whose outputs feed this one. A change to a referenced output can trigger a plan here."
      >
        {deps.error && !deps.data ? (
          <QueryError
            error={deps.error}
            title="The dependencies could not be loaded"
            onRetry={() => void deps.refetch()}
          />
        ) : deps.data && deps.data.length === 0 ? (
          <p className="text-[14px] text-muted">No dependencies.</p>
        ) : (
          <ul className="flex flex-col">
            {(deps.data ?? []).map((d) => (
              <li
                key={d.id}
                className="flex flex-wrap items-center gap-x-4 gap-y-1 border-b border-line py-2.5 text-[14px]"
              >
                <span className="font-medium">{labelFor(d.upstream_env_id)}</span>
                {d.references.length === 0 ? (
                  // Silent defaults are a trap: say what a reference-less dependency means.
                  <span className="inline-flex items-center gap-1.5 text-[13px] text-st-decision">
                    <TriangleAlert size={13} strokeWidth={1.75} aria-hidden />
                    <span>passes no output — the plan will use module defaults</span>
                  </span>
                ) : (
                  <span className="font-data text-[13px] text-muted">
                    {d.references
                      .map((r) => `${r.output_name} → ${r.input_name}${r.has_mock ? " (mock)" : ""}`)
                      .join(", ")}
                  </span>
                )}
                <Pill>{TRIGGER_LABEL[d.trigger_policy] ?? d.trigger_policy}</Pill>
                <span className="ml-auto">
                  <DeleteButton
                    label={`Delete the dependency on ${labelFor(d.upstream_env_id)}`}
                    onClick={() => remove.mutate(d.id)}
                  />
                </span>
              </li>
            ))}
          </ul>
        )}
        {remove.error && <ProblemBanner error={remove.error} title="The dependency was not deleted" />}
      </Section>
      <Section title="Add a dependency" headingLevel={3}>
        <form
          className="flex flex-wrap items-start gap-3"
          onSubmit={(e) => {
            e.preventDefault();
            setTouched(true);
            if (inputNameError(form.input_name)) return;
            create.mutate();
          }}
        >
          <Field
            label="Upstream environment"
            help={<FieldHelp error={fieldError(create.error, "upstream_env_id")} />}
          >
            <Select
              value={form.upstream_env_id}
              onChange={(e) => {
                setTypeOutput(false);
                setForm({ ...form, upstream_env_id: e.target.value, output_name: "" });
              }}
              required
            >
              <option value="">select…</option>
              {envOptions.map((o) => (
                <option key={o.id} value={o.id}>
                  {o.label}
                </option>
              ))}
            </Select>
          </Field>
          <Field
            label="Output"
            help={
              <FieldHelp
                error={fieldError(create.error, "output_name")}
                help={
                  !form.upstream_env_id ? (
                    "Pick the upstream first."
                  ) : outputs.isLoading ? (
                    "Reading its outputs…"
                  ) : outputs.isError ? (
                    "Its outputs could not be read: type the name."
                  ) : usable.length === 0 ? (
                    "No output yet (never applied): type the name, and add a mock to plan before it exists."
                  ) : typeOutput ? (
                    <button type="button" className="link" onClick={() => setTypeOutput(false)}>
                      Choose from its outputs
                    </button>
                  ) : sensitiveCount > 0 ? (
                    `${sensitiveCount} sensitive output${sensitiveCount > 1 ? "s are" : " is"} never passed downstream.`
                  ) : undefined
                }
              />
            }
          >
            {freeText ? (
              <TextInput
                value={form.output_name}
                onChange={(e) => setForm({ ...form, output_name: e.target.value })}
                className="font-mono"
                spellCheck={false}
                disabled={!form.upstream_env_id}
                required
              />
            ) : (
              <Select
                value={form.output_name}
                onChange={(e) => {
                  if (e.target.value === TYPE_IT) {
                    setTypeOutput(true);
                    setForm({ ...form, output_name: "" });
                  } else
                    setForm({
                      ...form,
                      output_name: e.target.value,
                      // Same name downstream is the usual wiring: prefill, still editable.
                      input_name: form.input_name || e.target.value,
                    });
                }}
                disabled={!form.upstream_env_id || outputs.isLoading}
                required
              >
                <option value="">select…</option>
                {usable.map((o) => (
                  <option key={o.name} value={o.name}>
                    {o.name}
                  </option>
                ))}
                <option value={TYPE_IT}>Another name (not produced yet)…</option>
              </Select>
            )}
          </Field>
          <Field
            label="→ Input (TF_VAR)"
            help={<FieldHelp error={touched || form.input_name ? inputError : null} />}
          >
            <TextInput
              value={form.input_name}
              onChange={(e) => setForm({ ...form, input_name: e.target.value })}
              aria-invalid={!!inputError || undefined}
              className="font-mono"
              spellCheck={false}
              required
            />
          </Field>
          <Field label="Mock (optional)" help={<FieldHelp error={fieldError(create.error, "mock_value")} />}>
            <TextInput
              value={form.mock_value}
              onChange={(e) => setForm({ ...form, mock_value: e.target.value })}
            />
          </Field>
          <Field label="Trigger">
            <Select
              value={form.trigger_policy}
              onChange={(e) => setForm({ ...form, trigger_policy: e.target.value })}
            >
              <option value="on_output_change">{TRIGGER_LABEL.on_output_change}</option>
              <option value="always">{TRIGGER_LABEL.always}</option>
              <option value="never">{TRIGGER_LABEL.never}</option>
            </Select>
          </Field>
          <div className="self-end pb-[1px]">
            <Button type="submit" disabled={create.isPending || !form.upstream_env_id}>
              Add dependency
            </Button>
          </div>
        </form>
        {create.error && <ProblemBanner error={create.error} title="The dependency was not added" />}
        {outputs.isError && (
          <UiButton size="sm" variant="ghost" className="self-start" onClick={() => void outputs.refetch()}>
            Retry reading the outputs
          </UiButton>
        )}
      </Section>
    </div>
  );
}
