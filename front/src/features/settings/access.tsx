import { useState, type ReactNode } from "react";
import { Bot } from "lucide-react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { spaces as spacesApi, users, type UserUpdate } from "@/api/resources";
import type { Role, Space, UserKind } from "@/api/types";
import { useIsAdmin, useSession } from "@/auth/session";
import { useUnsavedGuard } from "@/app/unsavedGuard";
import { Button } from "@/ui/Button";
import { ConfirmPopover } from "@/ui/ConfirmPopover";
import { cn } from "@/ui/cn";
import { Badge, Checkbox, NativeSelect, Pill, Skeleton } from "@/ui/primitives";
import { ProblemBanner, QueryError } from "@/ui/ProblemBanner";
import { Section } from "./Section";
import { describeChange, diffUser, type Grant } from "./userChanges";

// Who may do what (DESIGN §5.7, §5.10): instance users and space members share one editor. Edits are
// staged and saved together behind a summary in words — a role or tier change is never one misclick.
// A service account (SPECS §23) holds reader or writer at instance level and never applies: no tier
// or destroy right is offered for it, nor `approver` in a space (a role whose only addition is the
// apply gate it never passes) — up to a space's `admin` for configuration export / import.
// The row reads Role · Allowed tiers · Permissions · Account: "May destroy" and "Disabled" are not
// tiers. In a space, each value says whether it overrides the member's instance default.

const ROLES: Role[] = ["reader", "writer", "approver", "admin"];
const SERVICE_INSTANCE_ROLES: Role[] = ["reader", "writer"];
const SERVICE_SPACE_ROLES: Role[] = ["reader", "writer", "admin"];

/**
 * The roles offered on a grant: a service account's instance role is reader or writer only, and in
 * a space reader, writer or admin. A role it already holds stays listed, so the row shows the truth.
 */
export function rolesFor(kind: UserKind, scope: "instance" | "space", current: Role): Role[] {
  if (kind !== "service") return ROLES;
  const offered = scope === "space" ? SERVICE_SPACE_ROLES : SERVICE_INSTANCE_ROLES;
  return offered.includes(current) ? offered : ROLES.filter((r) => offered.includes(r) || r === current);
}

/** Whether a space value is the member's instance default or overrides it. */
function Provenance({ same, instance }: { same: boolean; instance: string }) {
  return same ? (
    <span className="text-[12px] text-muted">Instance default</span>
  ) : (
    <span className="text-[12px] text-muted">
      <span className="font-medium text-primary">Space override</span> · instance: {instance}
    </span>
  );
}

const sameTiers = (a: string[], b: string[]) => [...a].sort().join(",") === [...b].sort().join(",");

export function ServiceAccountBadge() {
  return (
    <Pill>
      <Bot size={12} strokeWidth={1.5} aria-hidden />
      Service account
    </Pill>
  );
}

function GrantCard({
  grant,
  draft,
  tierNames,
  onDraft,
  badges,
  canDisable,
  actions,
  kind = "human",
  scope,
  inherited,
}: {
  grant: Grant;
  draft: UserUpdate;
  tierNames: string[];
  onDraft: (d: UserUpdate) => void;
  badges?: ReactNode;
  /** Instance users can be disabled (not oneself); space members cannot. */
  canDisable?: boolean;
  actions?: ReactNode;
  kind?: UserKind;
  scope: "instance" | "space";
  /** A space member's instance defaults, to say which values the space overrides. */
  inherited?: Grant;
}) {
  const role = draft.role ?? grant.role;
  const allowed = draft.allowed_tiers ?? grant.allowed_tiers;
  const canDestroy = draft.can_destroy ?? grant.can_destroy;
  const disabled = draft.disabled ?? grant.disabled ?? false;
  const changed = diffUser(grant, draft) !== null;
  return (
    <li
      // v2.1: one row per person, divided by a rule — identity on the left, grants on the right.
      // An unsaved row gets a left edge so the pending edits are findable before the save bar.
      className={cn(
        "grid gap-x-6 gap-y-3 border-l-2 border-transparent py-4 pl-3 data-[changed=true]:border-ring",
        actions
          ? "md:grid-cols-[minmax(0,15rem)_minmax(0,1fr)_auto]"
          : "md:grid-cols-[minmax(0,15rem)_minmax(0,1fr)]",
      )}
      data-changed={changed}
    >
      <div className="flex min-w-0 flex-col gap-1.5">
        <span className="font-medium break-all">{grant.email}</span>
        {(badges || changed) && (
          <div className="flex flex-wrap items-center gap-1.5">
            {badges}
            {changed && <span className="text-[13px] text-muted">Unsaved</span>}
          </div>
        )}
      </div>
      <div className="flex flex-wrap items-start gap-x-8 gap-y-4">
        <label className="flex flex-col gap-1.5">
          <span className="eyebrow">Role</span>
          <NativeSelect
            className="min-w-36"
            value={role}
            onChange={(e) => onDraft({ ...draft, role: e.target.value as Role })}
          >
            {rolesFor(kind, scope, grant.role).map((r) => (
              <option key={r} value={r}>
                {r}
              </option>
            ))}
          </NativeSelect>
          {inherited && <Provenance same={role === inherited.role} instance={inherited.role} />}
        </label>
        {kind === "service" ? (
          <p className="flex max-w-[40ch] flex-col gap-1.5 text-[13px] text-muted">
            <span className="eyebrow">Allowed tiers · Permissions</span>
            Never confirms an apply or destroys, whatever its role: no tier or permission to grant.
          </p>
        ) : (
          <>
            <fieldset className="flex flex-col gap-1.5">
              <legend className="eyebrow mb-1.5">Allowed tiers</legend>
              <div className="flex min-h-9 flex-wrap items-center gap-x-4 gap-y-2">
                {tierNames.map((t) => (
                  <label key={t} className="flex items-center gap-1.5 text-ui">
                    <Checkbox
                      checked={allowed.includes(t)}
                      onChange={(e) =>
                        onDraft({
                          ...draft,
                          allowed_tiers: e.target.checked ? [...allowed, t] : allowed.filter((x) => x !== t),
                        })
                      }
                    />
                    {t}
                  </label>
                ))}
                {tierNames.length === 0 && <span className="text-[13px] text-muted">No tier defined</span>}
              </div>
              {inherited && (
                <Provenance
                  same={sameTiers(allowed, inherited.allowed_tiers)}
                  instance={inherited.allowed_tiers.join(", ") || "none"}
                />
              )}
            </fieldset>
            <fieldset className="flex flex-col gap-1.5">
              <legend className="eyebrow mb-1.5">Permissions</legend>
              <label className="flex min-h-9 items-center gap-1.5 text-ui">
                <Checkbox
                  checked={canDestroy}
                  onChange={(e) => onDraft({ ...draft, can_destroy: e.target.checked })}
                />
                May destroy
              </label>
              {inherited && (
                <Provenance
                  same={canDestroy === inherited.can_destroy}
                  instance={inherited.can_destroy ? "may destroy" : "may not destroy"}
                />
              )}
            </fieldset>
          </>
        )}
        {canDisable !== undefined && (
          <fieldset className="flex flex-col gap-1.5">
            <legend className="eyebrow mb-1.5">Account</legend>
            <label className="flex min-h-9 items-center gap-1.5 text-ui">
              <Checkbox
                checked={disabled}
                disabled={!canDisable}
                onChange={(e) => onDraft({ ...draft, disabled: e.target.checked })}
              />
              Disabled
            </label>
            {!canDisable && (
              <span className="w-0 min-w-full text-[12px] leading-4 text-muted">
                You cannot disable yourself
              </span>
            )}
          </fieldset>
        )}
      </div>
      {actions && <div className="flex items-start md:justify-end">{actions}</div>}
    </li>
  );
}

/** A row's save refused: which row, and the API's refusal itself (for its detail and fields). */
class RowSaveError extends Error {
  constructor(
    public email: string,
    public refusal: unknown,
  ) {
    super(`${email}: ${refusal instanceof Error ? refusal.message : String(refusal)}`);
  }
}

interface Staged {
  drafts: Record<string, UserUpdate>;
  setDraft: (id: string, d: UserUpdate) => void;
  bar: ReactNode;
}

/** Drafts per row + the sticky "N changes to save" bar with the summary. */
function useStaged<T extends Grant & { id: string }>(
  rows: T[],
  label: string,
  saveOne: (row: T, change: UserUpdate) => Promise<unknown>,
  onSaved: () => void,
): Staged {
  const [drafts, setDrafts] = useState<Record<string, UserUpdate>>({});
  const changes = rows.flatMap((r) => {
    const c = drafts[r.id] ? diffUser(r, drafts[r.id]) : null;
    return c ? [{ row: r, change: c }] : [];
  });
  const lines = changes.flatMap(({ row, change }) => describeChange(row, change));
  const save = useMutation({
    mutationFn: async () => {
      for (const { row, change } of changes) {
        try {
          await saveOne(row, change);
        } catch (err) {
          throw new RowSaveError(row.email, err);
        }
        setDrafts((d) => {
          const next = { ...d };
          delete next[row.id];
          return next;
        });
      }
    },
    onSettled: onSaved,
  });
  const bar =
    lines.length > 0 ? (
      <div
        role="region"
        aria-label={label}
        className="sticky bottom-0 flex max-w-[960px] flex-col gap-3 rounded-base border border-control bg-raised p-4 max-md:bottom-16"
      >
        <span className="font-semibold">
          {lines.length} change{lines.length > 1 ? "s" : ""} to save
        </span>
        <ul className="flex list-disc flex-col gap-0.5 pl-5 text-[14px]">
          {lines.map((l) => (
            <li key={l}>{l}</li>
          ))}
        </ul>
        {save.isError && (
          <ProblemBanner
            error={save.error instanceof RowSaveError ? save.error.refusal : save.error}
            title={
              save.error instanceof RowSaveError
                ? `Not saved for ${save.error.email} — the changes listed above are still pending`
                : "Not saved"
            }
          />
        )}
        <div className="flex flex-wrap gap-2">
          <Button variant="primary" loading={save.isPending} onClick={() => save.mutate()}>
            Save {lines.length} change{lines.length > 1 ? "s" : ""}
          </Button>
          <Button variant="ghost" onClick={() => setDrafts({})}>
            Discard
          </Button>
        </div>
      </div>
    ) : null;
  // Leaving with staged edits asks first (another section, another page, closing the tab).
  useUnsavedGuard(lines.length > 0);
  return { drafts, setDraft: (id, d) => setDrafts((all) => ({ ...all, [id]: d })), bar };
}

/** Instance grants of people; service accounts are managed in their own section (role, tokens). */
export function Users({ tierNames }: { tierNames: string[] }) {
  const qc = useQueryClient();
  const { data: me } = useSession();
  const { data, isLoading, isError, error, refetch } = useQuery({ queryKey: ["users"], queryFn: users.list });
  const people = [...(data ?? [])]
    .filter((u) => u.kind !== "service")
    .sort((a, b) => a.email.localeCompare(b.email));
  const staged = useStaged(
    people,
    "Unsaved user changes",
    (u, change) => users.update(u.id, change),
    () => qc.invalidateQueries({ queryKey: ["users"] }),
  );
  return (
    <Section
      id="users"
      title="Users"
      help="Instance-wide grants, the default in every space. Role gates what a user may do; allowed tiers are where they may confirm an apply. A space can override them under Space → Members. Changes are staged: review the summary, then save. Every change is audited."
    >
      {isError && (
        <QueryError
          error={error}
          title={data ? "The list below may be out of date" : "The users could not be loaded"}
          onRetry={() => refetch()}
        />
      )}
      {isLoading ? (
        <Skeleton className="h-40 w-full max-w-[960px]" />
      ) : !data ? null : people.length === 0 ? (
        <p className="text-muted">Nobody here.</p>
      ) : (
        <ul className="flex max-w-[960px] flex-col divide-y divide-line border-y border-line">
          {people.map((u) => (
            <GrantCard
              key={u.id}
              grant={u}
              draft={staged.drafts[u.id] ?? {}}
              tierNames={tierNames}
              onDraft={(d) => staged.setDraft(u.id, d)}
              canDisable={u.id !== me?.id}
              kind={u.kind}
              scope="instance"
              badges={
                <>
                  {u.id === me?.id && <Pill>You</Pill>}
                  {u.disabled && <Badge glyph="⊘">Disabled</Badge>}
                </>
              }
            />
          ))}
        </ul>
      )}
      {staged.bar}
    </Section>
  );
}

/** Space members (DESIGN §5.10): per-space role and tiers, add and remove. */
export function SpaceMembers({ tierNames, space }: { tierNames: string[]; space: Space }) {
  const qc = useQueryClient();
  const key = ["space-members", space?.id];
  const members = useQuery({
    queryKey: key,
    queryFn: () => spacesApi.members(space.id),
  });
  // The full list (instance defaults, service accounts) is the instance admin's; a space admin picks
  // from the directory of people every signed-in user may read.
  const isAdmin = useIsAdmin();
  const userList = useQuery({ queryKey: ["users"], queryFn: users.list, enabled: isAdmin });
  const directory = useQuery({
    queryKey: ["mentionable"],
    queryFn: users.mentionable,
    staleTime: 5 * 60_000,
    enabled: !isAdmin,
  });
  const candidates = isAdmin
    ? (userList.data ?? [])
    : (directory.data ?? []).map((u) => ({ ...u, kind: "human" as const }));
  const instanceOf = (id: string) => userList.data?.find((u) => u.id === id);
  const rows = (members.data ?? []).map((m) => ({ ...m, id: m.user_id }));
  const invalidate = () => {
    qc.invalidateQueries({ queryKey: key });
    qc.invalidateQueries({ queryKey: ["spaces"] }); // the viewer's own role may have changed
  };
  const staged = useStaged(
    rows,
    "Unsaved member changes",
    (m, change) =>
      spacesApi.setMember(space.id, {
        user_id: m.user_id,
        role: change.role ?? m.role,
        allowed_tiers: change.allowed_tiers ?? m.allowed_tiers,
        can_destroy: change.can_destroy ?? m.can_destroy,
      }),
    invalidate,
  );
  const remove = useMutation({
    mutationFn: (userId: string) => spacesApi.removeMember(space.id, userId),
    onSuccess: invalidate,
  });
  const [newUser, setNewUser] = useState("");
  const add = useMutation({
    mutationFn: () =>
      spacesApi.setMember(space.id, {
        user_id: newUser,
        role: "reader",
        allowed_tiers: [],
        can_destroy: false,
      }),
    onSuccess: () => {
      setNewUser("");
      invalidate();
    },
  });
  const outsiders = candidates
    .filter((u) => !rows.some((m) => m.user_id === u.id))
    .sort((a, b) => a.email.localeCompare(b.email));
  const people = outsiders.filter((u) => u.kind !== "service");
  const services = outsiders.filter((u) => u.kind === "service");

  return (
    <Section
      id="space-members"
      title={`Members of ${space.name}`}
      help={
        isAdmin
          ? "A member's grants inside this space replace their instance defaults (Settings → Users): each value says whether it is the instance default or a space override. New members start as readers with no tier: raise them here. A service account reaches a space only once added here — admin of the space for configuration export / import."
          : "What each member may do in this space. New members start as readers with no tier: raise them here. Ask an instance admin to add a service account."
      }
    >
      {members.isError && (
        <QueryError
          error={members.error}
          title={members.data ? "The list below may be out of date" : "The members could not be loaded"}
          onRetry={() => members.refetch()}
        />
      )}
      {members.isLoading ? (
        <Skeleton className="h-32 w-full max-w-[960px]" />
      ) : !members.data ? null : rows.length === 0 ? (
        <p className="text-muted">No member in {space.name} yet.</p>
      ) : (
        <ul className="flex max-w-[960px] flex-col divide-y divide-line border-y border-line">
          {rows.map((m) => (
            <GrantCard
              key={m.user_id}
              grant={m}
              draft={staged.drafts[m.id] ?? {}}
              tierNames={tierNames}
              onDraft={(d) => staged.setDraft(m.id, d)}
              kind={m.kind}
              scope="space"
              inherited={instanceOf(m.user_id)}
              badges={m.kind === "service" ? <ServiceAccountBadge /> : undefined}
              actions={
                <ConfirmPopover
                  trigger={
                    <Button size="sm" variant="ghost">
                      Remove…
                    </Button>
                  }
                  question={`${m.email} loses access to ${space.name}.`}
                  confirmLabel={`Remove ${m.email.split("@")[0]} from ${space.name}`}
                  onConfirm={() => remove.mutate(m.user_id)}
                />
              }
            />
          ))}
        </ul>
      )}
      {remove.isError && <ProblemBanner error={remove.error} title="The member was not removed" />}
      {staged.bar}
      {outsiders.length > 0 && (
        <form
          className="flex flex-wrap items-end gap-3"
          onSubmit={(e) => {
            e.preventDefault();
            add.mutate();
          }}
        >
          <label className="flex flex-col gap-1.5">
            <span className="eyebrow">Add a member</span>
            <NativeSelect value={newUser} onChange={(e) => setNewUser(e.target.value)}>
              <option value="">{isAdmin ? "Pick a user or a service account…" : "Pick a user…"}</option>
              {people.length > 0 && (
                <optgroup label="People">
                  {people.map((u) => (
                    <option key={u.id} value={u.id}>
                      {u.email}
                    </option>
                  ))}
                </optgroup>
              )}
              {services.length > 0 && (
                <optgroup label="Service accounts">
                  {services.map((u) => (
                    <option key={u.id} value={u.id}>
                      {u.display_name ?? u.email} (service account)
                    </option>
                  ))}
                </optgroup>
              )}
            </NativeSelect>
          </label>
          <Button type="submit" disabled={!newUser} loading={add.isPending}>
            Add to {space.name}
          </Button>
        </form>
      )}
      {add.isError && <ProblemBanner error={add.error} title="The member was not added" />}
    </Section>
  );
}
