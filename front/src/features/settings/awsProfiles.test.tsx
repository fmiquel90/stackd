import { afterEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import type { CloudProfile, SpaceAwsSetup } from "@/api/resources";
import { TooltipProvider } from "@/ui/overlays";

const mocks = vi.hoisted(() => ({ get: vi.fn(), put: vi.fn(), awsSetup: vi.fn() }));
const state = vi.hoisted(() => ({ admin: true }));
vi.mock("@/auth/session", () => ({ useIsAdmin: () => state.admin }));
vi.mock("@/api/resources", () => ({
  spaceAwsProfiles: mocks,
  cloudApi: {},
  tiers: {
    list: vi.fn(async () => [
      { id: "t2", name: "prod", position: 2 },
      { id: "t1", name: "dev", position: 1 },
    ]),
  },
}));

const { SpaceAwsProfiles } = await import("./awsProfiles");

const TFSTATES: CloudProfile = {
  plan_role_arn: "arn:aws:iam::210987654321:role/tfstates-plan",
  apply_role_arn: "arn:aws:iam::210987654321:role/tfstates-apply",
  region: null,
};
const SPACE = { id: "sp1", name: "demo", description: null, created_at: "2026-01-01T00:00:00Z" };

function setup(profiles: Record<string, CloudProfile>, admin = true) {
  state.admin = admin;
  mocks.get.mockResolvedValue(profiles);
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <TooltipProvider>
        <MemoryRouter>
          <SpaceAwsProfiles space={SPACE} />
        </MemoryRouter>
      </TooltipProvider>
    </QueryClientProvider>,
  );
}

afterEach(() => vi.clearAllMocks());

describe("AWS profiles of a space (DESIGN §5.10)", () => {
  it("adds a profile and saves the whole set", async () => {
    mocks.put.mockImplementation(async (_id: string, p: Record<string, CloudProfile>) => p);
    setup({ tfstates: TFSTATES });
    fireEvent.click(await screen.findByRole("button", { name: "Add profile" }));
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
    fireEvent.change(screen.getByLabelText("Profile 2 name"), { target: { value: "admin" } });
    fireEvent.change(screen.getByLabelText("Profile admin plan role ARN"), {
      target: { value: TFSTATES.plan_role_arn },
    });
    fireEvent.change(screen.getByLabelText("Profile admin apply role ARN"), {
      target: { value: TFSTATES.apply_role_arn },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(mocks.put).toHaveBeenCalledWith("sp1", { tfstates: TFSTATES, admin: TFSTATES }),
    );
    expect(await screen.findByText("Saved")).toBeInTheDocument();
  });

  it("warns before a profile goes away", async () => {
    setup({ tfstates: TFSTATES });
    fireEvent.click(await screen.findByRole("button", { name: /Remove Profile tfstates/ }));
    expect(screen.getByText("Removing a profile stops the code that names it")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Save" })).toBeEnabled();
  });

  it("is read-only for anyone but an instance admin, with the reason", async () => {
    setup({ tfstates: TFSTATES }, false);
    expect(await screen.findByText("tfstates")).toBeInTheDocument();
    expect(screen.getByText(/requires the instance admin role/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Save" })).toBeNull();
  });

  it("generates the AWS documents for the tiers picked only", async () => {
    const doc: SpaceAwsSetup = {
      issuer: "https://stackd.example.com",
      audience: "sts.amazonaws.com",
      tiers: ["prod"],
      subjects: { plan: ["run:prod:*:plan"], apply: ["run:prod:*:apply"] },
      providers: [],
      roles: [],
      warnings: [],
      notes: [],
    };
    mocks.awsSetup.mockResolvedValue(doc);
    setup({ tfstates: TFSTATES });
    const details = (await screen.findByText("AWS setup")).closest("details")!;
    details.open = true;
    fireEvent(details, new Event("toggle"));
    const prod = await screen.findByRole("checkbox", { name: "prod" });
    expect(mocks.awsSetup).not.toHaveBeenCalled();
    fireEvent.click(prod);
    expect(await screen.findByText("run:prod:*:apply")).toBeInTheDocument();
    expect(mocks.awsSetup).toHaveBeenCalledWith("sp1", ["prod"]);
  });
});
