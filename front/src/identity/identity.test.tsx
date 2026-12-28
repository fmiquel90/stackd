import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { ApiError } from "@/api/client";
import { MemoryRouter } from "react-router-dom";
import { ALICE, BOB, TIERS, makeEnv, makeRun } from "@/lib/__fixtures__/factories";
import { runRights, whoMayConfirm } from "@/lib/permissions";
import { RunActionBar } from "./RunActionBar";
import { addressBreaks } from "./PlanDiff";
import { RunStateBadge } from "./StateBadge";
import { TypeToConfirm } from "./TypeToConfirm";
import { EnvCell } from "./EnvCell";
import { PhaseRail } from "./PhaseRail";
import type { Segment } from "@/lib/phases";
import { summarizeEnv } from "@/lib/envSummary";
import { TooltipProvider } from "@/ui/overlays";

const env = makeEnv();
const prod = TIERS[2];

type BarExtra = Partial<Parameters<typeof RunActionBar>[0]>;

function bar(me = ALICE, run = makeRun(), extra: BarExtra = {}, onEnv = env, tier = prod) {
  const rights = runRights(run, onEnv, tier, me);
  const handlers = { onConfirm: vi.fn(), onDiscard: vi.fn(), onCancel: vi.fn(), onReplan: vi.fn() };
  const ui = (more: BarExtra = {}) => (
    <MemoryRouter>
      <TooltipProvider>
        <RunActionBar
          run={run}
          env={onEnv}
          stackName="demo-network"
          rights={rights}
          me={me}
          triggerer="bob@dev.local"
          whoMayConfirm={whoMayConfirm(run, onEnv, rights, "bob@dev.local")}
          cascade={[]}
          destroyed={[]}
          replaced={[]}
          {...handlers}
          {...extra}
          {...more}
        />
      </TooltipProvider>
    </MemoryRouter>
  );
  const view = render(ui());
  return { ...view, ...handlers, rerenderWith: (more: BarExtra) => view.rerender(ui(more)) };
}

describe("StateBadge", () => {
  it("never says only 'finished': applied and no changes read differently (gap 4)", () => {
    const { rerender } = render(<RunStateBadge run={makeRun({ state: "finished", confirmed_at: "x" })} />);
    expect(screen.getByText("Applied")).toBeInTheDocument();
    rerender(
      <RunStateBadge run={makeRun({ state: "finished", plan_summary: { add: 0, change: 0, destroy: 0 } })} />,
    );
    expect(screen.getByText("No changes")).toBeInTheDocument();
  });
  it("says where a run failed", () => {
    render(
      <RunStateBadge
        run={makeRun({
          state: "failed",
          check_results: { results: [{ name: "p", status: "fail", stage: "after_plan" }] },
        })}
      />,
    );
    expect(screen.getByText("Failed at check")).toBeInTheDocument();
  });
  it("labels the personal decision signal in text", () => {
    render(<RunStateBadge run={makeRun()} decision="needsYou" />);
    expect(screen.getByText("· needs you")).toBeInTheDocument();
  });
});

describe("RunActionBar", () => {
  it("shows bob why he cannot confirm, in visible text — once — and lets him ask for a review", () => {
    const onAskReview = vi.fn();
    bar(BOB, makeRun(), { onAskReview, triggerer: "you" });
    const confirm = screen.getByRole("button", { name: /Confirm apply/ });
    // aria-disabled, not disabled: still reachable by Tab, its reason read with it.
    expect(confirm).toHaveAttribute("aria-disabled", "true");
    expect(confirm).not.toBeDisabled();
    expect(screen.getByText(/approver role required · you triggered this run \(four-eyes/)).toBeVisible();
    expect(confirm).toHaveAttribute("aria-describedby");
    expect(screen.getByText(/needs an approver with tier prod other than bob@dev.local/)).toBeInTheDocument();
    // Not repeated in the context line.
    expect(screen.queryByText(/you cannot confirm/)).toBeNull();
    expect(screen.queryByText(/someone else must confirm/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Ask for review" }));
    expect(onAskReview).toHaveBeenCalledOnce();
  });
  it("tells alice the decision is hers, with the four-eyes context", () => {
    bar(ALICE);
    expect(screen.getByRole("button", { name: /Confirm apply/ })).toBeEnabled();
    expect(screen.getByText("Waiting for your decision.")).toBeInTheDocument();
    expect(screen.getByText(/bob@dev.local triggered it, someone else must confirm/)).toBeInTheDocument();
  });
  it("does not keep decision copy once the run is over", () => {
    bar(
      ALICE,
      makeRun({
        state: "finished",
        confirmed_at: "x",
        confirmed_by_user_id: "user-alice",
        finished_at: "2026-10-10T20:05:00Z",
      }),
      { confirmer: "alice@dev.local" },
    );
    expect(screen.queryByText(/someone else must confirm/)).toBeNull();
    expect(screen.getByText(/triggered by bob@dev.local, confirmed by alice@dev.local/)).toBeInTheDocument();
  });
  it("names who discarded a run", () => {
    bar(ALICE, makeRun({ state: "discarded", finished_at: "x" }), { endedBy: "alice@dev.local" });
    expect(screen.getByText("Discarded by alice@dev.local — nothing was applied.")).toBeInTheDocument();
  });
  it("links the runs a finished run triggered instead of the forecast", () => {
    bar(ALICE, makeRun({ state: "finished", confirmed_at: "x", finished_at: "x" }), {
      cascade: [{ label: "demo-app/prod", likelihood: "plans_if_outputs_change" }],
      triggered: [{ id: "r2", label: "demo-app/prod run 94dc5b8b", href: "/runs/r2" }],
    });
    expect(screen.getByRole("link", { name: "demo-app/prod run 94dc5b8b" })).toHaveAttribute(
      "href",
      "/runs/r2",
    );
    expect(screen.queryByText(/if outputs change/)).toBeNull();
  });
  it("drops “and a worker” when the environment is what holds a queued run", () => {
    bar(ALICE, makeRun({ state: "queued", claimed_at: null }), { queuedFor: "environment" });
    expect(screen.getByText("Queued — waiting for the environment.")).toBeInTheDocument();
  });
  it("says a mocked plan is blocked in plain words, once", () => {
    bar(ALICE, makeRun({ used_mocks: true }));
    expect(screen.getByText("Apply is blocked: this plan used placeholder values.")).toBeInTheDocument();
    expect(screen.queryByText(/allow_mock_apply/)).toBeNull();
    // No line below the bar repeats it: the headline is what describes the disabled button.
    expect(screen.getByRole("button", { name: /Confirm apply/ })).toHaveAccessibleDescription(
      "Apply is blocked: this plan used placeholder values.",
    );
  });
  it("links the help of the refusal it shows, not of a gate the headline already states", () => {
    // alice's own run on a four-eyes tier, blocked for everyone too: only four-eyes is listed below the bar.
    for (const blocked of [{ used_mocks: true }, { used_secret_fallback: true }]) {
      const { unmount } = bar(ALICE, makeRun({ ...blocked, trigger_user_id: ALICE.id }));
      const reason = screen.getByText("Confirm unavailable:").closest("li")!;
      expect(reason).toHaveTextContent("you triggered this run (four-eyes needs someone else)");
      expect(within(reason).getAllByRole("link")).toHaveLength(1);
      expect(within(reason).getByRole("link", { name: /How four-eyes works/ })).toBeInTheDocument();
      unmount();
    }
  });
  it("puts no live region on the headline (state changes are announced once by the page)", () => {
    const { container } = bar(ALICE);
    expect(container.querySelector('[aria-live="polite"]')).toBeNull();
  });
  it("does not offer confirm or discard on a finished run", () => {
    bar(ALICE, makeRun({ state: "finished", confirmed_at: "x", confirmed_by_user_id: "user-alice" }));
    expect(screen.queryByRole("button", { name: /Confirm/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /Discard/ })).toBeNull();
  });
});

describe("TypeToConfirm", () => {
  it("enables the submit only on the exact name, and lists every destroyed address", () => {
    const onConfirm = vi.fn();
    render(
      <TypeToConfirm
        name="prod"
        verb="destroy"
        because={["destroy run"]}
        counts={{ add: 0, change: 0, destroy: 2 }}
        destroyed={["a.one", "a.two"]}
        replaced={[]}
        cascade={[]}
        onConfirm={onConfirm}
        onCancel={vi.fn()}
      />,
    );
    expect(screen.getByText("a.one")).toBeInTheDocument();
    expect(screen.getByText("a.two")).toBeInTheDocument();
    const submit = screen.getByRole("button", { name: "Confirm destroy on prod" });
    expect(submit).toBeDisabled();
    fireEvent.change(screen.getByLabelText(/to confirm/), { target: { value: "Prod" } });
    expect(submit).toBeDisabled();
    fireEvent.change(screen.getByLabelText(/to confirm/), { target: { value: "prod" } });
    fireEvent.click(submit);
    expect(onConfirm).toHaveBeenCalledOnce();
  });
});

describe("EnvCell", () => {
  it("lets a long state badge wrap under the mini rail instead of overflowing the cell", () => {
    const run = makeRun({
      state: "failed",
      confirmed_at: "2026-10-10T20:01:00Z",
      finished_at: "2026-10-10T20:02:00Z",
    });
    render(<EnvCell summary={summarizeEnv(env, [run])} />);
    const row = screen.getByText(/failed during apply/i).closest("span.flex");
    expect(row?.className).toContain("flex-wrap");
  });
  it("says in words, with a glyph, that the state changed outside Stackd (SPECS §19.7)", () => {
    const run = makeRun({ state: "finished", confirmed_at: "x", finished_at: "2026-10-10T20:02:00Z" });
    const changed = makeEnv({
      managed_state: false,
      out_of_band_change: {
        detected_at: "2026-11-20T10:00:00Z",
        run_id: "run-9",
        expected_serial: 41,
        expected_lineage: "lin-a",
        observed_serial: 43,
        observed_lineage: "lin-a",
      },
    });
    const { rerender } = render(<EnvCell summary={summarizeEnv(changed, [run])} />);
    const chip = screen.getByText("Outside");
    expect(chip.closest("[title]")?.getAttribute("title")).toMatch(/changed outside Stackd/);
    expect(chip.parentElement?.textContent).toContain("⇄");
    rerender(<EnvCell summary={summarizeEnv(makeEnv(), [run])} />);
    expect(screen.queryByText("OUTSIDE")).toBeNull();
  });
});

describe("RunActionBar — stopping a run a worker executes", () => {
  function barFor(run: ReturnType<typeof makeRun>, onCancel = vi.fn(), onEnv = env) {
    const rights = runRights(run, onEnv, onEnv.tier === "prod" ? prod : TIERS[1], ALICE);
    render(
      <MemoryRouter>
        <TooltipProvider>
          <RunActionBar
            run={run}
            env={onEnv}
            rights={rights}
            me={ALICE}
            whoMayConfirm={null}
            cascade={[]}
            destroyed={[]}
            replaced={[]}
            onConfirm={vi.fn()}
            onDiscard={vi.fn()}
            onCancel={onCancel}
            onReplan={vi.fn()}
          />
        </TooltipProvider>
      </MemoryRouter>,
    );
    return onCancel;
  }

  it("stops your own plan on an ordinary environment with one click", () => {
    const staging = makeEnv({ id: "env-staging", name: "staging", tier: "staging" });
    const onCancel = barFor(makeRun({ state: "planning", trigger_user_id: ALICE.id }), vi.fn(), staging);
    fireEvent.click(screen.getByRole("button", { name: /Stop run/ }));
    expect(onCancel).toHaveBeenCalledTimes(1);
  });
  it("asks before stopping someone else's plan on a four-eyes tier", () => {
    const onCancel = barFor(makeRun({ state: "planning" }));
    fireEvent.click(screen.getByRole("button", { name: /Stop run/ }));
    expect(onCancel).not.toHaveBeenCalled();
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Stop run" }));
    expect(onCancel).toHaveBeenCalledTimes(1);
  });
  it("makes stopping an apply a deliberate second click", () => {
    const onCancel = barFor(makeRun({ state: "applying" }));
    fireEvent.click(screen.getByRole("button", { name: /Stop apply/ }));
    expect(onCancel).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: /partly applied/ }));
    expect(onCancel).toHaveBeenCalledTimes(1);
  });
  it("says a stop was requested, and lets it be asked again", () => {
    barFor(makeRun({ state: "planning", cancel_requested_at: "2026-10-10T20:01:00Z" }));
    expect(screen.getByText(/Stop requested — waiting for the worker/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Stop again/ })).toBeEnabled();
  });
});

describe("PlanDiff — resource addresses", () => {
  it("offers line breaks only at the address structure, never inside a name", () => {
    const { container } = render(<>{addressBreaks('module.vpc.aws_subnet.private["eu-west-1a"]')}</>);
    expect(container.textContent).toBe('module.vpc.aws_subnet.private["eu-west-1a"]');
    // after each "." and before "[": module.|vpc.|aws_subnet.|private|["eu-west-1a"]
    expect(container.querySelectorAll("wbr")).toHaveLength(4);
  });

  it("leaves a single-segment name untouched", () => {
    const { container } = render(<>{addressBreaks("nat_gateway")}</>);
    expect(container.querySelectorAll("wbr")).toHaveLength(0);
  });
});

describe("PhaseRail", () => {
  const segments = [
    { key: "prepare", label: "Prepare", status: "done" },
    { key: "plan", label: "Plan", status: "done", meta: "<1s · +1 ~0 −0" },
    { key: "decision", label: "Decision", status: "waiting" },
  ] as Segment[];

  it("draws one glyph per vertical segment, not a dot beside it", () => {
    const { container } = render(<PhaseRail segments={segments} />);
    const rail = container.querySelector("ol")!;
    expect(rail.textContent!.match(/●/g)).toHaveLength(2);
    expect(rail.textContent!.match(/⏸/g)).toHaveLength(1);
    expect(rail.querySelector(".rounded-full")).toBeNull();
  });

  it("keeps the plan counts on one line", () => {
    render(<PhaseRail segments={segments} variant="horizontal" />);
    const counts = screen.getByText("+1 ~0 −0", { exact: false });
    expect(counts.className).toContain("truncate"); // nowrap + ellipsis
  });

  it("horizontal: puts each metadata part on its own line, cut rather than overlapping", () => {
    render(<PhaseRail segments={segments} variant="horizontal" />);
    const duration = screen.getByText("<1s");
    expect(duration.className).toContain("truncate");
    expect(duration.parentElement?.className).toContain("flex-col");
    expect(duration.closest("li")?.className).toContain("min-w-0");
  });
});

describe("RunActionBar — ending a run (Discard / Cancel friction)", () => {
  const staging = makeEnv({ id: "env-staging", name: "staging", tier: "staging" });

  it("asks before discarding someone else's plan, and says whose it is", () => {
    const { onDiscard } = bar(ALICE);
    const discard = screen.getByRole("button", { name: "Discard" });
    expect(discard).toHaveAttribute("aria-keyshortcuts", "Shift+D");
    fireEvent.click(discard);
    expect(onDiscard).not.toHaveBeenCalled();
    const dialog = screen.getByRole("dialog");
    expect(dialog).toHaveTextContent(/Discard this plan on demo-network\/prod\?.*triggered by bob@dev.local/);
    fireEvent.click(within(dialog).getByRole("button", { name: "Discard plan" }));
    expect(onDiscard).toHaveBeenCalledOnce();
  });

  it("asks on a protected environment even for your own run", () => {
    const prot = makeEnv({ id: "env-staging", name: "staging", tier: "staging", protected: true });
    const { onDiscard } = bar(ALICE, makeRun({ trigger_user_id: ALICE.id }), {}, prot, TIERS[1]);
    fireEvent.click(screen.getByRole("button", { name: "Discard" }));
    expect(onDiscard).not.toHaveBeenCalled();
    expect(screen.getByRole("dialog")).toBeInTheDocument();
  });

  it("discards your own run on an ordinary environment in one click", () => {
    const { onDiscard, onCancel } = bar(ALICE, makeRun({ trigger_user_id: ALICE.id }), {}, staging, TIERS[1]);
    fireEvent.click(screen.getByRole("button", { name: "Discard" }));
    expect(onDiscard).toHaveBeenCalledOnce();
    const cancel = screen.getByRole("button", { name: "Cancel run" });
    expect(cancel).toHaveAttribute("aria-keyshortcuts", "Shift+X");
    fireEvent.click(cancel);
    expect(onCancel).toHaveBeenCalledOnce();
  });
});

describe("RunActionBar — the confirm friction", () => {
  it("asks for stack/env, not the env name alone", () => {
    const { onConfirm } = bar(ALICE);
    fireEvent.click(screen.getByRole("button", { name: "Confirm apply" }));
    const dialog = screen.getByRole("dialog");
    const submit = within(dialog).getByRole("button", { name: "Confirm apply on demo-network/prod" });
    fireEvent.change(within(dialog).getByLabelText(/to confirm/), { target: { value: "prod" } });
    expect(submit).toBeDisabled();
    fireEvent.change(within(dialog).getByLabelText(/to confirm/), { target: { value: "demo-network/prod" } });
    fireEvent.click(submit);
    expect(onConfirm).toHaveBeenCalledOnce();
  });

  it("shows the API's refusal inside the open popover, not behind it", () => {
    const { rerenderWith } = bar(ALICE);
    fireEvent.click(screen.getByRole("button", { name: "Confirm apply" }));
    rerenderWith({
      error: new ApiError(500, "Internal Server Error"),
      errorAction: "confirm",
    });
    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByText("The API refused the apply")).toBeInTheDocument();
    expect(within(dialog).getByText(/Stackd failed to answer \(500\)/)).toBeInTheDocument();
  });

  it("goes through the friction, with a warning, when the plan could not be displayed", () => {
    const staging = makeEnv({ id: "env-staging", name: "staging", tier: "staging" });
    const { onConfirm } = bar(ALICE, makeRun(), { planUnavailable: true }, staging, TIERS[1]);
    fireEvent.click(screen.getByRole("button", { name: "Confirm apply" }));
    expect(onConfirm).not.toHaveBeenCalled();
    expect(
      within(screen.getByRole("dialog")).getByText("The plan could not be displayed"),
    ).toBeInTheDocument();
  });

  it("repeats the stale-plan caveat in the popover", () => {
    bar(ALICE, makeRun(), { staleNote: "Applies 2af0351 — the branch is now at b9022e3." });
    fireEvent.click(screen.getByRole("button", { name: "Confirm apply" }));
    expect(within(screen.getByRole("dialog")).getByText(/the branch is now at b9022e3/)).toBeInTheDocument();
  });

  it("shows a 422 refusal with the fields at fault", () => {
    bar(ALICE, makeRun(), {
      error: new ApiError(422, "Unprocessable", undefined, [
        { loc: ["body", "plan_options"], msg: "bad target" },
      ]),
      errorAction: "replan",
    });
    expect(screen.getByText("The API refused to plan again")).toBeInTheDocument();
    expect(screen.getByText(/bad target/)).toBeInTheDocument();
  });
});
