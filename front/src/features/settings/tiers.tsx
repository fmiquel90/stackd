import { useState } from "react";
import { ArrowDown, ArrowUp, Ellipsis, TriangleAlert } from "lucide-react";
import { useMutation, useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import { stacks, tiers } from "@/api/resources";
import type { TierDef } from "@/api/types";
import { Button } from "@/ui/Button";
import { Menu, MenuContent, MenuItem, MenuSeparator, MenuTrigger } from "@/ui/overlays";
import { Checkbox, Field, Input, Pill, Skeleton } from "@/ui/primitives";
import { fieldError, ProblemBanner, QueryError } from "@/ui/ProblemBanner";
import { TypeNameDialog } from "@/ui/TypeNameDialog";
import { Section } from "./Section";

// Tier catalogue (DESIGN §5.7, §5.10) — instance admin. Each row states its two safety switches in
// words; the actions live in one menu. Weakening a switch or deleting the tier asks for the typed
// name; tightening it is one click. Tiers have no rank (CLAUDE §7): the order is display only.

type Pending = "four-eyes-off" | "repo-hooks-on" | "delete" | null;

function TierRow({
  tier,
  usedBy,
  onMove,
}: {
  tier: TierDef;
  /** Environments classified in this tier, null while loading. */
  usedBy: number | null;
  onMove: { up?: () => void; down?: () => void };
}) {
  const qc = useQueryClient();
  const invalidate = () => qc.invalidateQueries({ queryKey: ["tiers"] });
  const tighten = useMutation({
    mutationFn: (patch: Partial<Pick<TierDef, "requires_four_eyes" | "repo_hooks_at_apply">>) =>
      tiers.update(tier.id, patch),
    onSuccess: invalidate,
  });
  const [pending, setPending] = useState<Pending>(null);
  const dialog = (which: Exclude<Pending, null>) => ({
    open: pending === which,
    onOpenChange: (v: boolean) => setPending(v ? which : null),
  });
  return (
    <li className="flex flex-col gap-2 py-3">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 md:grid md:grid-cols-[8rem_9rem_minmax(0,1fr)_auto]">
        <span className="font-medium">{tier.name}</span>
        {tier.requires_four_eyes ? (
          <Pill className="justify-self-start">Four-eyes</Pill>
        ) : (
          <span className="text-[13px] text-muted">Single confirmer</span>
        )}
        {tier.repo_hooks_at_apply ? (
          <Pill className="justify-self-start text-st-decision">
            <TriangleAlert size={12} strokeWidth={1.5} aria-hidden />
            Repo hooks at apply
          </Pill>
        ) : (
          <span className="text-[13px] text-muted">Platform hooks only at apply</span>
        )}
        <span className="ml-auto flex items-center gap-3">
          {usedBy !== null && (
            <span className="text-[13px] text-muted tabular-nums">
              {usedBy} environment{usedBy === 1 ? "" : "s"}
            </span>
          )}
          <Menu>
            <MenuTrigger asChild>
              <Button
                variant="ghost"
                size="sm"
                aria-label={`Actions for ${tier.name}`}
                icon={<Ellipsis size={14} strokeWidth={1.5} aria-hidden />}
                loading={tighten.isPending}
              />
            </MenuTrigger>
            <MenuContent align="end">
              {tier.requires_four_eyes ? (
                <MenuItem onSelect={() => setPending("four-eyes-off")}>Turn off four-eyes…</MenuItem>
              ) : (
                <MenuItem onSelect={() => tighten.mutate({ requires_four_eyes: true })}>
                  Require four-eyes
                </MenuItem>
              )}
              {tier.repo_hooks_at_apply ? (
                <MenuItem onSelect={() => tighten.mutate({ repo_hooks_at_apply: false })}>
                  Forbid repo hooks at apply
                </MenuItem>
              ) : (
                <MenuItem onSelect={() => setPending("repo-hooks-on")}>Allow repo hooks at apply…</MenuItem>
              )}
              <MenuSeparator />
              <MenuItem disabled={!onMove.up} onSelect={onMove.up}>
                <ArrowUp size={14} strokeWidth={1.5} aria-hidden /> Move up
              </MenuItem>
              <MenuItem disabled={!onMove.down} onSelect={onMove.down}>
                <ArrowDown size={14} strokeWidth={1.5} aria-hidden /> Move down
              </MenuItem>
              <MenuSeparator />
              <MenuItem onSelect={() => setPending("delete")}>Delete…</MenuItem>
            </MenuContent>
          </Menu>
        </span>
      </div>
      {tighten.isError && <ProblemBanner error={tighten.error} title={`${tier.name} was not changed`} />}
      <TypeNameDialog
        trigger={null}
        {...dialog("four-eyes-off")}
        title={`Turn off four-eyes on ${tier.name}?`}
        consequence={`Members who trigger a ${tier.name} run will be able to confirm it themselves. Environments marked protected keep their own four-eyes rule.`}
        name={tier.name}
        confirmLabel="Turn off four-eyes"
        variant="decision"
        onConfirm={() => tiers.update(tier.id, { requires_four_eyes: false }).then(invalidate)}
      />
      <TypeNameDialog
        trigger={null}
        {...dialog("repo-hooks-on")}
        title={`Allow repo hooks at the apply stages on ${tier.name}?`}
        consequence={`Hooks declared in a repository's .stackd.yml will run at before_apply and after_apply on ${tier.name} environments, in the job that holds the apply credentials. Anyone who can push to those repositories decides what they run.`}
        name={tier.name}
        confirmLabel="Allow repo hooks at apply"
        variant="decision"
        onConfirm={() => tiers.update(tier.id, { repo_hooks_at_apply: true }).then(invalidate)}
      />
      <TypeNameDialog
        trigger={null}
        {...dialog("delete")}
        title={`Delete the ${tier.name} tier`}
        consequence={
          usedBy
            ? `${usedBy} environment${usedBy === 1 ? " is" : "s are"} in this tier: the API refuses until they move to another tier.`
            : "Users who hold this tier lose it."
        }
        name={tier.name}
        confirmLabel={`Delete ${tier.name}`}
        onConfirm={() => tiers.remove(tier.id).then(invalidate)}
      />
    </li>
  );
}

export function Tiers({
  catalog,
  loading,
  error,
  onRetry,
}: {
  catalog: TierDef[];
  loading: boolean;
  /** The catalogue query failed: say so — an empty list would read as "no tier". */
  error?: unknown;
  onRetry?: () => void;
}) {
  const qc = useQueryClient();
  const stackList = useQuery({ queryKey: ["stacks"], queryFn: stacks.list });
  const envQueries = useQueries({
    queries: (stackList.data ?? []).map((st) => ({
      queryKey: ["environments", st.id],
      queryFn: () => stacks.environments(st.id),
    })),
  });
  const envsLoaded = !!stackList.data && envQueries.every((q) => q.data);
  const envs = envQueries.flatMap((q) => q.data ?? []);
  const ordered = [...catalog].sort((a, b) => a.position - b.position);
  // Swap display positions with the neighbour; tiers have no rank (CLAUDE §7), only an order on screen.
  const move = useMutation({
    mutationFn: async ([a, b]: [TierDef, TierDef]) => {
      await tiers.update(a.id, { position: b.position });
      await tiers.update(b.id, { position: a.position });
    },
    onSettled: () => qc.invalidateQueries({ queryKey: ["tiers"] }),
  });
  const [name, setName] = useState("");
  const [fourEyes, setFourEyes] = useState(true);
  const create = useMutation({
    mutationFn: () => tiers.create({ name, requires_four_eyes: fourEyes, position: catalog.length }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["tiers"] });
      setName("");
    },
  });
  return (
    <Section
      id="tiers"
      title="Tiers"
      help="Tiers classify environments. A user may confirm an apply on a tier only if it is in their allowed tiers — any set, not a ladder. A four-eyes tier needs a second person to confirm a manual run."
    >
      {error ? (
        <QueryError
          error={error}
          title={catalog.length ? "The list below may be out of date" : "The tiers could not be loaded"}
          onRetry={onRetry}
        />
      ) : null}
      {loading ? (
        <Skeleton className="h-24 w-full max-w-[720px]" />
      ) : error && !catalog.length ? null : (
        <ul className="flex max-w-[720px] flex-col divide-y divide-line border-y border-line">
          {ordered.map((t, i) => (
            <TierRow
              key={t.id}
              tier={t}
              usedBy={envsLoaded ? envs.filter((e) => e.tier === t.name).length : null}
              onMove={{
                up: i > 0 && !move.isPending ? () => move.mutate([t, ordered[i - 1]]) : undefined,
                down:
                  i < ordered.length - 1 && !move.isPending
                    ? () => move.mutate([t, ordered[i + 1]])
                    : undefined,
              }}
            />
          ))}
        </ul>
      )}
      <form
        className="flex max-w-[720px] flex-wrap items-end gap-3 pt-2"
        onSubmit={(e) => {
          e.preventDefault();
          create.mutate();
        }}
      >
        <Field label="New tier" error={fieldError(create.error, "name")}>
          <Input
            value={name}
            onChange={(e) => {
              setName(e.target.value.trim());
              create.reset();
            }}
            placeholder="qa"
            spellCheck={false}
            required
          />
        </Field>
        <label className="flex h-9 items-center gap-2 text-ui">
          <Checkbox checked={fourEyes} onChange={(e) => setFourEyes(e.target.checked)} />
          Require four-eyes
        </label>
        <Button type="submit" disabled={!name} loading={create.isPending}>
          Add tier
        </Button>
      </form>
      {move.isError && <ProblemBanner error={move.error} title="The order was not saved" />}
      {create.isError && <ProblemBanner error={create.error} title="The tier was not added" />}
    </Section>
  );
}
