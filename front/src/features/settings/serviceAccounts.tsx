import { useState } from "react";
import { Bot, Plus } from "lucide-react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { serviceAccounts, users } from "@/api/resources";
import type { ApiToken, ApiTokenCreated, Role, ServiceAccount } from "@/api/types";
import { Button } from "@/ui/Button";
import { ConfirmPopover } from "@/ui/ConfirmPopover";
import { OneTimeSecret } from "@/ui/OneTimeSecret";
import { Dialog, DialogContent, DialogTrigger } from "@/ui/overlays";
import {
  Badge,
  Banner,
  EmptyState,
  Field,
  Input,
  NativeSelect,
  RelativeTime,
  Skeleton,
  Table,
  Td,
  Th,
} from "@/ui/primitives";
import { fieldError, ProblemBanner, QueryError } from "@/ui/ProblemBanner";
import {
  SERVICE_ACCOUNT_DOMAIN,
  SERVICE_ACCOUNT_NAME,
  TOKEN_DAYS,
  daysLeft,
  parseDays,
  tokenStatus,
} from "./serviceAccountModel";
import { rolesFor } from "./access";
import { Section } from "./Section";

// Service accounts & API tokens (SPECS §23, DESIGN §5.10) — instance admin. A token is shown once,
// held in the dialog's state only and dropped when it closes (its mutation is not kept in the
// cache either: gcTime 0 + reset). Disabling an account is the users PATCH: every token stops.

const KEY = ["service-accounts"] as const;
const tokensKey = (id: string) => ["service-accounts", id, "tokens"] as const;

/** What a service account can and cannot do — said wherever one is created or shown. */
export const SERVICE_ACCOUNT_LIMITS =
  "A service account can read and trigger plans, and do what its space roles allow outside the apply gate (configuration, export / import). It never confirms an apply, approves a rollout or destroys: every apply stays a named human's decision.";

function NewServiceAccountDialog() {
  const qc = useQueryClient();
  const [open, setOpen] = useState(false);
  const [name, setName] = useState("");
  const [role, setRole] = useState<"reader" | "writer">("reader");
  const valid = SERVICE_ACCOUNT_NAME.test(name);
  const create = useMutation({
    mutationFn: () => serviceAccounts.create({ name, role }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: KEY });
      qc.invalidateQueries({ queryKey: ["users"] });
      setOpen(false);
    },
  });
  return (
    <Dialog
      open={open}
      onOpenChange={(o) => {
        setOpen(o);
        if (!o) {
          setName("");
          setRole("reader");
          create.reset();
        }
      }}
    >
      <DialogTrigger asChild>
        <Button variant="secondary" icon={<Plus size={14} strokeWidth={1.75} aria-hidden />}>
          New service account
        </Button>
      </DialogTrigger>
      <DialogContent title="New service account" description={SERVICE_ACCOUNT_LIMITS}>
        <form
          className="flex flex-col gap-3"
          onSubmit={(e) => {
            e.preventDefault();
            if (valid) create.mutate();
          }}
        >
          <Field
            label="Name"
            error={fieldError(create.error, "name")}
            help={
              name && !valid ? (
                "Lowercase letters, digits and dashes; starts with a letter or digit; 63 characters at most."
              ) : (
                <>
                  Signs as{" "}
                  <span className="font-data">
                    {name || "<name>"}@{SERVICE_ACCOUNT_DOMAIN}
                  </span>{" "}
                  in the audit.
                </>
              )
            }
          >
            <Input
              value={name}
              onChange={(e) => setName(e.target.value.trim())}
              placeholder="ci-export"
              spellCheck={false}
              autoComplete="off"
              aria-invalid={!!name && !valid}
              required
            />
          </Field>
          <Field
            label="Instance role"
            error={fieldError(create.error, "role")}
            help="Reader or writer only. It reaches no space until you add it as a member under Spaces."
          >
            <NativeSelect value={role} onChange={(e) => setRole(e.target.value as "reader" | "writer")}>
              <option value="reader">reader</option>
              <option value="writer">writer</option>
            </NativeSelect>
          </Field>
          {create.isError && <ProblemBanner error={create.error} />}
          <div className="flex justify-end gap-2">
            <Button type="submit" variant="primary" disabled={!valid} loading={create.isPending}>
              Create {name || "service account"}
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}

function TokenStatusBadge({ token }: { token: ApiToken }) {
  const status = tokenStatus(token);
  if (status === "revoked") return <Badge glyph="⊘">Revoked</Badge>;
  if (status === "expired") return <Badge glyph="◷">Expired</Badge>;
  const left = daysLeft(token.expires_at);
  return (
    <Badge tone="finished" glyph="●" title={`Expires in ${left} day${left === 1 ? "" : "s"}`}>
      Active
    </Badge>
  );
}

function TokenRow({ account, token }: { account: ServiceAccount; token: ApiToken }) {
  const qc = useQueryClient();
  const revoke = useMutation({
    mutationFn: () => serviceAccounts.revokeToken(account.id, token.id),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: tokensKey(account.id) });
      qc.invalidateQueries({ queryKey: KEY });
    },
  });
  const status = tokenStatus(token);
  return (
    <tr>
      <Td className="font-medium">{token.name}</Td>
      <Td className="font-data text-[13px]">{token.prefix}…</Td>
      <Td>
        <TokenStatusBadge token={token} />
      </Td>
      <Td className="text-[13px]">
        <RelativeTime value={token.revoked_at ?? token.expires_at} />
      </Td>
      <Td className="text-[13px]">
        <RelativeTime value={token.last_used_at} />
      </Td>
      <Td className="text-right">
        {status === "active" && (
          <ConfirmPopover
            trigger={
              <Button size="sm" variant="ghost">
                Revoke…
              </Button>
            }
            question={`Anything still using ${token.prefix}… gets a 401 from now on. This cannot be undone.`}
            confirmLabel={`Revoke token ${token.name}`}
            onConfirm={() => revoke.mutate()}
          />
        )}
        {revoke.isError && <ProblemBanner error={revoke.error} />}
      </Td>
    </tr>
  );
}

/** The account's tokens, and "New token": the raw value lives here, until the dialog closes. */
export function TokensDialog({ account }: { account: ServiceAccount }) {
  const qc = useQueryClient();
  const [open, setOpen] = useState(false);
  const [name, setName] = useState("");
  const [days, setDays] = useState(String(TOKEN_DAYS.default));
  const [created, setCreated] = useState<ApiTokenCreated | null>(null);
  const tokens = useQuery({
    queryKey: tokensKey(account.id),
    queryFn: () => serviceAccounts.tokens(account.id),
    enabled: open,
  });
  const expiresIn = parseDays(days);
  const create = useMutation({
    mutationFn: () => serviceAccounts.createToken(account.id, { name, expires_in_days: expiresIn! }),
    // The response carries the raw token: drop the mutation from the cache as soon as it is reset.
    gcTime: 0,
    onSuccess: (t) => {
      setCreated(t);
      setName("");
      qc.invalidateQueries({ queryKey: tokensKey(account.id) });
      qc.invalidateQueries({ queryKey: KEY });
    },
  });
  const close = () => {
    setCreated(null);
    create.reset();
    setName("");
    setDays(String(TOKEN_DAYS.default));
  };
  return (
    <Dialog
      open={open}
      onOpenChange={(o) => {
        setOpen(o);
        if (!o) close();
      }}
    >
      <DialogTrigger asChild>
        <Button size="sm" variant="ghost">
          Tokens…
        </Button>
      </DialogTrigger>
      <DialogContent
        wide
        title={`API tokens of ${account.name}`}
        description={
          <>
            Sent as <span className="font-data">Authorization: Bearer stkd_…</span> on the API. A token always
            expires; revoke one as soon as it is not needed.
          </>
        }
      >
        <div className="flex flex-col gap-3">
          {created && <OneTimeSecret label={`Token ${created.name}`} value={created.token} />}
          {tokens.isLoading ? (
            <Skeleton className="h-20 w-full" />
          ) : tokens.isError && !tokens.data ? (
            <QueryError
              error={tokens.error}
              title="The tokens could not be loaded"
              onRetry={() => tokens.refetch()}
            />
          ) : (tokens.data ?? []).length === 0 ? (
            <p className="text-muted">No token yet.</p>
          ) : (
            <div className="overflow-x-auto">
              <Table>
                <thead>
                  <tr>
                    <Th>Name</Th>
                    <Th>Prefix</Th>
                    <Th>Status</Th>
                    <Th>Expires / revoked</Th>
                    <Th>Last used</Th>
                    <Th>
                      <span className="sr-only">Actions</span>
                    </Th>
                  </tr>
                </thead>
                <tbody>
                  {(tokens.data ?? []).map((t) => (
                    <TokenRow key={t.id} account={account} token={t} />
                  ))}
                </tbody>
              </Table>
            </div>
          )}
          {account.disabled ? (
            <Banner tone="info" title="This account is disabled">
              Enable it to create a token: while disabled, every token gets a 401.
            </Banner>
          ) : (
            <form
              className="flex flex-wrap items-end gap-3"
              onSubmit={(e) => {
                e.preventDefault();
                if (name && expiresIn) create.mutate();
              }}
            >
              <Field label="New token">
                <Input
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="github-actions"
                  maxLength={100}
                  spellCheck={false}
                  autoComplete="off"
                  required
                />
              </Field>
              <Field label="Expires in (days)">
                <Input
                  value={days}
                  onChange={(e) => setDays(e.target.value)}
                  inputMode="numeric"
                  className="w-24"
                  aria-invalid={!expiresIn}
                  aria-describedby={`${account.id}-days-help`}
                />
              </Field>
              <Button
                type="submit"
                variant="primary"
                disabled={!name || !expiresIn}
                loading={create.isPending}
              >
                Create token
              </Button>
              <span id={`${account.id}-days-help`} className="basis-full text-[13px] text-muted">
                {TOKEN_DAYS.min} to {TOKEN_DAYS.max} days.
              </span>
            </form>
          )}
          {create.isError && <ProblemBanner error={create.error} />}
        </div>
      </DialogContent>
    </Dialog>
  );
}

/** Instance role of a service account: reader or writer (SPECS §23), saved on an explicit click. */
function RoleEditor({ account }: { account: ServiceAccount }) {
  const qc = useQueryClient();
  const [role, setRole] = useState(account.role);
  const save = useMutation({
    mutationFn: () => users.update(account.id, { role }),
    onSettled: () => {
      qc.invalidateQueries({ queryKey: KEY });
      qc.invalidateQueries({ queryKey: ["users"] });
    },
  });
  return (
    <span className="flex flex-wrap items-center gap-2">
      <NativeSelect
        aria-label={`Instance role of ${account.name}`}
        value={role}
        onChange={(e) => setRole(e.target.value as Role)}
      >
        {rolesFor("service", "instance", account.role).map((r) => (
          <option key={r} value={r}>
            {r}
          </option>
        ))}
      </NativeSelect>
      {role !== account.role && (
        <>
          <Button size="sm" variant="primary" loading={save.isPending} onClick={() => save.mutate()}>
            Save role
          </Button>
          <Button size="sm" variant="ghost" onClick={() => setRole(account.role)}>
            Discard
          </Button>
        </>
      )}
      {save.isError && <ProblemBanner error={save.error} />}
    </span>
  );
}

function AccountRow({ account }: { account: ServiceAccount }) {
  const qc = useQueryClient();
  const setDisabled = useMutation({
    mutationFn: (disabled: boolean) => users.update(account.id, { disabled }),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: KEY });
      qc.invalidateQueries({ queryKey: ["users"] });
    },
  });
  return (
    <li className="grid gap-x-6 gap-y-3 py-4 md:grid-cols-[minmax(0,15rem)_minmax(0,1fr)_auto] md:items-center">
      <div className="flex min-w-0 flex-col gap-0.5">
        <span className="flex items-center gap-2 font-medium">
          <Bot size={14} strokeWidth={1.5} className="shrink-0 text-muted" aria-hidden />
          <span className="break-all">{account.name}</span>
          {account.disabled && <Badge glyph="⊘">Disabled</Badge>}
        </span>
        <span className="text-[13px] break-all text-muted">{account.email}</span>
      </div>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <RoleEditor key={account.role} account={account} />
        <span className="text-[13px] text-muted tabular-nums">
          {account.active_tokens} active token{account.active_tokens === 1 ? "" : "s"} · created{" "}
          <RelativeTime value={account.created_at} />
        </span>
      </div>
      <div className="flex flex-wrap gap-2 md:justify-end">
        <TokensDialog account={account} />
        {account.disabled ? (
          <Button
            size="sm"
            variant="ghost"
            loading={setDisabled.isPending}
            onClick={() => setDisabled.mutate(false)}
          >
            Enable
          </Button>
        ) : (
          <ConfirmPopover
            trigger={
              <Button size="sm" variant="ghost">
                Disable…
              </Button>
            }
            question={`Every token of ${account.name} stops working at once (401). Its tokens are kept: enabling it again revives the unexpired ones.`}
            confirmLabel={`Disable ${account.name}`}
            onConfirm={() => setDisabled.mutate(true)}
          />
        )}
      </div>
      {setDisabled.isError && (
        <div className="md:col-span-3">
          <ProblemBanner error={setDisabled.error} />
        </div>
      )}
    </li>
  );
}

export function ServiceAccounts() {
  const { data, isLoading, isError, error, refetch } = useQuery({
    queryKey: KEY,
    queryFn: serviceAccounts.list,
  });
  return (
    <Section
      id="service-accounts"
      title="Service accounts"
      help={
        <>
          Identities for automation (a CI job, a scheduled export), authenticated with expiring API tokens.{" "}
          {SERVICE_ACCOUNT_LIMITS} Grant one a space under Space → Members.
        </>
      }
    >
      {isLoading ? (
        <Skeleton className="h-16 w-full max-w-[960px]" />
      ) : isError && !data ? (
        <QueryError
          error={error}
          title="The service accounts could not be loaded"
          onRetry={() => refetch()}
        />
      ) : (data ?? []).length === 0 ? (
        <div className="max-w-[960px]">
          <EmptyState title="No service account yet">
            Create one for each automation, so its actions are audited under its own name.
          </EmptyState>
        </div>
      ) : (
        <ul className="flex max-w-[960px] flex-col divide-y divide-line border-y border-line">
          {(data ?? []).map((a) => (
            <AccountRow key={a.id} account={a} />
          ))}
        </ul>
      )}
      <div>
        <NewServiceAccountDialog />
      </div>
    </Section>
  );
}
