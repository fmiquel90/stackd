import { useState, type ReactNode } from "react";
import { Link } from "react-router-dom";
import type { Run } from "@/api/types";
import { PhaseRail } from "@/identity/PhaseRail";
import { RunStateBadge } from "@/identity/StateBadge";
import { planOnlyKind } from "@/lib/envSummary";
import { buildSegments } from "@/lib/phases";
import { formatDuration } from "@/lib/time";
import { Button } from "@/ui/Button";
import { EmptyState, NativeSelect, RelativeTime, Sha, Table, Td, Th } from "@/ui/primitives";
import { shortId } from "@/lib/ids";

// The environment's run history (DESIGN §5.8) — v1 had none: only the latest run was reachable.

export type RunKind = "all" | "tracked" | "pr" | "bulk" | "drift" | "destroy" | "command";

const KINDS: { value: RunKind; label: string }[] = [
  { value: "all", label: "All runs" },
  { value: "tracked", label: "Tracked" },
  { value: "destroy", label: "Destroy" },
  { value: "pr", label: "PR plans" },
  { value: "bulk", label: "Bulk plans" },
  { value: "drift", label: "Drift checks" },
  { value: "command", label: "Commands" },
];

export function kindOf(r: Run): Exclude<RunKind, "all"> {
  if (r.triggered_by === "schedule") return "drift";
  if (r.type === "proposed") return planOnlyKind(r);
  return r.type;
}

const KIND_LABEL: Record<Exclude<RunKind, "all">, string> = {
  tracked: "Tracked",
  destroy: "Destroy",
  pr: "PR plan",
  bulk: "Bulk plan",
  drift: "Drift check",
  command: "Command",
};

const PAGE = 50;

export function RunsHistory({
  runs,
  kind,
  onKind,
  emailOf,
  firstRun,
}: {
  runs: Run[];
  kind: RunKind;
  onKind: (k: RunKind) => void;
  emailOf: (id: string | null) => string | null;
  /** Shown instead of the list when the env has never run (its next steps). */
  firstRun?: ReactNode;
}) {
  const [limit, setLimit] = useState(PAGE);
  if (runs.length === 0 && firstRun) return <>{firstRun}</>;
  const filtered = runs.filter((r) => kind === "all" || kindOf(r) === kind);
  return (
    <div className="flex flex-col gap-3">
      <label className="flex items-center gap-3 self-start">
        <span className="sr-only">Show</span>
        <NativeSelect value={kind} onChange={(e) => onKind(e.target.value as RunKind)}>
          {KINDS.map((k) => (
            <option key={k.value} value={k.value}>
              {k.label}
            </option>
          ))}
        </NativeSelect>
        <span className="text-[14px] text-muted tabular-nums">
          {filtered.length} {filtered.length === 1 ? "run" : "runs"}
        </span>
      </label>
      {filtered.length === 0 ? (
        <EmptyState title="No run of this kind yet." />
      ) : (
        <div className="overflow-x-auto">
          <Table>
            <thead>
              <tr>
                <Th>Run</Th>
                <Th>Kind</Th>
                <Th>Outcome</Th>
                <Th className="max-md:hidden">Phases</Th>
                <Th>Commit</Th>
                <Th>Trigger</Th>
                <Th>Started</Th>
                <Th className="max-md:hidden">Duration</Th>
              </tr>
            </thead>
            <tbody>
              {filtered.slice(0, limit).map((r) => (
                <tr key={r.id} className="hover:bg-raised/50">
                  <Td>
                    <Link to={`/runs/${r.id}`} className="cell-link font-data text-[13px]">
                      {shortId(r.id)}
                    </Link>
                  </Td>
                  <Td className="text-muted">{KIND_LABEL[kindOf(r)]}</Td>
                  <Td>
                    <RunStateBadge run={r} />
                  </Td>
                  <Td className="max-md:hidden">
                    <PhaseRail variant="mini" segments={buildSegments(r)} />
                  </Td>
                  <Td>
                    <Sha value={r.commit_sha} />
                  </Td>
                  <Td className="text-muted">
                    {r.triggered_by === "manual"
                      ? (emailOf(r.trigger_user_id) ?? "user")
                      : r.triggered_by === "schedule"
                        ? "drift check"
                        : r.triggered_by}
                  </Td>
                  <Td className="text-muted">
                    <RelativeTime value={r.created_at} />
                  </Td>
                  <Td className="text-muted tabular-nums max-md:hidden">
                    {r.finished_at
                      ? formatDuration(
                          (new Date(r.finished_at).getTime() - new Date(r.created_at).getTime()) / 1000,
                        )
                      : "—"}
                  </Td>
                </tr>
              ))}
            </tbody>
          </Table>
        </div>
      )}
      {filtered.length > limit && (
        <Button className="self-start" onClick={() => setLimit((l) => l + PAGE)}>
          Show {Math.min(PAGE, filtered.length - limit)} more
        </Button>
      )}
    </div>
  );
}
