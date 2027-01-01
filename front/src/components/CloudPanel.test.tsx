import { afterEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { ApiError } from "@/api/client";
import { MemoryRouter } from "react-router-dom";
import type { AwsSetup, CloudIntegration, CloudProfile } from "@/api/resources";
import type { Role, User } from "@/api/types";
import { TooltipProvider } from "@/ui/overlays";

const mocks = vi.hoisted(() => ({
  get: vi.fn(),
  put: vi.fn(),
  remove: vi.fn(),
  test: vi.fn(),
  awsSetup: vi.fn(),
}));
vi.mock("@/api/resources", () => ({ cloudApi: mocks, spaceAwsProfiles: { get: vi.fn() } }));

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
  {
    managedState = false,
    backendConfig = null as Record<string, unknown> | null,
    ofSpace = {} as Record<string, CloudProfile>,
  } = {},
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
  qc.setQueryData(["space-aws-profiles", "sp1"], ofSpace);
  render(
    <QueryClientProvider client={qc}>
      <TooltipProvider>
        <MemoryRouter>
          <CloudPanel
            envId="e1"
            envName="prod"
            space={{ id: "sp1", name: "demo" }}
            managedState={managedState}
            backendConfig={backendConfig}
          />
        </MemoryRouter>
      </TooltipProvider>
    </QueryClientProvider>,
  );
  return qc;
}

afterEach(() => vi.clearAllMocks());

describe("the profiles inherited from the space (SPECS §10.6)", () => {
  const profile = (name: string): CloudProfile => ({
    plan_role_arn: `arn:aws:iam::333333333333:role/${name}-plan`,
    apply_role_arn: `arn:aws:iam::333333333333:role/${name}-apply`,
    region: null,
  });
  const ofSpace = { "prod-admin": profile("space-prod"), shared: profile("shared") };

  it("replace the empty state: nothing to configure per environment", () => {
    renderAs("writer", null, { ofSpace });
    expect(screen.queryByText("No cloud integration")).toBeNull();
    expect(screen.getByText("shared")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "AWS profiles of demo" })).toHaveAttribute(
      "href",
      "/settings?section=aws-profiles&space=demo",
    );
    expect(screen.queryByRole("button", { name: "Test plan roles" })).toBeNull();
  });

  const result = (target: string, inherited: boolean, ok: boolean) => ({
    target,
    state_backend: false,
    inherited,
    role_arn: ofSpace.shared.plan_role_arn,
    region: "us-east-1",
    ok,
    ...(ok ? { assumed_role: "arn:aws:sts::1:assumed-role/x/s" } : { error: "AccessDenied" }),
  });

  it("are tested from the environment, a refusal for another tier not being an error", async () => {
    mocks.test.mockResolvedValueOnce({ ok: true, results: [result("shared", true, false)] });
    renderAs("admin", null, { ofSpace: { shared: ofSpace.shared } });
    fireEvent.click(screen.getByRole("button", { name: "Test plan roles" }));
    expect(await screen.findByText("AccessDenied")).toBeInTheDocument();
    expect(screen.queryByText("AssumeRole refused")).toBeNull();
    expect(screen.queryByText("Every plan role was assumed")).toBeNull();
    expect(screen.getByText("AWS refused roles of the space's profiles")).toBeInTheDocument();
    // The policy to fix is with the space's profiles, not in an environment's AWS setup.
    expect(screen.getByRole("link", { name: "the profiles of demo" })).toHaveAttribute(
      "href",
      "/settings?section=aws-profiles&space=demo",
    );
  });

  it("do not make a well configured environment fail its test", async () => {
    mocks.test.mockResolvedValueOnce({
      ok: true,
      results: [result("default", false, true), result("shared", true, false)],
    });
    renderAs("admin", INTEGRATION, { ofSpace });
    fireEvent.click(screen.getByRole("button", { name: "Test plan roles" }));
    expect(await screen.findByText("This environment's plan roles were assumed")).toBeInTheDocument();
    expect(screen.queryByText("AssumeRole refused")).toBeNull();
    expect(screen.getByText("AWS setup").closest("details")!.open).toBe(false);
  });

  it("leave out the ones the environment replaces", () => {
    renderAs("admin", INTEGRATION, { ofSpace });
    expect(screen.getByText("Replaces the space's")).toBeInTheDocument();
    expect(screen.getByText(ofSpace.shared.plan_role_arn)).toBeInTheDocument();
    expect(screen.queryByText(ofSpace["prod-admin"].plan_role_arn)).toBeNull();
  });

  it("let an environment replace one profile without default roles", async () => {
    mocks.put.mockResolvedValueOnce({ ...INTEGRATION, plan_role_arn: null, apply_role_arn: null });
    renderAs("admin", null, { ofSpace });
    fireEvent.click(screen.getByRole("button", { name: "Set roles for this environment" }));
    fireEvent.click(screen.getByRole("button", { name: "Add profile" }));
    fireEvent.change(screen.getByLabelText("Profile 1 name"), { target: { value: "prod-admin" } });
    for (const phase of ["plan", "apply"])
      fireEvent.change(screen.getByLabelText(`Profile prod-admin ${phase} role ARN`), {
        target: { value: STATE },
      });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(mocks.put).toHaveBeenCalled());
    expect(mocks.put.mock.calls[0][1]).toMatchObject({
      plan_role_arn: null,
      apply_role_arn: null,
      profiles: { "prod-admin": { plan_role_arn: STATE } },
    });
  });
});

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

  it("tests every plan role and lists the apply roles as untestable", async () => {
    mocks.awsSetup.mockReturnValueOnce(new Promise(() => {})); // a refusal opens the AWS setup
    mocks.test.mockResolvedValueOnce({
      ok: false,
      results: [
        {
          target: "default",
          state_backend: false,
          role_arn: INTEGRATION.plan_role_arn,
          region: "eu-west-1",
          ok: true,
          assumed_role: "arn:aws:sts::123456789012:assumed-role/plan/s",
        },
        {
          target: "tfstates",
          state_backend: true,
          role_arn: STATE,
          region: "eu-west-1",
          ok: false,
          error: "An error occurred (AccessDenied): Not authorized to perform sts:AssumeRoleWithWebIdentity",
        },
      ],
    });
    renderAs("admin", INTEGRATION);
    fireEvent.click(screen.getByRole("button", { name: "Test plan roles" }));
    expect(await screen.findByText("arn:aws:sts::123456789012:assumed-role/plan/s")).toBeInTheDocument();
    expect(screen.getByText(/Not authorized to perform sts:AssumeRoleWithWebIdentity/)).toBeInTheDocument();
    expect(screen.getByText("AssumeRole refused")).toBeInTheDocument();
    const results = screen.getByRole("table", { name: "Plan role test results" });
    const stateRow = within(results)
      .getAllByRole("row")
      .find((r) => r.textContent?.includes("Refused"))!;
    expect(stateRow).toHaveTextContent("tfstates");
    expect(stateRow).toHaveTextContent("State backend");
    // Default + two profiles: three apply roles, never assumed.
    expect(
      within(results).getAllByText(/Not testable from the UI \(requires an apply-phase token\)/),
    ).toHaveLength(3);
  });

  it("shows why the test could not run", async () => {
    mocks.test.mockRejectedValueOnce(new ApiError(404, "No cloud integration", "gone"));
    renderAs("admin", INTEGRATION);
    fireEvent.click(screen.getByRole("button", { name: "Test plan roles" }));
    expect(await screen.findByText("The test could not run")).toBeInTheDocument();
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

  describe("AWS setup", () => {
    const SETUP: AwsSetup = {
      issuer: "https://stackd.example.com",
      audience: "sts.amazonaws.com",
      tier: "prod",
      subjects: { plan: "run:prod:*:plan", apply: "run:prod:*:apply" },
      providers: [
        {
          partition: "aws",
          account_id: "123456789012",
          arn: "arn:aws:iam::123456789012:oidc-provider/stackd.example.com",
        },
      ],
      roles: [
        {
          role_arn: STATE,
          partition: "aws",
          account_id: "210987654321",
          phases: ["plan"],
          state_backend: true,
          used_by: [{ target: "tfstates", phase: "plan", state_backend: true }],
          trust_policy: {
            Statement: [{ Condition: { StringLike: { "stackd.example.com:sub": "run:prod:*:plan" } } }],
          },
        },
      ],
      state_backend: {
        profile: "tfstates",
        placeholders: ["<STATE_BUCKET>", "<KEY_PREFIX>", "<KMS_KEY_ARN>", "<LOCK_TABLE_ARN>"],
        roles: [
          {
            phase: "plan",
            role_arn: STATE,
            policy: { Statement: [{ Resource: "arn:aws:s3:::<STATE_BUCKET>/<KEY_PREFIX>*" }] },
            optional: [
              {
                id: "sse_kms",
                title: "SSE-KMS on the state bucket",
                statement: { Resource: "<KMS_KEY_ARN>" },
              },
            ],
          },
        ],
      },
      warnings: [
        { code: "role_shared_by_plan_and_apply", role_arn: STATE, detail: "Plan tokens can assume it." },
      ],
      notes: ["Never share an apply role across tiers."],
    };

    it("is fetched on open and shows providers, trust policies and warnings, for any reader", async () => {
      mocks.awsSetup.mockResolvedValueOnce(SETUP);
      renderAs("writer", INTEGRATION);
      expect(mocks.awsSetup).not.toHaveBeenCalled();
      const details = screen.getByText("AWS setup").closest("details")!;
      details.open = true;
      fireEvent(details, new Event("toggle"));
      expect(
        await screen.findByText("arn:aws:iam::123456789012:oidc-provider/stackd.example.com"),
      ).toBeInTheDocument();
      expect(mocks.awsSetup).toHaveBeenCalledWith("e1");
      expect(screen.getByText(/"run:prod:\*:plan"/)).toBeInTheDocument();
      expect(screen.getByText("A role is both a plan and an apply role")).toBeInTheDocument();
      expect(screen.getByText("Never share an apply role across tiers.")).toBeInTheDocument();
      expect(screen.getByRole("button", { name: `Copy trust policy of ${STATE}` })).toBeInTheDocument();
    });

    it("fills the state templates from inputs it never sends", async () => {
      mocks.awsSetup.mockResolvedValueOnce(SETUP);
      renderAs("admin", INTEGRATION);
      const details = screen.getByText("AWS setup").closest("details")!;
      details.open = true;
      fireEvent(details, new Event("toggle"));
      expect(await screen.findByText(/arn:aws:s3:::<STATE_BUCKET>\/<KEY_PREFIX>\*/)).toBeInTheDocument();
      fireEvent.change(screen.getByLabelText("State bucket"), { target: { value: "my-states" } });
      fireEvent.change(screen.getByLabelText("Key prefix"), { target: { value: "net/" } });
      expect(screen.getByText(/arn:aws:s3:::my-states\/net\/\*/)).toBeInTheDocument();
      expect(screen.getByText(/<KMS_KEY_ARN>/)).toBeInTheDocument(); // left as is until filled
      expect(mocks.put).not.toHaveBeenCalled();
    });
  });
});

describe("cloud integration panel — after a save or a test", () => {
  it("confirms a save, until the form changes again", async () => {
    mocks.put.mockImplementationOnce((_env: string, body: object) =>
      Promise.resolve({ ...INTEGRATION, ...body, warnings: [] }),
    );
    renderAs("admin", INTEGRATION);
    const region = screen.getByLabelText(/^Region \(optional\)/);
    fireEvent.change(region, { target: { value: "eu-west-3" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByText("Saved")).toBeInTheDocument();
    expect(screen.getByText(/Test the plan roles to check that AWS accepts them/)).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText(/^Region \(optional\)/), { target: { value: "eu-west-1" } });
    expect(screen.queryByText("Saved")).not.toBeInTheDocument();
  });

  it("opens the AWS setup once an integration is created: AWS must trust Stackd first", async () => {
    mocks.put.mockImplementationOnce((_env: string, body: object) =>
      Promise.resolve({ ...INTEGRATION, ...body, id: "ci-new", warnings: [] }),
    );
    mocks.awsSetup.mockReturnValueOnce(new Promise(() => {}));
    const qc = renderAs("admin", null);
    fireEvent.click(screen.getByRole("button", { name: "Configure OIDC" }));
    fireEvent.change(screen.getByLabelText(/^Plan role ARN/), {
      target: { value: INTEGRATION.plan_role_arn },
    });
    fireEvent.change(screen.getByLabelText(/^Apply role ARN/), {
      target: { value: INTEGRATION.apply_role_arn },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByText("Cloud integration saved")).toBeInTheDocument();
    expect(qc.getQueryData(["cloud-integration", "e1"])).toMatchObject({ id: "ci-new" });
    const details = screen.getByText("AWS setup").closest("details")!;
    expect(details.open).toBe(true);
    await waitFor(() => expect(mocks.awsSetup).toHaveBeenCalledWith("e1"));
  });

  it("opens the AWS setup when AWS refuses a plan role", async () => {
    mocks.test.mockResolvedValueOnce({
      ok: false,
      results: [
        {
          target: "default",
          state_backend: false,
          role_arn: INTEGRATION.plan_role_arn,
          region: "eu-west-1",
          ok: false,
          error: "AccessDenied",
        },
      ],
    });
    mocks.awsSetup.mockReturnValueOnce(new Promise(() => {}));
    renderAs("admin", INTEGRATION);
    const details = screen.getByText("AWS setup").closest("details")!;
    expect(details.open).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "Test plan roles" }));
    expect(await screen.findByText("AssumeRole refused")).toBeInTheDocument();
    expect(details.open).toBe(true);
  });
});
