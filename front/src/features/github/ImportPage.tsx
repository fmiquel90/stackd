import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useParams } from "react-router-dom";
import { github, stacks, tiers } from "@/api/resources";
import { refreshEnvironments } from "@/features/data/spaceEnvs";
import type { DetectedStack, GithubConnection, Space, TierDef } from "@/api/types";
import { useSpaces } from "@/app/SpaceContext";
import { useIsAdmin, useSession } from "@/auth/session";
import { Button } from "@/ui/Button";
import {
  Banner,
  Checkbox,
  EmptyState,
  Field,
  HelpLink,
  Input,
  NativeSelect,
  PageHeader,
  Skeleton,
} from "@/ui/primitives";
import { ProblemBanner, QueryError } from "@/ui/ProblemBanner";
import { ConnectGithub } from "./ConnectGithub";
import {
  type Choice,
  type Choices,
  initialChoices,
  matches,
  MAX_STACKS,
  nameProblem,
  planImport,
  plural,
  selectable,
} from "./importModel";

// Import from GitHub (DESIGN §5.12): connect → pick a repository → review what it holds → create.
// Each step appears once the one before it is done; nothing is created before the last button.

export function ImportPage() {
  const { space: name } = useParams();
  const { list } = useSpaces();
  const space = list.find((s) => s.name === name);
  const me = useSession().data;
  const connections = useQuery({ queryKey: ["github"], queryFn: github.list });
  if (!space) return null;
  const usable = (connections.data ?? []).filter((c) => !c.space_id || c.space_id === space.id);
  return (
    <div className="flex flex-col gap-6">
      <PageHeader
        title="Import from GitHub"
        meta={
          <>
            Into space {space.name} · <HelpLink topic="connectGithub">Connecting GitHub</HelpLink>
          </>
        }
      />
      {me?.role === "reader" ? (
        <p className="text-muted">Importing stacks needs the writer role.</p>
      ) : connections.isError ? (
        <QueryError
          error={connections.error}
          title="The GitHub connections could not be loaded"
          onRetry={() => connections.refetch()}
        />
      ) : !connections.data ? (
        <Skeleton className="h-32 w-full max-w-[560px]" />
      ) : usable.length === 0 ? (
        <NotConnected space={space} spaces={list} />
      ) : (
        <PickRepository key={space.id} connections={usable} space={space} />
      )}
    </div>
  );
}

function NotConnected({ space, spaces }: { space: Space; spaces: Space[] }) {
  const isAdmin = useIsAdmin();
  if (!isAdmin)
    return (
      <EmptyState title="GitHub is not connected to this space">
        Ask an instance administrator to connect it. Until then, New stack on the overview takes any
        repository URL.
      </EmptyState>
    );
  return (
    <div className="flex flex-col gap-4">
      <p className="max-w-[72ch] text-muted">
        GitHub will ask you to create an App that belongs to your account, then to choose the repositories it
        may read. Stackd reads code with it, and writes only commit statuses and pull request comments.
      </p>
      <ConnectGithub spaces={spaces} space={space} />
    </div>
  );
}

function PickRepository({ connections, space }: { connections: GithubConnection[]; space: Space }) {
  const qc = useQueryClient();
  const isAdmin = useIsAdmin();
  const [connectionId, setConnectionId] = useState(
    () => (connections.find((c) => c.installed) ?? connections[0]).id,
  );
  const connection = connections.find((c) => c.id === connectionId) ?? connections[0];
  const [repository, setRepository] = useState("");
  const [branch, setBranch] = useState("");
  const repos = useQuery({
    queryKey: ["github", connection.id, "repositories", space.id],
    queryFn: () => github.repositories(connection.id, space.id),
    enabled: connection.installed,
    staleTime: 60_000,
  });
  const sync = useMutation({
    mutationFn: () => github.sync(connection.id),
    onSuccess: () => qc.invalidateQueries({ queryKey: ["github"] }),
  });
  const detect = useMutation({
    mutationFn: (body: { repository: string; branch: string }) =>
      github.detect(connection.id, { space_id: space.id, ...body }),
  });
  const reset = () => detect.reset(); // a review never outlives the repository it is about

  return (
    <div className="flex flex-col gap-8">
      <form
        className="flex flex-wrap items-end gap-3"
        onSubmit={(e) => {
          e.preventDefault();
          detect.mutate({ repository, branch: branch.trim() });
        }}
      >
        {connections.length > 1 && (
          <Field label="GitHub account">
            <NativeSelect
              value={connection.id}
              onChange={(e) => {
                setConnectionId(e.target.value);
                setRepository("");
                setBranch("");
                reset();
              }}
            >
              {connections.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.owner}
                </option>
              ))}
            </NativeSelect>
          </Field>
        )}
        {connection.installed && (
          <>
            <Field label="Repository">
              <NativeSelect
                value={repository}
                required
                disabled={!repos.data}
                className="min-w-72 max-sm:w-full"
                onChange={(e) => {
                  const picked = repos.data?.repositories.find((r) => r.full_name === e.target.value);
                  setRepository(e.target.value);
                  setBranch(picked?.default_branch ?? "");
                  reset();
                }}
              >
                <option value="">{repos.isLoading ? "Loading…" : "Choose a repository"}</option>
                {repos.data?.repositories
                  .filter((r) => !r.archived)
                  .map((r) => (
                    <option key={r.full_name} value={r.full_name}>
                      {r.full_name}
                    </option>
                  ))}
              </NativeSelect>
            </Field>
            <Field label="Branch">
              <Input
                value={branch}
                required
                spellCheck={false}
                className="w-44 font-mono"
                onChange={(e) => {
                  setBranch(e.target.value);
                  reset();
                }}
              />
            </Field>
            <Button type="submit" variant="primary" loading={detect.isPending} disabled={!repository}>
              Find its stacks
            </Button>
          </>
        )}
      </form>

      {connection.installed ? (
        <p className="-mt-5 text-[14px] text-muted">
          {repos.data?.truncated && "Only the first 1,000 repositories are listed. "}
          Repository missing?{" "}
          <a className="link" href={connection.install_url}>
            Change what the App may read on GitHub
          </a>
        </p>
      ) : (
        <Banner
          tone="decision"
          title={`The App is not installed on ${connection.owner} yet`}
          action={
            isAdmin && (
              <Button size="sm" loading={sync.isPending} onClick={() => sync.mutate()}>
                Check again
              </Button>
            )
          }
        >
          <a className="link" href={connection.install_url}>
            Install it on GitHub
          </a>{" "}
          and choose the repositories it may read.
        </Banner>
      )}
      {sync.error && <ProblemBanner error={sync.error} title="The installation could not be checked" />}
      {repos.error && (
        <QueryError
          error={repos.error}
          title="The repositories could not be listed"
          onRetry={() => repos.refetch()}
        />
      )}
      {detect.isPending && (
        <p role="status" className="text-muted">
          Reading {repository}…
        </p>
      )}
      {detect.error && <ProblemBanner error={detect.error} title={`${repository} could not be read`} />}
      {detect.data && detect.variables && (
        <Review
          key={`${detect.variables.repository}@${detect.variables.branch}#${detect.submittedAt}`}
          found={detect.data.stacks}
          truncated={detect.data.truncated}
          connection={connection}
          repository={detect.variables.repository}
          branch={detect.variables.branch}
          space={space}
        />
      )}
    </div>
  );
}

function Review({
  found,
  truncated,
  connection,
  repository,
  branch,
  space,
}: {
  found: DetectedStack[];
  truncated: boolean;
  connection: GithubConnection;
  repository: string;
  branch: string;
  space: Space;
}) {
  const qc = useQueryClient();
  const catalog = useQuery({ queryKey: ["tiers"], queryFn: tiers.list });
  const existing = useQuery({ queryKey: ["stacks"], queryFn: stacks.list });
  const [choices, setChoices] = useState<Choices>(() => initialChoices(found));
  const [filter, setFilter] = useState("");
  const taken = new Set((existing.data ?? []).filter((s) => s.space_id === space.id).map((s) => s.name));
  const plan = planImport(found, choices, branch);
  const create = useMutation({
    mutationFn: () =>
      github.importStacks(connection.id, { space_id: space.id, repository, stacks: plan.stacks }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ["stacks"] });
      refreshEnvironments(qc);
    },
  });

  if (create.data)
    return (
      <Banner
        role="status"
        title={`${plural(create.data.stack_ids.length, "stack")} and ${plural(create.data.environments, "environment")} created`}
        action={
          <Link className="link" to={`/s/${encodeURIComponent(space.name)}`}>
            Open the overview
          </Link>
        }
      >
        No run was started. Give each environment its cloud access, then plan it: a plan with no change proves
        the import.
      </Banner>
    );
  if (!found.length)
    return (
      <EmptyState title="No stack found">
        Stackd looks for folders whose Terraform code declares a backend, and found none on{" "}
        <span className="font-mono">{branch}</span>. Create the stack by hand with New stack on the overview.
      </EmptyState>
    );

  const shown = found.filter((s) => matches(s, filter));
  const free = shown.filter(selectable);
  const allShown = free.length > 0 && free.every((s) => choices[s.project_root].selected);
  const update = (root: string, patch: Partial<Choice>) =>
    setChoices((c) => ({ ...c, [root]: { ...c[root], ...patch } }));
  const badName = found.some(
    (s) =>
      selectable(s) && choices[s.project_root].selected && nameProblem(s.project_root, found, choices, taken),
  );
  const tooMany = plan.stacks.length > MAX_STACKS;
  const envCount = found.reduce((n, s) => n + s.environments.length, 0);

  return (
    <section aria-labelledby="found" className="flex flex-col gap-4">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div className="flex flex-col gap-0.5">
          <h2 id="found" className="text-section font-semibold">
            {plural(found.length, "stack")}, {plural(envCount, "environment")} found
          </h2>
          <p className="max-w-[72ch] text-[14px] text-muted">
            Tick the ones to import and check the tier of each environment: it decides who may apply. The
            state stays where the repository keeps it.
          </p>
        </div>
        <Input
          aria-label="Filter the stacks"
          placeholder="Filter by name or folder"
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
          className="w-64 max-sm:w-full"
        />
      </div>
      {truncated && (
        <Banner title="The repository holds more stacks than Stackd lists at once">
          Import these, then add the others with New stack.
        </Banner>
      )}
      <label className="flex items-center gap-2 text-[14px]">
        <Checkbox
          checked={allShown}
          disabled={!free.length}
          onChange={(e) =>
            setChoices((c) => ({
              ...c,
              ...Object.fromEntries(
                free.map((s) => [s.project_root, { ...c[s.project_root], selected: e.target.checked }]),
              ),
            }))
          }
        />
        Select {filter.trim() ? `the ${plural(free.length, "stack")} shown` : "all"}
      </label>
      {shown.length === 0 && <p className="text-muted">No stack matches this filter.</p>}
      <ul className="flex flex-col divide-y divide-line border-y border-line">
        {shown.map((s) => (
          <StackRow
            key={s.project_root}
            stack={s}
            choice={choices[s.project_root]}
            problem={nameProblem(s.project_root, found, choices, taken)}
            catalog={catalog.data ?? []}
            onChange={(patch) => update(s.project_root, patch)}
          />
        ))}
      </ul>
      {create.error && <ProblemBanner error={create.error} title="Nothing was imported" />}
      <div className="sticky bottom-0 flex flex-wrap items-center gap-x-4 gap-y-2 border-t border-line bg-base py-3">
        <Button
          variant="primary"
          loading={create.isPending}
          disabled={!plan.stacks.length || badName || tooMany}
          onClick={() => create.mutate()}
        >
          {plan.stacks.length
            ? `Create ${plural(plan.stacks.length, "stack")}, ${plural(plan.environments, "environment")}`
            : "Create the stacks"}
        </Button>
        <span role="status" className="text-[14px] text-muted">
          {!plan.stacks.length
            ? "Nothing selected."
            : tooMany
              ? `At most ${MAX_STACKS} stacks at a time.`
              : badName
                ? "Fix the names above first."
                : plan.skipped
                  ? `${plural(plan.skipped, "environment")} without a tier will not be created.`
                  : "No run is started."}
        </span>
      </div>
    </section>
  );
}

function StackRow({
  stack,
  choice,
  problem,
  catalog,
  onChange,
}: {
  stack: DetectedStack;
  choice: Choice;
  problem: string | null;
  catalog: TierDef[];
  onChange: (patch: Partial<Choice>) => void;
}) {
  const free = selectable(stack);
  const open = free && choice.selected;
  return (
    <li className="flex flex-col gap-3 py-3">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
        <label className="flex min-w-0 items-center gap-2.5">
          <Checkbox
            checked={open}
            disabled={!free}
            onChange={(e) => onChange({ selected: e.target.checked })}
          />
          <span className="truncate font-mono text-[14px] font-medium">{stack.name}</span>
        </label>
        <span className="font-mono text-[13px] text-muted">{stack.project_root}</span>
        <span className="ml-auto text-[13px] text-muted">
          {stack.existing_stack
            ? `Already the stack ${stack.existing_stack}`
            : `${stack.tool} ${stack.tool_version} · ${
                stack.environments.map((e) => e.name).join(", ") || "no environment"
              }`}
        </span>
      </div>
      {open && (
        <div className="ml-6.5 flex flex-col gap-3">
          <Field label="Stack name" error={problem ?? undefined}>
            <Input
              value={choice.name}
              onChange={(e) => onChange({ name: e.target.value })}
              spellCheck={false}
              className="w-72 max-w-full font-mono"
            />
          </Field>
          {stack.warnings.length > 0 && (
            <ul className="flex max-w-[72ch] flex-col gap-1 text-[14px]">
              {stack.warnings.map((w) => (
                <li key={w}>
                  <span className="font-medium">Check:</span> {w}
                </li>
              ))}
            </ul>
          )}
          {stack.environments.length > 0 && (
            <ul className="flex flex-col gap-2">
              {stack.environments.map((e) => (
                <li key={e.name} className="flex flex-wrap items-center gap-x-4 gap-y-1">
                  <span className="w-40 truncate font-mono text-[14px]" title={e.name}>
                    {e.name}
                  </span>
                  <NativeSelect
                    aria-label={`Tier of ${stack.name}/${e.name}`}
                    value={choice.tiers[e.name]}
                    onChange={(ev) => onChange({ tiers: { ...choice.tiers, [e.name]: ev.target.value } })}
                  >
                    <option value="">Do not import</option>
                    {catalog.map((t) => (
                      <option key={t.id} value={t.name}>
                        {t.name}
                      </option>
                    ))}
                  </NativeSelect>
                  <span className="font-mono text-[13px] text-muted">
                    {[e.backend_config_file, ...e.var_files].filter(Boolean).join(" · ") ||
                      "the backend in the code"}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </li>
  );
}
