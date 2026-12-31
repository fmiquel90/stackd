import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "react-router-dom";
import {
  cloudApi,
  type AwsSetup,
  type CloudIntegration,
  type CloudProfile,
  type CloudTestReport,
  type SpaceAwsSetup,
} from "@/api/resources";
import { Badge, Banner, CopyButton, Field, Input, Pill, Skeleton, Table, Td, Th } from "@/ui/primitives";
import { ProblemBanner } from "@/ui/ProblemBanner";
import { STATE_PLACEHOLDERS, policyText, untestedApplyRoles } from "./cloudIntegrationModel";

// The AWS side of a cloud integration (DESIGN §5.8, SPECS §10.3): the plan role test results, and
// the IAM documents the API generates — OIDC providers, trust policies, state role templates.

export const awsSetupKey = (envId: string) => ["cloud-integration", envId, "aws-setup"];

const WARNING_TITLES: Record<string, string> = {
  role_shared_by_plan_and_apply: "A role is both a plan and an apply role",
  issuer_not_https: "The issuer is not served over HTTPS",
  state_profile_unused: "The state backend identity is unused",
  invalid_role_arn: "Not an IAM role ARN",
  apply_role_shared_across_tiers: "Several tiers can assume the same apply roles",
};

const UNTESTABLE = "Not testable from the UI (requires an apply-phase token)";

/** Every plan role's outcome, then the apply roles, which a test never assumes. */
export function PlanRoleTestResults({
  ci,
  inherited = {},
  space,
  report,
}: {
  ci: CloudIntegration | null;
  /** The space's profiles the environment uses as they are. */
  inherited?: Record<string, CloudProfile>;
  /** The space they come from. */
  space?: { name: string };
  report: CloudTestReport;
}) {
  const own = report.results.filter((r) => !r.inherited);
  const refused = own.filter((r) => !r.ok).length;
  const refusedInherited = report.results.filter((r) => !r.ok && r.inherited).map((r) => r.target);
  return (
    <div className="flex flex-col gap-2">
      {refused > 0 && (
        <Banner tone="failed" role="status" title="AssumeRole refused" inline>
          {refused} of this environment&apos;s {own.length} plan roles: the STS error is in its row. AWS setup
          lists the identity provider and the trust policy each role needs.
        </Banner>
      )}
      {refused === 0 && refusedInherited.length === 0 && (
        <Banner tone="info" role="status" title="Every plan role was assumed" inline>
          {report.results.length} of {report.results.length}.
        </Banner>
      )}
      {refused === 0 && refusedInherited.length > 0 && own.length > 0 && (
        <Banner tone="info" role="status" title="This environment's plan roles were assumed" inline>
          {own.length} of {own.length}.
        </Banner>
      )}
      {refusedInherited.length > 0 && (
        <Banner tone="decision" role="status" title="AWS refused roles of the space's profiles" inline>
          <span className="font-data">{refusedInherited.join(", ")}</span> — expected when a role does not
          trust this tier, as long as this environment&apos;s code does not name the profile. If it does, the
          trust policy to fix is in the AWS setup of{" "}
          {space ? (
            <Link
              className="link"
              to={`/settings?section=aws-profiles&space=${encodeURIComponent(space.name)}`}
            >
              the profiles of {space.name}
            </Link>
          ) : (
            "the space's profiles"
          )}
          .
        </Banner>
      )}
      <div className="overflow-x-auto">
        <Table className="text-[13px]">
          <caption className="sr-only">Plan role test results</caption>
          <thead>
            <tr>
              <Th>Profile</Th>
              <Th>Phase</Th>
              <Th>Role</Th>
              <Th>Result</Th>
            </tr>
          </thead>
          <tbody>
            {report.results.map((r) => (
              <tr key={`plan:${r.target}`} className="align-top">
                <Td className="font-data">
                  {r.target}
                  {r.state_backend && <Pill className="ml-2">State backend</Pill>}
                  {r.inherited && <Pill className="ml-2">Space</Pill>}
                </Td>
                <Td>Plan</Td>
                <Td className="font-data break-all">
                  {r.role_arn}
                  <span className="block text-muted">{r.region}</span>
                </Td>
                <Td>
                  {r.ok ? (
                    <div className="flex flex-col gap-1">
                      <Badge tone="finished" glyph="✓" className="self-start">
                        Assumed
                      </Badge>
                      <span className="font-data break-all">{r.assumed_role}</span>
                    </div>
                  ) : (
                    <div className="flex flex-col gap-1">
                      <Badge tone="failed" glyph="✗" className="self-start">
                        Refused
                      </Badge>
                      <span className="font-data break-all">{r.error}</span>
                    </div>
                  )}
                </Td>
              </tr>
            ))}
            {untestedApplyRoles(ci, inherited).map((r) => (
              <tr key={`apply:${r.target}`} className="align-top text-muted">
                <Td className="font-data">
                  {r.target}
                  {r.state_backend && <Pill className="ml-2">State backend</Pill>}
                  {r.inherited && <Pill className="ml-2">Space</Pill>}
                </Td>
                <Td>Apply</Td>
                <Td className="font-data break-all">{r.role_arn}</Td>
                <Td>{UNTESTABLE}</Td>
              </tr>
            ))}
          </tbody>
        </Table>
      </div>
    </div>
  );
}

function PolicyBlock({ title, text }: { title: string; text: string }) {
  return (
    <div className="flex flex-col gap-1">
      <div className="flex items-center gap-1">
        <span className="text-[13px] font-semibold">{title}</span>
        <CopyButton value={text} label={`Copy ${title}`} />
      </div>
      <pre className="overflow-x-auto rounded-base bg-sunken px-3 py-2 font-data text-[13px] leading-[18px]">
        {text}
      </pre>
    </div>
  );
}

function Copyable({ value, label }: { value: string; label: string }) {
  return (
    <span className="inline-flex items-center gap-0.5">
      <span className="font-data break-all">{value}</span>
      <CopyButton value={value} label={`Copy ${label}`} />
    </span>
  );
}

const usedBy = (role: AwsSetup["roles"][number]) =>
  role.used_by
    .map((u) => `${u.target === "default" ? "default" : `profile ${u.target}`} ${u.phase}`)
    .join(", ");

function StateTemplates({ state }: { state: NonNullable<AwsSetup["state_backend"]> }) {
  // Only ever substituted into the displayed text: never sent, never stored.
  const [values, setValues] = useState<Record<string, string>>({});
  return (
    <section className="flex flex-col gap-3">
      <h4 className="text-[14px] font-semibold">State backend permissions — profile {state.profile}</h4>
      <p className="text-[13px] text-muted">
        Templates: Stackd does not know the bucket nor the key, they are in the repo&apos;s backend
        configuration. Fill them here to substitute the placeholders below — nothing you type is saved.
      </p>
      <div className="grid gap-3 md:grid-cols-2">
        {STATE_PLACEHOLDERS.map((p) => (
          <Field key={p.placeholder} label={p.label}>
            <Input
              value={values[p.placeholder] ?? ""}
              placeholder={p.example}
              spellCheck={false}
              autoComplete="off"
              onChange={(e) => setValues((v) => ({ ...v, [p.placeholder]: e.target.value }))}
              className="w-full"
            />
          </Field>
        ))}
      </div>
      {state.roles.map((r) => (
        <div key={r.phase} className="flex flex-col gap-2 rounded-base border border-line p-3">
          <div className="text-[13px]">
            <span className="font-semibold">State {r.phase} role</span>{" "}
            <span className="font-data break-all text-muted">{r.role_arn}</span>
          </div>
          <PolicyBlock
            title={`state ${r.phase} role permission policy`}
            text={policyText(r.policy, values)}
          />
          {r.optional.map((o) => (
            <PolicyBlock key={o.id} title={`Optional — ${o.title}`} text={policyText(o.statement, values)} />
          ))}
        </div>
      ))}
    </section>
  );
}

/** The generated documents: an environment's (its tier) or a space's (the tiers asked for). */
export function AwsSetupBody({ setup }: { setup: AwsSetup | SpaceAwsSetup }) {
  const tiers = "tiers" in setup ? setup.tiers : [setup.tier];
  const state = "state_backend" in setup ? setup.state_backend : null;
  return (
    <div className="flex flex-col gap-4">
      {setup.warnings.map((w) => (
        <Banner
          key={`${w.code}:${w.role_arn ?? ""}`}
          tone="decision"
          role="status"
          title={WARNING_TITLES[w.code] ?? w.code}
        >
          {w.role_arn && <span className="font-data break-all">{w.role_arn} — </span>}
          {w.detail}
        </Banner>
      ))}
      <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-[13px]">
        <dt className="text-muted">Issuer (provider URL)</dt>
        <dd>
          <Copyable value={setup.issuer} label="issuer" />
        </dd>
        <dt className="text-muted">Audience (client ID)</dt>
        <dd>
          <Copyable value={setup.audience} label="audience" />
        </dd>
        <dt className="text-muted">Plan subject</dt>
        <dd className="font-data">{[setup.subjects.plan].flat().join(", ")}</dd>
        <dt className="text-muted">Apply subject</dt>
        <dd className="font-data">{[setup.subjects.apply].flat().join(", ")}</dd>
      </dl>

      <section className="flex flex-col gap-2">
        <h4 className="text-[14px] font-semibold">OIDC identity providers</h4>
        <p className="text-[13px] text-muted">
          One per AWS account holding a role: an IAM OIDC identity provider with the issuer above as its URL
          and <span className="font-data">{setup.audience}</span> as its audience.
        </p>
        <ul className="flex flex-col gap-1 text-[13px]">
          {setup.providers.map((p) => (
            <li key={p.arn}>
              <Copyable value={p.arn} label={`provider ARN of ${p.account_id}`} />
            </li>
          ))}
        </ul>
      </section>

      <section className="flex flex-col gap-3">
        <h4 className="text-[14px] font-semibold">Trust policies</h4>
        <p className="text-[13px] text-muted">
          The tier (<span className="font-medium">{tiers.join(", ")}</span>) and the phase are pinned in each:
          only the stack segment of the subject is a wildcard.
        </p>
        {setup.roles.map((r) => (
          <div key={r.role_arn} className="flex flex-col gap-2 rounded-base border border-line px-4 py-3">
            <div className="flex flex-wrap items-center gap-2 text-[13px]">
              <span className="font-data break-all">{r.role_arn}</span>
              {r.phases.map((p) => (
                <Pill key={p} className={r.phases.length > 1 ? "text-st-decision" : undefined}>
                  {p}
                </Pill>
              ))}
              {r.state_backend && <Pill>State backend</Pill>}
            </div>
            <span className="text-[13px] text-muted">Used as: {usedBy(r)}</span>
            <PolicyBlock title={`trust policy of ${r.role_arn}`} text={policyText(r.trust_policy)} />
          </div>
        ))}
      </section>

      {state && <StateTemplates state={state} />}

      <ul className="flex list-disc flex-col gap-1 pl-5 text-[13px] text-muted">
        {setup.notes.map((n) => (
          <li key={n}>{n}</li>
        ))}
      </ul>
    </div>
  );
}

/**
 * Collapsed by default; the documents are fetched on first open. The panel opens it by itself
 * (`open`) while the integration is not working yet: just created, or a plan role AWS refused.
 */
export function AwsSetupSection({
  envId,
  open: controlled,
  onOpenChange,
}: {
  envId: string;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
}) {
  const [own, setOwn] = useState(false);
  const open = controlled ?? own;
  const setOpen = (next: boolean) => {
    setOwn(next);
    onOpenChange?.(next);
  };
  const query = useQuery({
    queryKey: awsSetupKey(envId),
    queryFn: () => cloudApi.awsSetup(envId),
    enabled: open,
  });
  return (
    <details
      className="rounded-base border border-line px-3 py-2"
      open={open}
      onToggle={(e) => {
        const next = (e.target as HTMLDetailsElement).open;
        if (next !== open) setOpen(next);
      }}
    >
      <summary className="min-h-6 cursor-pointer py-1 text-[14px] font-semibold">AWS setup</summary>
      <div className="mt-2 flex flex-col gap-3">
        <p className="text-[13px] text-muted">
          What AWS needs for these roles, generated from the saved integration: the OIDC identity provider of
          each account, and a trust policy per role.
        </p>
        {query.isLoading && <Skeleton className="h-24 w-full" />}
        {query.isError && <ProblemBanner error={query.error} title="Could not generate the AWS setup" />}
        {query.data && <AwsSetupBody setup={query.data} />}
      </div>
    </details>
  );
}
