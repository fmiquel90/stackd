import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronDown, ChevronRight } from "lucide-react";
import { ApiError } from "@/api/client";
import { pools } from "@/api/resources";
import type { PoolCreated, WorkerPool } from "@/api/types";
import { useSpaces } from "@/app/SpaceContext";
import { Button } from "@/ui/Button";
import { ConfirmPopover } from "@/ui/ConfirmPopover";
import { Dialog, DialogContent } from "@/ui/overlays";
import { fieldError, ProblemBanner, QueryError } from "@/ui/ProblemBanner";
import { Field, Input, NativeSelect, Pill, Section } from "@/ui/primitives";
import { TypeNameDialog } from "@/ui/TypeNameDialog";
import { usePoolLaunchSignals } from "./launchSignals";
import { LaunchFields, PoolLaunchEditor, SaveError, withServerErrors } from "./PoolLaunch";
import { PoolLaunches } from "./PoolLaunches";
import { TOOLS, createPayload, launchFormFrom, validateLaunchForm, type LaunchForm } from "./poolLaunchModel";
import { formatLabels, parseLabels } from "./poolSetup";
import { PoolToken } from "./PoolToken";

// Admin pool management (DESIGN §5.9): a new pool's agent token is shown once (hashed at rest,
// never again); each pool's launch settings (SPECS §7.6) and, for an on-demand pool, its recent
// launches — expanded one pool at a time, the pool id in the URL (`?launches=`), re-read on its
// pool's `launch_event` signals. A new or rotated token comes with the commands that start an agent;
// labels — the routing boundary (a prod pool) — are editable where the API accepts them.

/** An endpoint or field this API version does not have (an older API than the front). */
function unsupported(error: unknown): boolean {
  if (!(error instanceof ApiError)) return false;
  if (error.status === 404 || error.status === 405) return true;
  return error.status === 422 && !!error.errors?.some((e) => /extra|not permitted/i.test(e.msg));
}

function toolsSummary(pool: WorkerPool): string {
  return TOOLS.flatMap(({ tool }) => (pool.tools?.[tool] ?? []).map((v) => `${tool} ${v}`)).join(", ");
}

export function PoolsPanel({
  expanded,
  onExpand,
  workerName,
  onWorkerLogs,
  production,
}: {
  /** The pool whose launches are shown, if any. */
  expanded: string | null;
  onExpand: (poolId: string | null) => void;
  workerName: (id: string) => string | undefined;
  onWorkerLogs: (workerId: string) => void;
  /** The API runs in production (`/health` `env`): a wake-up URL must be https. */
  production: boolean;
}) {
  const qc = useQueryClient();
  const { list: spaces } = useSpaces();
  const { data, isError, error, refetch } = useQuery({ queryKey: ["worker-pools"], queryFn: pools.list });
  usePoolLaunchSignals((data ?? []).map((p) => p.id));
  const [editing, setEditing] = useState<string | null>(null);
  const editedPool = data?.find((p) => p.id === editing);
  const [labelling, setLabelling] = useState<string | null>(null);
  const labelledPool = data?.find((p) => p.id === labelling);
  const [rotatedToken, setRotatedToken] = useState<PoolCreated | null>(null);
  const rotate = useMutation({
    mutationFn: (id: string) => pools.rotateToken(id),
    onSuccess: (p) => setRotatedToken(p),
  });

  return (
    <>
      <Section
        title="Worker pools"
        description="A pool groups agents that share a token, labels and a way to start. It serves the stacks of its space only. There, a run goes only to a worker whose labels include all of its environment's labels: to dedicate a pool to production, label it and the prod environments tier=prod, and the other pools another tier."
      >
        {isError && (
          <QueryError
            error={error}
            title={data ? "The pools below may be out of date" : "The pools could not be loaded"}
            onRetry={() => refetch()}
          />
        )}
        {rotatedToken && (
          <PoolToken
            pool={rotatedToken}
            rotated
            production={production}
            onDone={() => {
              setRotatedToken(null);
              rotate.reset();
            }}
          />
        )}
        {rotate.isError &&
          (unsupported(rotate.error) ? (
            <ProblemBanner
              error={rotate.error}
              title="This Stackd version cannot rotate a pool token: delete the pool and create a new one."
            />
          ) : (
            <ProblemBanner error={rotate.error} title="The token was not rotated" />
          ))}
        <ul className="flex flex-col border-t border-line">
          {(data ?? []).map((p) => {
            const open = expanded === p.id;
            const onDemand = p.launch_mode === "on_demand";
            return (
              <li key={p.id} className="border-b border-line">
                <div className="flex flex-wrap items-center justify-between gap-3 px-1 py-2.5">
                  <span className="flex min-w-0 flex-wrap items-center gap-2">
                    <span className="font-medium">{p.name}</span>
                    <span className="text-[13px] text-muted">
                      Space {spaces.find((s) => s.id === p.space_id)?.name ?? "unknown"}
                    </span>
                    <Pill>
                      {onDemand && <span aria-hidden>↯</span>}
                      {onDemand ? "On demand" : "Manual"}
                    </Pill>
                    {onDemand && (
                      <span className="text-[13px] text-muted">
                        {toolsSummary(p)} · max {p.max_launches}
                      </span>
                    )}
                    {Object.entries(p.labels ?? {}).map(([k, v]) => (
                      <Pill key={k} className="font-data text-[12px]">
                        {k}={String(v)}
                      </Pill>
                    ))}
                  </span>
                  <span className="flex flex-wrap gap-1">
                    {(onDemand || open) && (
                      <Button
                        size="sm"
                        variant="ghost"
                        aria-expanded={open}
                        aria-controls={`pool-launches-${p.id}`}
                        icon={
                          open ? (
                            <ChevronDown size={13} strokeWidth={1.75} aria-hidden />
                          ) : (
                            <ChevronRight size={13} strokeWidth={1.75} aria-hidden />
                          )
                        }
                        onClick={() => onExpand(open ? null : p.id)}
                      >
                        Launches <span className="sr-only">of {p.name}</span>
                      </Button>
                    )}
                    <Button size="sm" variant="ghost" onClick={() => setEditing(p.id)}>
                      Launch settings… <span className="sr-only">of {p.name}</span>
                    </Button>
                    <Button size="sm" variant="ghost" onClick={() => setLabelling(p.id)}>
                      Labels… <span className="sr-only">of {p.name}</span>
                    </Button>
                    <ConfirmPopover
                      trigger={
                        <Button
                          size="sm"
                          variant="ghost"
                          loading={rotate.isPending && rotate.variables === p.id}
                        >
                          Rotate token… <span className="sr-only">of {p.name}</span>
                        </Button>
                      }
                      question={`A new token for ${p.name}, shown once. The current one stops working for new registrations and for the launcher; agents already registered keep running.`}
                      confirmLabel={`Rotate the token of ${p.name}`}
                      onConfirm={() => {
                        setRotatedToken(null);
                        rotate.mutate(p.id);
                      }}
                    />
                    <TypeNameDialog
                      trigger={
                        <Button size="sm" variant="ghost">
                          Delete…
                        </Button>
                      }
                      title={`Delete pool ${p.name}`}
                      consequence="Its agents can no longer register or claim jobs with the pool token."
                      name={p.name}
                      confirmLabel={`Delete ${p.name}`}
                      onConfirm={() =>
                        pools.remove(p.id).then(() => qc.invalidateQueries({ queryKey: ["worker-pools"] }))
                      }
                    />
                  </span>
                </div>
                {open && (
                  <PoolLaunches
                    poolId={p.id}
                    poolName={p.name}
                    workerName={workerName}
                    onWorkerLogs={onWorkerLogs}
                  />
                )}
              </li>
            );
          })}
          {data && data.length === 0 && (
            <li className="py-2.5 text-muted">
              No pool yet: create one below, then start an agent with its token.
            </li>
          )}
        </ul>
      </Section>
      <Section title="New pool" description="Its agent token is shown once, right after creation.">
        <NewPool production={production} />
      </Section>

      <Dialog open={!!labelledPool} onOpenChange={(v) => !v && setLabelling(null)}>
        {labelledPool && (
          <DialogContent
            title={`Labels · ${labelledPool.name}`}
            description="Every worker of the pool carries these labels (on top of its own STACKD_WORKER_LABELS). An environment's labels must all be among a worker's for it to take the run — the same labels also select variable sets."
          >
            <PoolLabelsEditor key={labelledPool.id} pool={labelledPool} onDone={() => setLabelling(null)} />
          </DialogContent>
        )}
      </Dialog>

      <Dialog open={!!editedPool} onOpenChange={(v) => !v && setEditing(null)}>
        {editedPool && (
          <DialogContent
            wide
            title={`Launch settings · ${editedPool.name}`}
            description="How this pool's workers start. Its labels and token have their own actions."
          >
            <PoolLaunchEditor key={editedPool.id} pool={editedPool} production={production} />
          </DialogContent>
        )}
      </Dialog>
    </>
  );
}

function NewPool({ production }: { production: boolean }) {
  const qc = useQueryClient();
  const { list: spaces, current } = useSpaces();
  const [chosenSpace, setChosenSpace] = useState<string | null>(null);
  const spaceId = chosenSpace ?? current?.id;
  const [name, setName] = useState("");
  const [form, setForm] = useState<LaunchForm>(() => launchFormFrom(null));
  const [touched, setTouched] = useState<Set<string>>(() => new Set());
  const [created, setCreated] = useState<PoolCreated | null>(null);
  const [labelsText, setLabelsText] = useState("");
  const parsedLabels = parseLabels(labelsText);
  const errors = validateLaunchForm(form, { keySet: false, production });
  const invalid = Object.keys(errors).length + (parsedLabels.error ? 1 : 0);
  const create = useMutation({
    mutationFn: () =>
      pools.create({
        name,
        ...(spaceId ? { space_id: spaceId } : {}),
        ...(Object.keys(parsedLabels.labels).length ? { labels: parsedLabels.labels } : {}),
        ...createPayload(form),
      }),
    onSuccess: (p) => {
      setCreated(p);
      setName("");
      setLabelsText("");
      setForm(launchFormFrom(null));
      setTouched(new Set());
      void qc.invalidateQueries({ queryKey: ["worker-pools"] });
    },
  });
  const shown = withServerErrors(errors, touched, create.error);
  return (
    <>
      {created && <PoolToken pool={created} production={production} onDone={() => setCreated(null)} />}
      <form
        aria-label="Create a pool"
        noValidate
        className="flex max-w-[560px] flex-col gap-3"
        onSubmit={(e) => {
          e.preventDefault();
          if (invalid) setTouched(new Set(["*"]));
          else create.mutate();
        }}
      >
        <Field label="Pool name" error={fieldError(create.error, "name")}>
          <Input
            value={name}
            onChange={(e) => {
              setName(e.target.value);
              create.reset();
            }}
            placeholder="e.g. eu-workers"
            required
          />
        </Field>
        <Field
          label="Space"
          error={fieldError(create.error, "space_id")}
          help="Its workers run the stacks of this space only. It can't be changed later."
        >
          <NativeSelect
            value={spaceId ?? ""}
            onChange={(e) => {
              setChosenSpace(e.target.value);
              create.reset();
            }}
          >
            {spaces.map((s) => (
              <option key={s.id} value={s.id}>
                {s.name}
              </option>
            ))}
          </NativeSelect>
        </Field>
        <Field
          label="Labels (optional)"
          error={(touched.size > 0 && parsedLabels.error) || fieldError(create.error, "labels")}
          help="key=value, comma-separated (tier=prod, region=eu-west-3). Its workers take the environments whose labels are all among these."
        >
          <Input
            value={labelsText}
            onChange={(e) => {
              setLabelsText(e.target.value);
              create.reset();
            }}
            onBlur={() => setTouched((t) => (t.has("labels") ? t : new Set(t).add("labels")))}
            spellCheck={false}
            className="font-data"
          />
        </Field>
        <LaunchFields
          form={form}
          onChange={(p) => {
            setForm((f) => ({ ...f, ...p }));
            create.reset();
          }}
          errors={shown.errors}
          touched={shown.touched}
          onTouch={(n) => setTouched((t) => (t.has(n) ? t : new Set(t).add(n)))}
          keySet={false}
          production={production}
        />
        <div>
          <Button type="submit" variant="primary" loading={create.isPending} disabled={!name}>
            Create pool
          </Button>
        </div>
        <SaveError error={create.error} title="The API refused the pool" />
      </form>
    </>
  );
}

function PoolLabelsEditor({ pool, onDone }: { pool: WorkerPool; onDone: () => void }) {
  const qc = useQueryClient();
  const [text, setText] = useState(() => formatLabels(pool.labels));
  const parsed = parseLabels(text);
  const save = useMutation({
    mutationFn: () =>
      pools.update(pool.id, { labels: Object.keys(parsed.labels).length ? parsed.labels : null }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ["worker-pools"] });
      void qc.invalidateQueries({ queryKey: ["health"] });
      onDone();
    },
  });
  return (
    <form
      className="flex flex-col gap-3"
      noValidate
      onSubmit={(e) => {
        e.preventDefault();
        if (!parsed.error) save.mutate();
      }}
    >
      <Field
        label="Labels"
        error={parsed.error ?? fieldError(save.error, "labels")}
        help="key=value, comma-separated. Empty: no pool label — its workers rely on their own STACKD_WORKER_LABELS."
      >
        <Input
          value={text}
          onChange={(e) => {
            setText(e.target.value);
            save.reset();
          }}
          spellCheck={false}
          className="font-data"
          aria-invalid={!!parsed.error}
        />
      </Field>
      {save.isError &&
        (unsupported(save.error) ? (
          <ProblemBanner
            error={save.error}
            title="This Stackd version cannot change a pool's labels: they are set when the pool is created."
          />
        ) : (
          <ProblemBanner error={save.error} title="The labels were not saved" />
        ))}
      <div className="flex gap-2">
        <Button type="submit" variant="primary" loading={save.isPending} disabled={!!parsed.error}>
          Save labels
        </Button>
        <Button type="button" variant="ghost" onClick={onDone}>
          Cancel
        </Button>
      </div>
    </form>
  );
}
