import type { Space } from "@/api/types";
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { ApiError } from "@/api/client";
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
const SPACE: Space = {
  id: "sp1",
  name: "demo",
  description: null,
  created_at: "2026-01-01T00:00:00Z",
  my_role: "admin",
};

function setup(profiles: Record<string, CloudProfile>, admin = true, cached?: Record<string, CloudProfile>) {
  state.admin = admin;
  mocks.get.mockResolvedValue(profiles);
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  if (cached) qc.setQueryData(["space-aws-profiles", "sp1"], cached);
  render(
    <QueryClientProvider client={qc}>
      <TooltipProvider>
        <MemoryRouter>
          <SpaceAwsProfiles space={SPACE} />
        </MemoryRouter>
      </TooltipProvider>
    </QueryClientProvider>,
  );
  return qc;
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
      expect(mocks.put).toHaveBeenCalledWith(
        "sp1",
        { tfstates: TFSTATES, admin: TFSTATES },
        { tfstates: TFSTATES },
      ),
    );
    expect(await screen.findByText("Saved")).toBeInTheDocument();
  });

  it("follows the stored set while nothing is edited", async () => {
    // Opened on a cached set, before the refetch brings a profile someone just imported.
    setup({ tfstates: TFSTATES, imported: TFSTATES }, true, { tfstates: TFSTATES });
    expect(screen.getByRole("textbox", { name: "Profile tfstates name" })).toBeInTheDocument();
    expect(await screen.findByRole("textbox", { name: "Profile imported name" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
    expect(screen.queryByText(/Removing a profile/)).toBeNull();
    expect(screen.queryByText(/changed while you were editing/)).toBeNull();
  });

  it("blocks a save that would undo someone else's, and loads the current set", async () => {
    const qc = setup({ tfstates: TFSTATES });
    const region = await screen.findByLabelText("Profile tfstates region");
    fireEvent.change(region, { target: { value: "eu-west-1" } });
    mocks.get.mockResolvedValue({ imported: TFSTATES, tfstates: TFSTATES });
    await act(() => qc.invalidateQueries());
    expect(await screen.findByText("These profiles changed while you were editing")).toBeInTheDocument();
    expect(screen.getByLabelText("Profile tfstates region")).toHaveValue("eu-west-1"); // still there
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Discard my changes and load them" }));
    expect(screen.getByRole("textbox", { name: "Profile imported name" })).toBeInTheDocument();
    expect(screen.getByLabelText("Profile tfstates region")).toHaveValue("");
    expect(screen.queryByText("These profiles changed while you were editing")).toBeNull();
  });

  it("reads the set again when the API answers that it changed", async () => {
    mocks.put.mockRejectedValue(new ApiError(409, "AWS profiles changed", "Reload, then edit again."));
    setup({ tfstates: TFSTATES });
    fireEvent.change(await screen.findByLabelText("Profile tfstates region"), {
      target: { value: "eu-west-1" },
    });
    mocks.get.mockResolvedValue({ imported: TFSTATES, tfstates: TFSTATES });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByText("These profiles changed while you were editing")).toBeInTheDocument();
    expect(screen.queryByText("The API refused the profiles")).toBeNull();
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
