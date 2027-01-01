import { useState } from "react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router-dom";
import { describe, expect, it } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { Stack } from "@/api/types";
import type { EnvEntry } from "@/features/data/spaceEnvs";
import { makeEnv, makeRun } from "@/lib/__fixtures__/factories";
import { summarizeEnv } from "@/lib/envSummary";
import { Matrix, type Selection } from "./Matrix";

const stack = (name: string) => ({ id: name, name, space_id: "sp1" }) as Stack;
const [API, NET, OLD] = [stack("api"), stack("net"), stack("old")];
const entry = (s: Stack, name: string, tier: string): EnvEntry => {
  const env = makeEnv({ id: `${s.id}-${name}`, stack_id: s.id, name, tier });
  const runs = [makeRun({ id: `run-${env.id}`, environment_id: env.id, state: "finished" })];
  return {
    stack: s,
    env,
    tier: undefined,
    runs,
    summary: summarizeEnv(env, runs),
    rights: null,
    whoMayConfirm: null,
  };
};
// net has two production regions and no staging; old has production only.
const ENTRIES = [
  entry(API, "dev", "dev"),
  entry(API, "staging", "staging"),
  entry(API, "prod", "prod"),
  entry(NET, "dev", "dev"),
  entry(NET, "prod-ew1", "prod"),
  entry(NET, "prod-uw2", "prod"),
  entry(OLD, "prod", "prod"),
];

function Harness({ initial = null }: { initial?: Selection | null }) {
  const [selected, setSelected] = useState(initial);
  return (
    <Matrix
      stacks={[API, NET, OLD]}
      entries={ENTRIES}
      columns={["dev", "staging", "prod"]}
      selected={selected}
      onSelect={setSelected}
      downstream={new Map()}
      envHref={(s, e) => `/${s}/${e}`}
      onToggleCascade={() => undefined}
      fourEyesTiers={new Set(["prod"])}
    />
  );
}
const Path = () => <output>{useLocation().pathname}</output>;
const mount = (initial?: Selection) =>
  render(
    <MemoryRouter>
      <Harness initial={initial} />
      <Routes>
        <Route path="*" element={<Path />} />
      </Routes>
    </MemoryRouter>,
  );

const cell = (name: RegExp) => screen.getByRole("gridcell", { name });
/** Press keys one by one from the focused cell; the env each one lands on. */
async function walk(from: RegExp, keys: [key: string, lands: RegExp][]) {
  act(() => cell(from).focus());
  for (const [key, lands] of keys) {
    fireEvent.keyDown(document.activeElement!, { key });
    await waitFor(() => expect(cell(lands)).toHaveFocus());
  }
}

describe("Matrix", () => {
  it("has one column per tier, and one cell per environment", () => {
    mount();
    expect(screen.getAllByRole("columnheader").map((h) => h.textContent)).toEqual([
      "Stack",
      "dev",
      "staging",
      "prodfour-eyes",
    ]);
    expect(screen.getAllByRole("rowheader").map((h) => h.textContent)).toEqual(["api", "net", "old"]);
    expect(screen.getByRole("rowheader", { name: "net" })).toHaveAttribute("rowspan", "2");
    expect(cell(/net \/ prod-uw2/)).toBeInTheDocument();
    expect(cell(/net has no staging environment/)).toHaveAttribute("rowspan", "2");
  });

  it("names the environments only in the columns whose tier does not say it", () => {
    mount();
    expect(within(cell(/net \/ prod-ew1/)).getByText("prod-ew1")).toBeInTheDocument();
    expect(within(cell(/api \/ prod/)).getByText("prod")).toBeInTheDocument(); // next to prod-ew1
    expect(within(cell(/api \/ dev/)).queryByText("dev")).toBeNull();
  });

  it("has one tab stop: the selected cell, else the first environment", () => {
    const { unmount } = mount();
    const stops = () => screen.getAllByRole("gridcell").filter((c) => c.tabIndex === 0);
    expect(stops()).toEqual([cell(/api \/ dev/)]);
    unmount();
    mount({ stack: "net", env: "prod-uw2" });
    expect(stops()).toEqual([cell(/net \/ prod-uw2/)]);
    expect(cell(/net \/ prod-uw2/)).toHaveAttribute("aria-selected", "true");
  });

  it("moves to the next environment in a direction, over the gaps", async () => {
    mount();
    await walk(/api \/ dev/, [
      ["ArrowDown", /net \/ dev/],
      ["ArrowDown", /net \/ dev/], // old has no dev
      ["l", /net \/ prod-ew1/], // no staging
      ["j", /net \/ prod-uw2/],
      ["ArrowLeft", /net \/ dev/], // from the stack's second line
      ["End", /net \/ prod-ew1/],
      ["Home", /net \/ dev/],
      ["ArrowUp", /api \/ dev/],
      ["l", /api \/ staging/],
      ["l", /api \/ prod/],
    ]);
  });

  it("opens the environment with Enter and its run with r", async () => {
    mount();
    act(() => cell(/net \/ prod-uw2/).focus());
    fireEvent.keyDown(document.activeElement!, { key: "Enter" });
    expect(screen.getByRole("status")).toHaveTextContent("/net/prod-uw2");
    fireEvent.keyDown(document.activeElement!, { key: "r" });
    expect(screen.getByRole("status")).toHaveTextContent("/runs/run-net-prod-uw2");
  });
});
