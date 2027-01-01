import type { Run } from "@/api/types";
import { makeEnv } from "@/lib/__fixtures__/factories";
import { summarizeEnv } from "@/lib/envSummary";
import { EnvCell } from "./EnvCell";
import { run } from "./stories.fixtures";

export default { title: "Identity / EnvCell" };

const OOB = {
  detected_at: "2026-11-20T10:00:00Z",
  run_id: "run-1",
  expected_serial: 41,
  expected_lineage: "0b9c2f1e",
  observed_serial: 43,
  observed_lineage: "0b9c2f1e",
};

const cell = (
  name: string,
  runs: Run[],
  env = makeEnv(),
  extra: Partial<Parameters<typeof EnvCell>[0]> = {},
) => (
  <div key={name} className="flex flex-col gap-1">
    <span className="eyebrow text-muted">{name}</span>
    <div className="w-[220px] border border-line bg-surface">
      <EnvCell summary={summarizeEnv(env, runs)} {...extra} />
    </div>
  </div>
);

export const States = () => (
  <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
    {cell("needs you", [run("unconfirmed")], undefined, { needsYou: true })}
    {cell("waiting on someone", [run("unconfirmed")])}
    {cell("applied", [run("applied")])}
    {cell("no changes", [run("no changes")])}
    {cell("planning", [run("planning")])}
    {cell("failed at check", [run("failed at check")])}
    {cell("failed during apply", [run("failed during apply")])}
    {cell("never run", [])}
    {cell("couldn't load (runs query failed)", [], makeEnv({ stale: true }), { unknown: true })}
    {cell("PR plan active", [{ ...run("planning"), type: "proposed" }, run("applied")])}
  </div>
);

export const Modifiers = () => (
  <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
    {cell("mocked", [run("mocked unconfirmed")])}
    {cell("drifted", [run("applied")], makeEnv({ drift_status: "drifted" }))}
    {cell(
      "changed outside Stackd",
      [run("applied")],
      makeEnv({ managed_state: false, out_of_band_change: OOB }),
    )}
    {cell("stale ↑", [run("applied")], makeEnv({ stale: true }))}
    {cell(
      "stale, other folder",
      [run("applied")],
      makeEnv({ stale: true, commits_ahead: 2, affects_project_root: false }),
    )}
    {cell("locked", [run("applied")], makeEnv({ locked: true }))}
    {cell(
      "everything",
      [run("mocked unconfirmed")],
      makeEnv({ stale: true, drift_status: "drifted", out_of_band_change: OOB, locked: true }),
    )}
  </div>
);

/** In a matrix column that holds several names (one env per region). */
export const Named = () => (
  <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
    {cell("applied", [run("applied")], undefined, { name: "prod-ew1" })}
    {cell("unconfirmed", [run("unconfirmed")], undefined, { name: "preproduction-ew1", needsYou: true })}
    {cell("never run", [], undefined, { name: "prod-uw2" })}
  </div>
);

export const SelectionAndCascade = () => (
  <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
    {cell("selected", [run("applied")], undefined, { selected: true })}
    {cell("downstream: will plan", [run("applied")], undefined, { downstream: "will_plan" })}
    {cell("downstream: if outputs change", [run("applied")], undefined, {
      downstream: "plans_if_outputs_change",
    })}
  </div>
);

export const Mobile390 = () => (
  <div className="w-[358px] border border-line bg-surface">
    <EnvCell
      summary={summarizeEnv(makeEnv({ stale: true }), [run("unconfirmed")])}
      needsYou
      className="w-full"
    />
  </div>
);
