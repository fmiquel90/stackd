import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { dependenciesApi, graphApi, stacks } from "@/api/resources";
import { Button, DeleteButton, Field, Select, TextInput } from "@/components/ui";
import { shortId } from "@/lib/ids";
import { Pill, Section } from "@/ui/primitives";

const TRIGGER_LABEL: Record<string, string> = {
  on_output_change: "On output change",
  always: "Always",
  never: "Never",
};

export function DependenciesPanel({ envId }: { envId: string }) {
  const qc = useQueryClient();
  const key = ["dependencies", envId];
  const { data: deps } = useQuery({ queryKey: key, queryFn: () => dependenciesApi.list(envId) });
  const graph = useQuery({ queryKey: ["graph"], queryFn: graphApi.get });
  const stackList = useQuery({ queryKey: ["stacks"], queryFn: stacks.list });

  const stackName = (sid: string) => stackList.data?.find((s) => s.id === sid)?.name ?? shortId(sid);
  const envOptions = (graph.data?.nodes ?? [])
    .filter((n) => n.id !== envId)
    .map((n) => ({ id: n.id, label: `${stackName(n.stack_id)}/${n.name}` }));
  const labelFor = (id: string) => envOptions.find((o) => o.id === id)?.label ?? shortId(id);

  const [form, setForm] = useState({
    upstream_env_id: "",
    output_name: "",
    input_name: "",
    mock_value: "",
    trigger_policy: "on_output_change",
  });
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
      qc.invalidateQueries({ queryKey: key });
      qc.invalidateQueries({ queryKey: ["graph"] });
      setForm({ ...form, output_name: "", input_name: "", mock_value: "" });
    },
  });
  const remove = useMutation({
    mutationFn: (depId: string) => dependenciesApi.remove(depId),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: key });
      qc.invalidateQueries({ queryKey: ["graph"] });
    },
  });

  return (
    <div className="flex flex-col gap-8">
      <Section
        title="Upstream dependencies"
        description="Environments whose outputs feed this one. A change to a referenced output can trigger a plan here."
      >
        {deps && deps.length === 0 ? (
          <p className="text-[14px] text-muted">No dependencies.</p>
        ) : (
          <ul className="flex flex-col">
            {(deps ?? []).map((d) => (
              <li
                key={d.id}
                className="flex flex-wrap items-center gap-x-4 gap-y-1 border-b border-line py-2.5 text-[14px]"
              >
                <span className="font-medium">{labelFor(d.upstream_env_id)}</span>
                <span className="font-data text-[13px] text-muted">
                  {d.references
                    .map((r) => `${r.output_name} → ${r.input_name}${r.has_mock ? " (mock)" : ""}`)
                    .join(", ")}
                </span>
                <Pill>{TRIGGER_LABEL[d.trigger_policy] ?? d.trigger_policy}</Pill>
                <span className="ml-auto">
                  <DeleteButton label="Delete this dependency" onClick={() => remove.mutate(d.id)} />
                </span>
              </li>
            ))}
          </ul>
        )}
      </Section>
      <Section title="Add a dependency" headingLevel={3}>
        <form
          className="flex flex-wrap items-end gap-3"
          onSubmit={(e) => {
            e.preventDefault();
            create.mutate();
          }}
        >
          <Field label="Upstream environment">
            <Select
              value={form.upstream_env_id}
              onChange={(e) => setForm({ ...form, upstream_env_id: e.target.value })}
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
          <Field label="Output">
            <TextInput
              value={form.output_name}
              onChange={(e) => setForm({ ...form, output_name: e.target.value })}
              required
            />
          </Field>
          <Field label="→ Input (TF_VAR)">
            <TextInput
              value={form.input_name}
              onChange={(e) => setForm({ ...form, input_name: e.target.value })}
              required
            />
          </Field>
          <Field label="Mock (optional)">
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
          <Button type="submit" disabled={create.isPending || !form.upstream_env_id}>
            Add dependency
          </Button>
        </form>
      </Section>
    </div>
  );
}
