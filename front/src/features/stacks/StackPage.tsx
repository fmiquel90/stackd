import { useState } from "react";
import { useMutation, useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate, useParams, useSearchParams } from "react-router-dom";
import { Plus } from "lucide-react";
import { ApiError } from "@/api/client";
import { fieldError, ProblemBanner, QueryError } from "@/ui/ProblemBanner";
import { FieldHelp } from "./FieldHelp";
import { PageLoading } from "./PageLoading";
import { slugError, tierFromName } from "./validation";
import { runs, stacks, tiers, type NewEnvironment } from "@/api/resources";
import { useLiveSignals } from "@/api/stream";
import { useSpaces } from "@/app/SpaceContext";
import { useSession } from "@/auth/session";
import { Checkbox } from "@/components/ui";
import { HooksPanel } from "@/components/HooksPanel";
import { NotificationsPanel } from "@/components/NotificationsPanel";
import { SecretSourcesPanel } from "@/components/SecretSourcesPanel";
import { StackGeneralPanel } from "@/components/StackGeneralPanel";
import { VariablesEditor } from "@/components/VariablesEditor";
import { EnvCell } from "@/identity/EnvCell";
import { summarizeEnv } from "@/lib/envSummary";
import { needsYouOn } from "@/lib/permissions";
import { Button } from "@/ui/Button";
import { Dialog, DialogContent, DialogTrigger } from "@/ui/overlays";
import { cn } from "@/ui/cn";
import {
  EmptyState,
  Field,
  Input,
  NativeSelect,
  PageHeader,
  Pill,
  Section,
  Sha,
  ScrollX,
  Table,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
  Td,
  Th,
} from "@/ui/primitives";

// The stack page (DESIGN §5.8): its environments (each summarised by the §2.3 rule) and its settings.

type Tab = "environments" | "settings";
type Sub = "general" | "variables" | "hooks" | "notifications" | "secrets";
const SUBS: { key: Sub; label: string }[] = [
  { key: "general", label: "General" },
  { key: "variables", label: "Variables" },
  { key: "hooks", label: "Hooks" },
  { key: "notifications", label: "Notifications" },
  { key: "secrets", label: "Secret sources" },
];

export function StackPage({ stackId }: { stackId: string }) {
  const { current: space } = useSpaces();
  const me = useSession().data;
  const qc = useQueryClient();
  const [params, setParams] = useSearchParams();
  const stack = useQuery({ queryKey: ["stack", stackId], queryFn: () => stacks.get(stackId) });
  const envs = useQuery({ queryKey: ["environments", stackId], queryFn: () => stacks.environments(stackId) });
  const catalog = useQuery({ queryKey: ["tiers"], queryFn: tiers.list });
  const envList = [...(envs.data ?? [])].sort(
    (a, b) => a.position - b.position || a.name.localeCompare(b.name),
  );
  const runQueries = useQueries({
    queries: envList.map((e) => ({
      queryKey: ["env-runs", e.id],
      queryFn: () => runs.list(e.id),
      refetchInterval: 60_000,
    })),
  });
  useLiveSignals(
    envList.map((e) => `environment:${e.id}`),
    (s) => {
      if (s.kind === "run_event") qc.invalidateQueries({ queryKey: ["env-runs"] });
    },
  );

  const tab: Tab = params.get("tab") === "settings" ? "settings" : "environments";
  const sub = (SUBS.find((s) => s.key === params.get("sub"))?.key ?? "general") as Sub;
  const setParam = (patch: Record<string, string | null>) => {
    const next = new URLSearchParams(params);
    for (const [k, v] of Object.entries(patch)) {
      if (!v) next.delete(k);
      else next.set(k, v);
    }
    setParams(next, { replace: true });
  };

  if (stack.error && !stack.data) {
    if (stack.error instanceof ApiError && stack.error.status === 404)
      return <StackNotFound spaceName={space?.name} />;
    return (
      <QueryError
        error={stack.error}
        title="This stack could not be loaded"
        onRetry={() => void stack.refetch()}
      />
    );
  }
  if (!stack.data || !space) return <PageLoading label="Loading the stack…" />;
  const s = stack.data;
  const canWrite = !!me && !me.disabled && me.role !== "reader";
  const base = `/s/${encodeURIComponent(space.name)}/stacks/${encodeURIComponent(s.name)}`;

  return (
    <div className="flex flex-col gap-6">
      <PageHeader
        title={s.name}
        meta={
          <>
            <span className="font-data text-[13px] break-all">
              {s.repo_url}
              {s.project_root && s.project_root !== "." ? ` · ${s.project_root}` : ""}
            </span>
            <Pill>
              {s.tool === "opentofu" ? "OpenTofu" : "Terraform"} {s.tool_version}
            </Pill>
          </>
        }
        actions={canWrite && tab === "environments" && <NewEnvironmentDialog stackId={stackId} base={base} />}
      />

      <Tabs value={tab} onValueChange={(v) => setParam({ tab: v === "environments" ? null : v, sub: null })}>
        <TabsList>
          <TabsTrigger value="environments">
            Environments <span className="text-[13px] text-muted tabular-nums">{envList.length}</span>
          </TabsTrigger>
          <TabsTrigger value="settings">Settings</TabsTrigger>
        </TabsList>

        <TabsContent value="environments" className="flex flex-col gap-3 pt-5">
          {envs.error && !envs.data ? (
            <QueryError
              error={envs.error}
              title="The environments of this stack could not be loaded"
              onRetry={() => void envs.refetch()}
            />
          ) : envs.isLoading ? (
            <PageLoading label="Loading the environments…" className="h-40" />
          ) : envList.length === 0 ? (
            <EmptyState title="No environment yet.">
              Add one to plan this stack (dev, staging, prod…).
            </EmptyState>
          ) : (
            <div className="flex flex-col gap-3">
              {runQueries.some((q) => q.error && !q.data) && (
                <QueryError
                  error={runQueries.find((q) => q.error)?.error}
                  title="The runs of some environments could not be loaded"
                  onRetry={() => runQueries.forEach((q) => q.error && void q.refetch())}
                />
              )}
              <ScrollX label="Environments">
                <Table>
                  <thead>
                    <tr>
                      <Th>Environment</Th>
                      <Th>State</Th>
                      <Th>Tier</Th>
                      <Th className="max-md:hidden">Branch</Th>
                      <Th className="max-md:hidden">Deployed</Th>
                      <Th className="max-md:hidden">Protections</Th>
                    </tr>
                  </thead>
                  <tbody>
                    {envList.map((e, i) => {
                      const summary = summarizeEnv(e, runQueries[i]?.data ?? []);
                      const unknown = !!runQueries[i]?.error && !runQueries[i]?.data;
                      const tierDef = catalog.data?.find((t) => t.name === e.tier);
                      const four = tierDef?.requires_four_eyes;
                      return (
                        <tr key={e.id} className="hover:bg-raised/50">
                          <Td>
                            <Link
                              to={`${base}/envs/${encodeURIComponent(e.name)}`}
                              className="cell-link text-[14px]"
                            >
                              {e.name}
                            </Link>
                          </Td>
                          <Td className="min-w-[220px]">
                            <EnvCell
                              summary={summary}
                              needsYou={needsYouOn(summary.primary, e, tierDef, me)}
                              unknown={unknown}
                            />
                          </Td>
                          <Td>{e.tier}</Td>
                          <Td className="text-muted max-md:hidden">{e.branch}</Td>
                          <Td className="max-md:hidden">
                            <Sha value={summary.deployedSha} />
                          </Td>
                          <Td className="max-md:hidden">
                            <span className="flex flex-wrap gap-1">
                              {four && <Pill>Four-eyes</Pill>}
                              {e.protected && <Pill>Protected</Pill>}
                              {e.require_second_pair_of_eyes && <Pill>Second pair of eyes</Pill>}
                              {e.autodeploy && <Pill>Autodeploy</Pill>}
                            </span>
                          </Td>
                        </tr>
                      );
                    })}
                  </tbody>
                </Table>
              </ScrollX>
            </div>
          )}
        </TabsContent>

        <TabsContent
          value="settings"
          className="flex flex-col gap-5 pt-5 lg:grid lg:grid-cols-[176px_minmax(0,1fr)] lg:gap-10"
        >
          {/* Sub-sections: a vertical nav on wide screens, a wrapping row on narrow ones. */}
          <nav aria-label="Stack settings" className="flex flex-wrap gap-1 lg:flex-col lg:self-start">
            {SUBS.map((x) => (
              <button
                key={x.key}
                type="button"
                aria-current={x.key === sub ? "page" : undefined}
                onClick={() => setParam({ sub: x.key })}
                className={cn(
                  "rounded-base px-3 py-1.5 text-left text-ui",
                  x.key === sub
                    ? "bg-raised font-medium text-primary"
                    : "text-muted hover:bg-raised/60 hover:text-primary",
                )}
              >
                {x.label}
              </button>
            ))}
          </nav>
          <Section
            title={SUBS.find((x) => x.key === sub)?.label}
            description={
              sub === "variables"
                ? "Common to every environment of this stack; an environment variable of the same name overrides it, and so does a dependency input. Each environment's Inputs tab shows what its next run gets."
                : undefined
            }
            className="max-w-[960px] min-w-0"
          >
            {sub === "general" && <StackGeneralPanel stackId={stackId} />}
            {sub === "variables" && (
              <VariablesEditor
                queryKey={["stack-vars", stackId]}
                list={() => stacks.variables(stackId)}
                add={(body) => stacks.addVariable(stackId, body)}
                update={(varId, body) => stacks.updateVariable(stackId, varId, body)}
                remove={(varId) => stacks.removeVariable(stackId, varId)}
                // Every env of the stack resolves these: their Inputs tabs must not show stale values.
                onChanged={() => qc.invalidateQueries({ queryKey: ["resolved-variables"] })}
              />
            )}
            {sub === "hooks" && <HooksPanel scope="stacks" id={stackId} />}
            {sub === "notifications" && <NotificationsPanel scope="stacks" id={stackId} />}
            {sub === "secrets" && <SecretSourcesPanel spaceId={s.space_id} />}
          </Section>
        </TabsContent>
      </Tabs>
    </div>
  );
}

function NewEnvironmentDialog({ stackId, base }: { stackId: string; base: string }) {
  const qc = useQueryClient();
  const navigate = useNavigate();
  const [open, setOpen] = useState(false);
  const catalog = useQuery({ queryKey: ["tiers"], queryFn: tiers.list });
  const repo = useQuery({
    queryKey: ["repo-branches", stackId],
    queryFn: () => stacks.checkRepo(stackId),
    enabled: open,
    staleTime: 60_000,
    retry: false,
  });
  const [form, setForm] = useState<NewEnvironment>({ name: "", tier: "", branch: "", managed_state: true });
  const [touched, setTouched] = useState(false);
  const branches = repo.data?.ok ? repo.data.branches : [];
  // A tier picked by hand wins; otherwise the name suggests one ("prod" → tier prod), visibly.
  const suggested = tierFromName(form.name, catalog.data ?? []);
  const tier = form.tier || suggested || catalog.data?.[0]?.name || "";
  const tierDef = catalog.data?.find((t) => t.name === tier);
  const branch = form.branch || (branches.includes("main") ? "main" : branches[0]) || "main";
  const create = useMutation({
    mutationFn: () => stacks.createEnvironment(stackId, { ...form, tier, branch }),
    onSuccess: (e) => {
      qc.invalidateQueries({ queryKey: ["environments", stackId] });
      close();
      navigate(`${base}/envs/${encodeURIComponent(e.name)}`);
    },
  });
  const close = () => {
    setOpen(false);
    setTouched(false);
    create.reset();
    setForm({ name: "", tier: "", branch: "", managed_state: true });
  };
  const nameError = slugError(form.name) ?? fieldError(create.error, "name");
  return (
    <Dialog open={open} onOpenChange={(v) => (v ? setOpen(true) : close())}>
      <DialogTrigger asChild>
        <Button variant="primary" icon={<Plus size={14} aria-hidden />}>
          Add environment
        </Button>
      </DialogTrigger>
      <DialogContent title="Add an environment">
        <form
          className="flex flex-col gap-3"
          onSubmit={(e) => {
            e.preventDefault();
            setTouched(true);
            if (slugError(form.name)) return;
            create.mutate();
          }}
        >
          <Field
            label="Name"
            help={
              <FieldHelp
                error={touched || form.name ? nameError : null}
                help="Unique in the stack: lowercase letters, digits and dashes (dev, staging, prod…)."
              />
            }
          >
            <Input
              value={form.name}
              onChange={(e) => setForm({ ...form, name: e.target.value })}
              aria-invalid={!!nameError || undefined}
              required
              autoFocus
            />
          </Field>
          <Field
            label="Tier"
            help={
              <FieldHelp
                error={fieldError(create.error, "tier")}
                help={
                  <>
                    {!form.tier && suggested && (
                      <span className="font-medium text-primary">Suggested from the name. </span>
                    )}
                    Decides who may confirm applies
                    {tierDef
                      ? tierDef.requires_four_eyes
                        ? ` — ${tierDef.name} requires four-eyes.`
                        : ` — ${tierDef.name} does not require four-eyes.`
                      : " and whether four-eyes applies."}
                  </>
                }
              />
            }
          >
            <NativeSelect value={tier} onChange={(e) => setForm({ ...form, tier: e.target.value })}>
              {(catalog.data ?? []).map((t) => (
                <option key={t.name} value={t.name}>
                  {t.name}
                  {t.requires_four_eyes ? " (four-eyes)" : ""}
                </option>
              ))}
            </NativeSelect>
          </Field>
          <Field
            label="Branch"
            help={
              <FieldHelp
                error={fieldError(create.error, "branch")}
                help={
                  repo.isLoading
                    ? "Reading the repository's branches…"
                    : branches.length
                      ? undefined
                      : "The repository could not be listed; type the branch."
                }
              />
            }
          >
            {branches.length ? (
              <NativeSelect value={branch} onChange={(e) => setForm({ ...form, branch: e.target.value })}>
                {branches.map((b) => (
                  <option key={b} value={b}>
                    {b}
                  </option>
                ))}
              </NativeSelect>
            ) : (
              <Input
                value={form.branch}
                placeholder="main"
                onChange={(e) => setForm({ ...form, branch: e.target.value })}
              />
            )}
          </Field>
          <Checkbox
            checked={form.managed_state ?? true}
            onChange={(v) => setForm({ ...form, managed_state: v })}
            label={
              <span>
                <span className="font-medium">Managed state</span>
                <span className="text-muted"> — Stackd stores and locks the state</span>
              </span>
            }
          />
          {create.error && <ProblemBanner error={create.error} title="The environment was not created" />}
          <div className="flex justify-end gap-2">
            <Button variant="ghost" onClick={close}>
              Cancel
            </Button>
            <Button type="submit" variant="primary" loading={create.isPending} disabled={!tier}>
              Add environment
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}

/** `/s/:space/stacks/:stack` — resolve the name to the stack. */
export function StackRoute() {
  const { stack: name = "" } = useParams();
  const { current } = useSpaces();
  const list = useQuery({ queryKey: ["stacks"], queryFn: stacks.list });
  // An error is not an absence: a failed list must not read "Stack not found".
  if (list.error && !list.data)
    return (
      <QueryError
        error={list.error}
        title="The stacks could not be loaded"
        onRetry={() => void list.refetch()}
      />
    );
  if (!list.data || !current) return <PageLoading label="Loading the stack…" />;
  const stack = list.data.find((s) => s.space_id === current.id && s.name === name);
  if (!stack) return <StackNotFound name={name} spaceName={current.name} />;
  return <StackPage stackId={stack.id} />;
}

function StackNotFound({ name, spaceName }: { name?: string; spaceName: string | undefined }) {
  return (
    <EmptyState title="Stack not found">
      {name ? (
        <>
          No stack <span className="font-medium">{name}</span>
        </>
      ) : (
        "This stack no longer exists, or you cannot see it"
      )}
      {spaceName ? ` in ${spaceName}` : ""}.{" "}
      <Link to={spaceName ? `/s/${encodeURIComponent(spaceName)}` : "/"} className="link">
        Go to the overview
      </Link>
    </EmptyState>
  );
}
