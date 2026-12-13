import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Pencil } from "lucide-react";
import { hooksApi, type Hook, type HookScope, type HookStage } from "@/api/resources";
import { Badge, Button, DeleteButton, ItemTile, Select, TextInput } from "@/components/ui";
import { Field } from "@/ui/primitives";
import { ProblemBanner, QueryError, fieldError } from "@/ui/ProblemBanner";

const STAGES: HookStage[] = [
  "before_init",
  "after_init",
  "before_plan",
  "after_plan",
  "before_apply",
  "after_apply",
];

/** What a failing hook does to its run, in the words of the "On failure" choice. */
const ON_FAILURE: Record<"fail" | "warn", { option: string; badge: string }> = {
  fail: { option: "fail — the run fails at that stage", badge: "If it fails: the run fails" },
  warn: { option: "warn — the run goes on, but waits for a confirmation", badge: "If it fails: warning" },
};

function OnFailureOptions() {
  return (
    <>
      <option value="fail">{ON_FAILURE.fail.option}</option>
      <option value="warn">{ON_FAILURE.warn.option}</option>
    </>
  );
}

export function HooksPanel({ scope, id }: { scope: HookScope; id: string }) {
  const qc = useQueryClient();
  const key = ["hooks", scope, id];
  const query = useQuery({ queryKey: key, queryFn: () => hooksApi.list(scope, id) });
  const { data } = query;
  const [form, setForm] = useState({
    stage: "after_plan" as HookStage,
    name: "",
    command: "",
    on_failure: "fail" as "fail" | "warn",
  });
  const create = useMutation({
    mutationFn: () => hooksApi.create(scope, id, form),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: key });
      setForm({ ...form, name: "", command: "" });
    },
  });
  const remove = useMutation({
    mutationFn: (hookId: string) => hooksApi.remove(scope, id, hookId),
    onSuccess: () => qc.invalidateQueries({ queryKey: key }),
  });
  const [editingId, setEditingId] = useState<string | null>(null);
  const update = useMutation({
    mutationFn: (args: { hookId: string; body: Partial<Hook> }) =>
      hooksApi.update(scope, id, args.hookId, args.body),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: key });
      setEditingId(null);
    },
  });

  return (
    <div className="flex flex-col">
      <div className="mb-3 flex max-w-[72ch] flex-col gap-1 text-[14px] text-muted">
        <p>
          Platform hooks run in every run of this{" "}
          {scope === "stacks" ? "stack's environments" : "environment"}, before or after a stage, ahead of the
          repository&apos;s own <span className="font-data">.stackd.yml</span> hooks. A change pushed to the
          repository cannot skip or edit them.
        </p>
        <p className="text-[13px]">
          Each command runs with <span className="font-data">sh -c</span> in the checkout, with the run&apos;s
          environment variables — sensitive ones included — and its cloud credentials, which repository hooks
          never get. Terraform variables reach Terraform only. The plan stages run in the plan job,{" "}
          <span className="font-data">before_apply</span> and <span className="font-data">after_apply</span>{" "}
          in the apply job. A hook still running after 10 minutes (the worker&apos;s default) is stopped and
          counts as failed.
        </p>
      </div>
      {query.isError && !data && (
        <QueryError
          error={query.error}
          title="The hooks could not be loaded"
          onRetry={() => void query.refetch()}
        />
      )}
      <div className="flex flex-col gap-2">
        {(data ?? []).map((h) =>
          editingId === h.id ? (
            <HookEditRow
              key={h.id}
              hook={h}
              pending={update.isPending}
              error={update.error}
              onCancel={() => setEditingId(null)}
              onSave={(body) => update.mutate({ hookId: h.id, body })}
            />
          ) : (
            <ItemTile key={h.id}>
              <div className="flex items-start justify-between gap-3">
                <div className="flex min-w-0 flex-wrap items-center gap-2">
                  <Badge>{h.stage}</Badge>
                  <span className="text-[14px] font-medium">{h.name}</span>
                  {/* Configuration, not an outcome: neutral (amber is reserved for decisions). */}
                  <Badge>{ON_FAILURE[h.on_failure]?.badge ?? `If it fails: ${h.on_failure}`}</Badge>
                </div>
                <div className="flex shrink-0 items-center gap-1">
                  <Button onClick={() => setEditingId(h.id)}>
                    <Pencil size={13} strokeWidth={1.75} aria-hidden /> Edit
                  </Button>
                  <DeleteButton label={`Delete hook ${h.name}`} onClick={() => remove.mutate(h.id)} />
                </div>
              </div>
              <div className="font-data mt-2 truncate text-[12px] text-muted" title={h.command}>
                {h.command}
              </div>
            </ItemTile>
          ),
        )}
        {remove.error && <ProblemBanner error={remove.error} title="The hook was not deleted" />}
        {data && data.length === 0 && <span className="text-[14px] text-muted">No platform hook yet.</span>}
      </div>
      <form
        className="mt-3 flex flex-wrap items-start gap-2 [&>button]:mt-5"
        onSubmit={(e) => {
          e.preventDefault();
          create.mutate();
        }}
      >
        <Field label="Stage" error={fieldError(create.error, "stage")}>
          <Select
            value={form.stage}
            onChange={(e) => setForm({ ...form, stage: e.target.value as HookStage })}
          >
            {STAGES.map((s) => (
              <option key={s} value={s}>
                {s}
              </option>
            ))}
          </Select>
        </Field>
        <Field label="Name" error={fieldError(create.error, "name")}>
          <TextInput
            value={form.name}
            onChange={(e) => setForm({ ...form, name: e.target.value })}
            required
          />
        </Field>
        <Field label="Command" error={fieldError(create.error, "command")}>
          <TextInput
            placeholder="e.g. ./scripts/check.sh"
            spellCheck={false}
            className="font-data"
            value={form.command}
            onChange={(e) => setForm({ ...form, command: e.target.value })}
            required
          />
        </Field>
        <Field label="On failure" error={fieldError(create.error, "on_failure")}>
          <Select
            value={form.on_failure}
            onChange={(e) => setForm({ ...form, on_failure: e.target.value as "fail" | "warn" })}
          >
            <OnFailureOptions />
          </Select>
        </Field>
        <Button type="submit" disabled={create.isPending}>
          Add hook
        </Button>
      </form>
      {create.error && <ProblemBanner error={create.error} title="The hook was not added" />}
    </div>
  );
}

function HookEditRow({
  hook,
  pending,
  error,
  onSave,
  onCancel,
}: {
  hook: Hook;
  pending: boolean;
  error?: unknown;
  onSave: (body: Partial<Hook>) => void;
  onCancel: () => void;
}) {
  const [stage, setStage] = useState<HookStage>(hook.stage);
  const [name, setName] = useState(hook.name);
  const [command, setCommand] = useState(hook.command);
  const [onFailure, setOnFailure] = useState<"fail" | "warn">(hook.on_failure);
  return (
    <ItemTile>
      <form
        className="flex flex-wrap items-start gap-2 [&>button]:mt-5"
        onSubmit={(e) => {
          e.preventDefault();
          onSave({ stage, name, command, on_failure: onFailure });
        }}
      >
        <Field label="Stage" error={fieldError(error, "stage")}>
          <Select value={stage} onChange={(e) => setStage(e.target.value as HookStage)}>
            {STAGES.map((s) => (
              <option key={s} value={s}>
                {s}
              </option>
            ))}
          </Select>
        </Field>
        <Field label="Name" error={fieldError(error, "name")}>
          <TextInput value={name} onChange={(e) => setName(e.target.value)} required />
        </Field>
        <Field label="Command" error={fieldError(error, "command")}>
          <TextInput
            className="font-data"
            spellCheck={false}
            value={command}
            onChange={(e) => setCommand(e.target.value)}
            required
          />
        </Field>
        <Field label="On failure">
          <Select value={onFailure} onChange={(e) => setOnFailure(e.target.value as "fail" | "warn")}>
            <OnFailureOptions />
          </Select>
        </Field>
        <Button type="submit" variant="accent" disabled={pending}>
          Save
        </Button>
        <Button type="button" onClick={onCancel}>
          Cancel
        </Button>
      </form>
      {error != null && (
        <div className="mt-2">
          <ProblemBanner error={error} title="The hook was not saved" />
        </div>
      )}
    </ItemTile>
  );
}
