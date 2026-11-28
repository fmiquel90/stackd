import { afterEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ApiError } from "@/api/client";
import type { CloudIntegration } from "@/api/resources";
import type { Role, User } from "@/api/types";
import { TooltipProvider } from "@/ui/overlays";

const mocks = vi.hoisted(() => ({ get: vi.fn(), put: vi.fn(), remove: vi.fn(), test: vi.fn() }));
vi.mock("@/api/resources", () => ({ cloudApi: mocks }));

// Imported after the mock.
const { CloudPanel } = await import("./CloudPanel");

const STATE = "arn:aws:iam::210987654321:role/tfstates-plan";
const STATE_APPLY = "arn:aws:iam::210987654321:role/tfstates-apply";

const INTEGRATION: CloudIntegration = {
  id: "ci1",
  provider: "aws",
  plan_role_arn: "arn:aws:iam::123456789012:role/plan",
  apply_role_arn: "arn:aws:iam::123456789012:role/apply",
  region: "eu-west-1",
  session_duration: 3600,
  profiles: {
    tfstates: { plan_role_arn: STATE, apply_role_arn: STATE_APPLY, region: null },
    "prod-admin": { plan_role_arn: STATE, apply_role_arn: STATE_APPLY, region: null },
  },
  state_profile: "tfstates",
  warnings: [],
};

function renderAs(
  role: Role,
  integration: CloudIntegration | null,
  { managedState = false, backendConfig = null as Record<string, unknown> | null } = {},
) {
  const user: User = {
    id: "u1",
    kind: "human",
    email: `${role}@dev.local`,
    display_name: null,
    avatar_url: null,
    role,
    allowed_tiers: [],
    can_destroy: false,
    disabled: false,
    onboarded: true,
    last_login_at: null,
  };
  const qc = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } });
  qc.setQueryData(["session"], user);
  qc.setQueryData(["cloud-integration", "e1"], integration);
  render(
    <QueryClientProvider client={qc}>
      <TooltipProvider>
        <CloudPanel envId="e1" envName="prod" managedState={managedState} backendConfig={backendConfig} />
      </TooltipProvider>
    </QueryClientProvider>,
  );
  return qc;
}

afterEach(() => vi.clearAllMocks());

describe("cloud integration panel (DESIGN §5.8)", () => {
  it("explains the static fallback and offers OIDC to an admin only", () => {
    renderAs("admin", null);
    expect(screen.getByText("No cloud integration")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Configure OIDC" }));
    expect(screen.getByLabelText(/Plan role ARN/)).toHaveValue("");
    expect(screen.getByLabelText(/Session duration/)).toHaveValue(3600);
  });

  it("tells everyone else why they cannot configure it", () => {
    renderAs("writer", null);
    expect(screen.queryByRole("button", { name: "Configure OIDC" })).toBeNull();
    expect(screen.getByText(/requires the instance admin role/)).toBeInTheDocument();
  });

  it("is read-only for a non-admin, with the reason", () => {
    renderAs("writer", INTEGRATION);
    expect(screen.getByText("profile tfstates")).toBeInTheDocument();
    expect(screen.getByText("prod-admin")).toBeInTheDocument();
    expect(screen.getByText(/Read-only/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Save" })).toBeNull();
  });

  it("shows the shadowed static credentials by name", () => {
    renderAs("writer", {
      ...INTEGRATION,
      warnings: [
        { code: "static_aws_credentials_shadowed", variables: ["AWS_ACCESS_KEY_ID"], detail: "Dropped." },
      ],
    });
    expect(screen.getByText("AWS_ACCESS_KEY_ID")).toBeInTheDocument();
  });

  it("edits the state profile above the other profiles of an unmanaged env", () => {
    renderAs("admin", INTEGRATION);
    expect(screen.getByLabelText(/^State profile name/)).toHaveValue("tfstates");
    // The other profiles are in the table; the state one is not listed twice.
    expect(screen.getByLabelText("Profile prod-admin name")).toHaveValue("prod-admin");
    expect(screen.queryByLabelText("Profile tfstates name")).toBeNull();
  });

  it("only notes that managed state needs no AWS identity", () => {
    renderAs("admin", INTEGRATION, { managedState: true });
    expect(screen.getByText(/needs no AWS identity/)).toBeInTheDocument();
    expect(screen.queryByLabelText(/^State profile name/)).toBeNull();
    expect(screen.getByLabelText("Profile tfstates name")).toHaveValue("tfstates");
  });

  it("blocks Save on an invalid field and shows the error under it", () => {
    renderAs("admin", INTEGRATION);
    fireEvent.change(screen.getByLabelText(/^Plan role ARN/), {
      target: { value: "arn:aws:iam::123:role/x" },
    });
    expect(screen.getAllByText(/Not an IAM role ARN/)).toHaveLength(1);
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
    expect(screen.getByText(/Save is blocked/)).toBeInTheDocument();
  });

  it("refuses a state profile next to a backend config profile", () => {
    renderAs("admin", INTEGRATION, { backendConfig: { profile: "x" } });
    expect(screen.getByRole("alert")).toHaveTextContent(/backend config already sets/);
  });

  it("saves the whole object and shows the API's refusal", async () => {
    mocks.put.mockRejectedValueOnce(
      new ApiError(422, "Conflicting backend profile", "remove `profile` from the backend config"),
    );
    renderAs("admin", INTEGRATION);
    fireEvent.change(screen.getByLabelText(/^Region \(optional\)/), {
      target: { value: "eu-west-3" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(mocks.put).toHaveBeenCalled());
    expect(mocks.put.mock.calls[0][1]).toMatchObject({
      region: "eu-west-3",
      state_profile: "tfstates",
      profiles: { tfstates: { plan_role_arn: STATE }, "prod-admin": { apply_role_arn: STATE_APPLY } },
    });
    expect(await screen.findByText(/remove `profile` from the backend config/)).toBeInTheDocument();
  });

  it("shows the assumed role, or the STS error verbatim", async () => {
    mocks.test.mockResolvedValueOnce({ assumed_role: "arn:aws:sts::123456789012:assumed-role/plan/s" });
    renderAs("admin", INTEGRATION);
    fireEvent.click(screen.getByRole("button", { name: "Test plan role" }));
    expect(await screen.findByText("arn:aws:sts::123456789012:assumed-role/plan/s")).toBeInTheDocument();
    mocks.test.mockRejectedValueOnce(new ApiError(422, "AssumeRole failed", "AccessDenied: not authorized"));
    fireEvent.click(screen.getByRole("button", { name: "Test plan role" }));
    expect(await screen.findByText("AccessDenied: not authorized")).toBeInTheDocument();
  });

  it("removes the integration only once the env name is typed", async () => {
    mocks.remove.mockResolvedValueOnce(undefined);
    renderAs("admin", INTEGRATION);
    fireEvent.click(screen.getByRole("button", { name: "Remove integration" }));
    const confirm = screen.getAllByRole("button", { name: "Remove integration" }).at(-1)!;
    expect(confirm).toBeDisabled();
    fireEvent.change(screen.getByLabelText(/Type prod to confirm/), { target: { value: "prod" } });
    fireEvent.click(confirm);
    await waitFor(() => expect(mocks.remove).toHaveBeenCalledWith("e1"));
    expect(await screen.findByText("No cloud integration")).toBeInTheDocument();
  });
});
