import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronDown, ChevronRight } from "lucide-react";
import { pools } from "@/api/resources";
import type { PoolCreated, WorkerPool } from "@/api/types";
import { Button } from "@/ui/Button";
import { Dialog, DialogContent } from "@/ui/overlays";
import { Banner, CopyButton, Field, Input, Pill, Section } from "@/ui/primitives";
import { TypeNameDialog } from "@/ui/TypeNameDialog";
import { usePoolLaunchSignals } from "./launchSignals";
import { LaunchFields, PoolLaunchEditor, SaveError, withServerErrors } from "./PoolLaunch";
import { PoolLaunches } from "./PoolLaunches";
import { TOOLS, createPayload, launchFormFrom, validateLaunchForm, type LaunchForm } from "./poolLaunchModel";

// Admin pool management (DESIGN §5.9): a new pool's agent token is shown once (hashed at rest,
// never again); each pool's launch settings (SPECS §7.6) and, for an on-demand pool, its recent
// launches — expanded one pool at a time, the pool id in the URL (`?launches=`), re-read on its
// pool's `launch_event` signals.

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
  const { data } = useQuery({ queryKey: ["worker-pools"], queryFn: pools.list });
  usePoolLaunchSignals((data ?? []).map((p) => p.id));
  const [editing, setEditing] = useState<string | null>(null);
  const editedPool = data?.find((p) => p.id === editing);

  return (
    <>
      <Section
        title="Worker pools"
        description="A pool groups agents that share a token, labels and a way to start."
      >
        <ul className="flex flex-col border-t border-line">
          {(data ?? []).map((p) => {
            const open = expanded === p.id;
            const onDemand = p.launch_mode === "on_demand";
            return (
              <li key={p.id} className="border-b border-line">
                <div className="flex flex-wrap items-center justify-between gap-3 px-1 py-2.5">
                  <span className="flex min-w-0 flex-wrap items-center gap-2">
                    <span className="font-medium">{p.name}</span>
                    <Pill>
                      {onDemand && <span aria-hidden>↯</span>}
                      {onDemand ? "On demand" : "Manual"}
                    </Pill>
                    {onDemand && (
                      <span className="text-[13px] text-muted">
                        {toolsSummary(p)} · max {p.max_launches}
                      </span>
                    )}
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
          {data && data.length === 0 && <li className="py-2.5 text-muted">No pool yet.</li>}
        </ul>
      </Section>
      <Section title="New pool" description="Its agent token is shown once, right after creation.">
        <NewPool production={production} />
      </Section>

      <Dialog open={!!editedPool} onOpenChange={(v) => !v && setEditing(null)}>
        {editedPool && (
          <DialogContent
            wide
            title={`Launch settings · ${editedPool.name}`}
            description="How this pool's workers start. Its name, labels and token do not change here."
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
  const [name, setName] = useState("");
  const [form, setForm] = useState<LaunchForm>(() => launchFormFrom(null));
  const [touched, setTouched] = useState<Set<string>>(() => new Set());
  const [created, setCreated] = useState<PoolCreated | null>(null);
  const errors = validateLaunchForm(form, { keySet: false, production });
  const invalid = Object.keys(errors).length;
  const create = useMutation({
    mutationFn: () => pools.create({ name, ...createPayload(form) }),
    onSuccess: (p) => {
      setCreated(p);
      setName("");
      setForm(launchFormFrom(null));
      setTouched(new Set());
      void qc.invalidateQueries({ queryKey: ["worker-pools"] });
    },
  });
  const shown = withServerErrors(errors, touched, create.error);
  return (
    <>
      {created && (
        <Banner
          tone="decision"
          title={`Agent token for ${created.name} — copy it now, it will not be shown again.`}
          action={
            <Button size="sm" variant="ghost" onClick={() => setCreated(null)}>
              I copied it
            </Button>
          }
        >
          <span className="flex items-center gap-1">
            <code className="truncate rounded-base border border-line bg-sunken px-2 py-1 font-data text-[13px]">
              {created.token}
            </code>
            <CopyButton value={created.token} label="Copy the agent token" />
          </span>
          {created.launch_mode === "on_demand" && (
            <span className="mt-1 block text-[13px]">
              The launcher exchanges this token for each launch&apos;s registration token: store it on its
              side. Test the wake-up from the pool&apos;s Launch settings.
            </span>
          )}
        </Banner>
      )}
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
        <Field label="Pool name">
          <Input value={name} onChange={(e) => setName(e.target.value)} placeholder="prod-aws" required />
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
