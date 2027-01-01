import { useState } from "react";
import { ListChecks } from "lucide-react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Link, useNavigate } from "react-router-dom";
import { bulkPlans } from "@/api/resources";
import type { EnvEntry } from "@/features/data/spaceEnvs";
import { Button } from "@/ui/Button";
import { Dialog, DialogContent, DialogTrigger } from "@/ui/overlays";
import { Banner, Checkbox } from "@/ui/primitives";
import { ProblemBanner } from "@/ui/ProblemBanner";
import {
  environmentsText,
  holdNote,
  isUnderWay,
  MAX_ENVIRONMENTS,
  outcomeText,
  pending,
  total,
} from "./bulkPlanModel";

// "Plan these environments" (DESIGN §5.13): the overview's filters choose them, the dialog lets some go.

/** `entries`: the environments the overview's filters keep. */
export function BulkPlanDialog({
  spaceId,
  spaceBase,
  entries,
}: {
  spaceId: string;
  spaceBase: string;
  entries: EnvEntry[];
}) {
  const [open, setOpen] = useState(false);
  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogTrigger asChild>
        <Button icon={<ListChecks size={14} aria-hidden />} className="max-sm:w-full">
          Plan {entries.length === 1 ? "this environment" : `these ${entries.length} environments`}…
        </Button>
      </DialogTrigger>
      <DialogContent
        title="Plan several environments"
        description="Each one is planned on the head of its branch. These plans are read-only: nothing is applied, even with autodeploy. They run after everyone else's runs."
      >
        {/* Mounted with the dialog: it opens on what the filters show now, all of it checked, and the
            list does not move under the pointer when a run changes meanwhile. */}
        <Choice spaceId={spaceId} spaceBase={spaceBase} entries={entries} />
      </DialogContent>
    </Dialog>
  );
}

function Choice({
  spaceId,
  spaceBase,
  entries,
}: {
  spaceId: string;
  spaceBase: string;
  entries: EnvEntry[];
}) {
  const navigate = useNavigate();
  const [offered] = useState(entries);
  const [off, setOff] = useState<ReadonlySet<string>>(new Set());
  const chosen = offered.filter((e) => !off.has(e.env.id));
  const create = useMutation({
    mutationFn: () =>
      bulkPlans.create(
        spaceId,
        chosen.map((e) => e.env.id),
      ),
    onSuccess: (b) => navigate(`/bulk-plans/${b.id}`),
  });
  const toggle = (id: string) =>
    setOff((prev) => {
      const next = new Set(prev);
      if (!next.delete(id)) next.add(id);
      return next;
    });
  const tooMany = chosen.length > MAX_ENVIRONMENTS;
  return (
    <form
      className="flex flex-col gap-3"
      onSubmit={(e) => {
        e.preventDefault();
        if (chosen.length && !tooMany) create.mutate();
      }}
    >
      <div className="flex flex-wrap items-center justify-between gap-2 text-[14px]">
        <span aria-live="polite" className="text-muted tabular-nums">
          {chosen.length} of {environmentsText(offered.length)} selected
        </span>
        <button
          type="button"
          className="link"
          onClick={() => setOff(chosen.length ? new Set(offered.map((e) => e.env.id)) : new Set())}
        >
          {chosen.length ? "Select none" : "Select all"}
        </button>
      </div>
      <ul
        aria-label="Environments to plan"
        className="flex max-h-[45dvh] flex-col overflow-y-auto rounded-base border border-line py-1"
      >
        {offered.map((e) => {
          const note = holdNote(e);
          return (
            <li key={e.env.id}>
              <label className="flex min-h-9 items-center gap-3 px-3 py-1 hover:bg-raised max-md:min-h-11">
                <Checkbox
                  className="shrink-0"
                  checked={!off.has(e.env.id)}
                  onChange={() => toggle(e.env.id)}
                />
                <span className="min-w-0 break-words">
                  {e.stack.name} / {e.env.name}
                  <span className="text-[13px] text-muted">
                    {" "}
                    · {e.env.tier}
                    {note && ` · ${note}`}
                  </span>
                </span>
              </label>
            </li>
          );
        })}
      </ul>
      {tooMany && (
        <Banner tone="decision" title={`At most ${MAX_ENVIRONMENTS} environments at once`}>
          Filter the overview, or unselect some.
        </Banner>
      )}
      {create.isError && <ProblemBanner error={create.error} title="The bulk plan was not started" />}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <Link className="link text-[14px]" to={`${spaceBase}/bulk-plans`}>
          Previous bulk plans
        </Link>
        <Button
          type="submit"
          variant="primary"
          disabled={!chosen.length || tooMany}
          loading={create.isPending}
        >
          Plan {environmentsText(chosen.length)}
        </Button>
      </div>
    </form>
  );
}

const POLL_MS = 15_000;

/** Above the matrix, while one runs: where it stands and where to read it. */
export function BulkPlansUnderWay({ spaceId }: { spaceId: string }) {
  const list = useQuery({
    queryKey: ["bulk-plans", spaceId],
    queryFn: () => bulkPlans.list(spaceId),
    refetchInterval: (q) => (q.state.data?.some(isUnderWay) ? POLL_MS : false),
  });
  return (list.data ?? []).filter(isUnderWay).map((b) => (
    <Banner
      key={b.id}
      tone="info"
      title={`Bulk plan by ${b.created_by.email}`}
      action={
        <Link className="link" to={`/bulk-plans/${b.id}`}>
          Open
        </Link>
      }
    >
      {total(b.counts) - pending(b.counts)} of {environmentsText(total(b.counts))} done
      {outcomeText(b.counts) && `: ${outcomeText(b.counts)}`}.
    </Banner>
  ));
}
