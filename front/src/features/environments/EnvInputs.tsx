import { Fragment } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { environments } from "@/api/resources";
import type { ResolvedVariable } from "@/api/types";
import { VariablesEditor } from "@/components/VariablesEditor";
import { ProvenanceBadge, parseProvenance, provenanceLabel } from "@/identity/ProvenanceBadge";
import { Button } from "@/ui/Button";
import { Badge, EmptyState, Section, Skeleton, Table, Td, Th } from "@/ui/primitives";
import { ProblemBanner, QueryError } from "@/ui/ProblemBanner";

// The env Inputs tab (DESIGN §5.8): what the next run injects — every resolved value with its
// source, the dependency inputs and mocks added at claim time, and the values a stronger source
// overrides (struck through, "overridden by …") — then the env-level overrides (editable) and
// Discover inputs. Sensitive values: •••, never revealable.

/** One injected name and every source that sets it: the value the run uses first. */
export interface InputGroup {
  name: string;
  winner: ResolvedVariable | null;
  overridden: ResolvedVariable[];
  failing: ResolvedVariable[];
}

/** Group the resolved entries by injected name, keeping the API's order of names. A dependency
 * entry with an `error` (missing or sensitive output) injects nothing — the next run fails at its
 * claim — so it is listed as failing, never as the value used nor as overridden. */
export function groupResolved(list: ResolvedVariable[]): InputGroup[] {
  const groups = new Map<string, ResolvedVariable[]>();
  for (const v of list) {
    const k = v.injected_name || v.name;
    groups.set(k, [...(groups.get(k) ?? []), v]);
  }
  return [...groups.entries()].map(([name, vs]) => {
    const failing = vs.filter(isFailing);
    const live = vs.filter((v) => !v.shadowed && !isFailing(v));
    // Without the API's flag, the last entry of a name is the one resolution kept (strongest last).
    const winner = live.length ? live[live.length - 1] : null;
    return {
      name,
      winner,
      failing,
      overridden: vs.filter((v) => v !== winner && !isFailing(v)),
    };
  });
}

function isFailing(v: ResolvedVariable): boolean {
  return v.kind === "dependency" && (!!v.missing || !!v.error);
}

/** A value as shown: strings as they are, other JSON (a dependency output) serialised. */
function show(value: unknown): string {
  if (value == null) return "";
  return typeof value === "string" ? value : JSON.stringify(value);
}

function provenanceOf(v: ResolvedVariable) {
  if (v.kind === "dependency" && !v.provenance.startsWith("dependency:") && v.provenance !== "mock")
    return parseProvenance(`dependency:${v.upstream ?? "?"}`);
  return parseProvenance(v.provenance);
}

function ValueCell({ v }: { v: ResolvedVariable }) {
  const upstream = v.upstream ?? "the upstream";
  if (v.kind === "dependency" && v.error === "sensitive_output")
    return (
      <span className="font-sans font-medium break-normal text-st-failed">
        <span aria-hidden>✕ </span>
        Sensitive on {upstream}, never passed on — the run will fail
      </span>
    );
  if (v.kind === "dependency" && (v.missing || v.error))
    return (
      <span className="font-sans font-medium break-normal text-st-failed">
        <span aria-hidden>✕ </span>
        Missing on {upstream}, no mock — the run will fail
      </span>
    );
  if (v.kind === "dependency" && v.mock)
    return (
      <span className="inline-flex flex-wrap items-center gap-2">
        <span>{v.sensitive ? "•••" : show(v.value)}</span>
        <Badge tone="mock" glyph="◆">
          Mock
        </Badge>
        <span className="font-sans break-normal text-muted">
          {v.upstream ? `${v.upstream} has no ${v.output_name ?? "such"} output yet` : "no output yet"}
        </span>
      </span>
    );
  return <>{v.sensitive || v.value == null ? "•••" : show(v.value)}</>;
}

function SourceCell({ v }: { v: ResolvedVariable }) {
  return (
    <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
      <ProvenanceBadge provenance={provenanceOf(v)} />
      {v.kind === "dependency" && v.output_name && (
        <span className="font-data text-[12px] text-muted">output {v.output_name}</span>
      )}
    </span>
  );
}

export function EnvInputs({ envId, canWrite }: { envId: string; canWrite: boolean }) {
  const qc = useQueryClient();
  const resolved = useQuery({
    queryKey: ["resolved-variables", envId],
    queryFn: () => environments.resolvedVariables(envId),
  });
  const refreshResolved = () => void qc.invalidateQueries({ queryKey: ["resolved-variables", envId] });
  const discover = useMutation({
    mutationFn: () => environments.discoverInputs(envId),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["env-vars", envId] });
      refreshResolved();
    },
  });
  const r = discover.data;
  const groups = groupResolved(resolved.data ?? []);

  return (
    <div className="flex max-w-[960px] flex-col gap-10">
      <Section
        title="Resolved"
        description={
          <>
            What the next run injects, and where each value comes from. When several sources set the same
            name, one is used: a stack variable over a variable set, an environment variable over both. A
            dependency output (or its mock) is added when the run starts and replaces a variable of the same
            name — unless that variable is HCL, which tofu reads last. A struck-through value is one the run
            will not use.
          </>
        }
      >
        {resolved.error && !resolved.data ? (
          <QueryError
            error={resolved.error}
            title="The resolved inputs could not be loaded"
            onRetry={() => void resolved.refetch()}
          />
        ) : resolved.isLoading ? (
          <div aria-busy="true" role="status">
            <span className="sr-only">Loading the resolved inputs…</span>
            <Skeleton className="h-24 w-full" />
          </div>
        ) : !groups.length ? (
          <EmptyState title="No variables resolve for this environment yet.">
            {canWrite ? "Discover inputs below reads the repository and lists what the code needs." : null}
          </EmptyState>
        ) : (
          <Table>
            <thead>
              <tr>
                <Th>Injected as</Th>
                <Th>Value</Th>
                <Th>Source</Th>
              </tr>
            </thead>
            <tbody>
              {groups.map((g) => (
                <Fragment key={g.name}>
                  {g.winner && (
                    <tr>
                      <Td className="font-data text-[13px]">{g.name}</Td>
                      <Td className="font-data text-[13px] break-all text-muted">
                        <ValueCell v={g.winner} />
                      </Td>
                      <Td>
                        <SourceCell v={g.winner} />
                      </Td>
                    </tr>
                  )}
                  {g.failing.map((v, i) => (
                    <tr key={`fail:${v.provenance}:${i}`}>
                      <Td className="font-data text-[13px]">{g.name}</Td>
                      <Td className="font-data text-[13px] break-all">
                        <ValueCell v={v} />
                      </Td>
                      <Td>
                        <SourceCell v={v} />
                      </Td>
                    </tr>
                  ))}
                  {g.overridden.map((v, i) => {
                    const by = v.shadowed_by
                      ? provenanceLabel(parseProvenance(v.shadowed_by))
                      : g.winner
                        ? provenanceLabel(provenanceOf(g.winner))
                        : null;
                    return (
                      <tr key={`${v.provenance}:${i}`} className="text-muted">
                        <Td className="font-data text-[13px]">
                          {g.winner || g.failing.length ? (
                            <span className="sr-only">{g.name}, overridden: </span>
                          ) : (
                            g.name
                          )}
                        </Td>
                        <Td className="font-data text-[13px] break-all">
                          <s>
                            <ValueCell v={v} />
                          </s>
                        </Td>
                        <Td>
                          <span className="flex flex-wrap items-center gap-x-2 gap-y-1 text-[13px]">
                            <span className="opacity-80">
                              <SourceCell v={v} />
                            </span>
                            <span>{by ? `overridden by ${by}` : "not used"}</span>
                          </span>
                        </Td>
                      </tr>
                    );
                  })}
                </Fragment>
              ))}
            </tbody>
          </Table>
        )}
      </Section>

      <Section
        title="Environment overrides"
        description="Specific to this environment — overrides the stack-level variable of the same name (Resolved above shows what wins). Discover inputs reads the repository's root module and scaffolds its required variables here with empty placeholders."
        actions={
          canWrite && (
            <span className="flex items-center gap-3">
              {r && (
                <span className="text-[14px] text-muted tabular-nums" role="status">
                  {r.created.length} created{r.skipped.length ? `, ${r.skipped.length} already set` : ""} ·{" "}
                  {r.required_total} required
                </span>
              )}
              <Button onClick={() => discover.mutate()} loading={discover.isPending}>
                Discover inputs
              </Button>
            </span>
          )
        }
      >
        {discover.isError && <ProblemBanner error={discover.error} title="Inputs were not discovered" />}
        <VariablesEditor
          queryKey={["env-vars", envId]}
          list={() => environments.variables(envId)}
          add={(body) => environments.addVariable(envId, body)}
          update={(varId, body) => environments.updateVariable(envId, varId, body)}
          remove={(varId) => environments.removeVariable(envId, varId)}
          onChanged={refreshResolved}
        />
      </Section>
    </div>
  );
}

export function EnvOutputs({ envId }: { envId: string }) {
  const { data, isLoading, error, refetch } = useQuery({
    queryKey: ["env-outputs", envId],
    queryFn: () => environments.outputs(envId),
  });
  if (error && !data)
    return (
      <QueryError error={error} title="The outputs could not be loaded" onRetry={() => void refetch()} />
    );
  if (isLoading)
    return (
      <div aria-busy="true" role="status">
        <span className="sr-only">Loading the outputs…</span>
        <Skeleton className="h-24 w-full" />
      </div>
    );
  if (!data?.length)
    return (
      <EmptyState title="No outputs yet.">
        They appear after a successful apply and feed downstream environments.
      </EmptyState>
    );
  return (
    <div className="max-w-[960px]">
      <Table>
        <thead>
          <tr>
            <Th>Output</Th>
            <Th>Value</Th>
          </tr>
        </thead>
        <tbody>
          {data.map((o) => (
            <tr key={o.name}>
              <Td className="font-data text-[13px]">{o.name}</Td>
              <Td className="font-data text-[13px] break-all text-muted">
                {o.sensitive ? (
                  <span title="Sensitive outputs are never stored nor propagated">••• sensitive</span>
                ) : (
                  (o.value ?? "")
                )}
              </Td>
            </tr>
          ))}
        </tbody>
      </Table>
    </div>
  );
}
