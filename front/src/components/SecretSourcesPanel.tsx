import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { type NewSecretSource, type SecretProvider, secretSourcesApi } from "@/api/resources";
import { Badge, Button, DeleteButton, ItemTile, Select, TextInput } from "@/components/ui";
import { Field } from "@/ui/primitives";
import { ProblemBanner, QueryError, fieldError } from "@/ui/ProblemBanner";

// Per-provider specifics: the credential's name and the reference (locator) format both differ —
// e.g. Proton Pass uses pass://… while Vault/AWS would use their own. Add an entry per provider.
const PROVIDERS: Record<SecretProvider, { label: string; credential: string; refExample: string }> = {
  proton_pass: {
    label: "Proton Pass",
    credential: "Proton PAT / AI Access Token",
    refExample: "pass://vault/item/field",
  },
};

// Manage the external secret sources of a space (SPECS §15.1). Sources are space-scoped; variables
// in any stack of the space reference them. The bootstrap credential is write-only — never shown.
export function SecretSourcesPanel({ spaceId }: { spaceId: string }) {
  const qc = useQueryClient();
  const key = ["secret-sources", spaceId];
  const query = useQuery({ queryKey: key, queryFn: () => secretSourcesApi.list(spaceId) });
  const { data } = query;
  const [form, setForm] = useState<NewSecretSource>({
    name: "",
    provider: "proton_pass",
    bootstrap_secret: "",
  });

  const create = useMutation({
    mutationFn: () => secretSourcesApi.create(spaceId, form),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: key });
      setForm((f) => ({ ...f, name: "", bootstrap_secret: "" }));
    },
  });
  const remove = useMutation({
    mutationFn: (srcId: string) => secretSourcesApi.remove(spaceId, srcId),
    onSuccess: () => qc.invalidateQueries({ queryKey: key }),
  });
  const [rotatingId, setRotatingId] = useState<string | null>(null);
  const [newSecret, setNewSecret] = useState("");
  const rotate = useMutation({
    mutationFn: (srcId: string) => secretSourcesApi.rotate(spaceId, srcId, newSecret),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: key });
      setRotatingId(null);
      setNewSecret("");
    },
  });

  return (
    <div className="flex flex-col">
      <div className="mb-3 max-w-[72ch] text-[14px] text-muted">
        Inject variable values straight from a secrets manager. A variable points at a source via a
        provider-specific reference (for {PROVIDERS[form.provider].label}:{" "}
        <span className="font-data">{PROVIDERS[form.provider].refExample}</span>); the value is fetched live
        at run time and never stored here.
      </div>

      <div className="flex flex-col gap-2">
        {(data ?? []).map((s) => (
          <ItemTile key={s.id}>
            <div className="flex items-center justify-between gap-3">
              <div className="flex min-w-0 items-center gap-2">
                <span className="text-[14px] font-medium">{s.name}</span>
                <Badge>{PROVIDERS[s.provider]?.label ?? s.provider}</Badge>
              </div>
              <div className="flex shrink-0 items-center gap-2">
                <Button
                  onClick={() => {
                    setRotatingId((cur) => (cur === s.id ? null : s.id));
                    setNewSecret("");
                    rotate.reset();
                  }}
                >
                  Rotate token
                </Button>
                <DeleteButton label={`Delete ${s.name}`} onClick={() => remove.mutate(s.id)} />
              </div>
            </div>
            {rotatingId === s.id && (
              <form
                className="mt-2 flex flex-wrap items-start gap-2 [&>button]:mt-5"
                onSubmit={(e) => {
                  e.preventDefault();
                  rotate.mutate(s.id);
                }}
              >
                <Field
                  label={`New ${PROVIDERS[s.provider]?.credential ?? "token"} (write-only)`}
                  error={fieldError(rotate.error, "bootstrap_secret")}
                >
                  <TextInput
                    type="password"
                    value={newSecret}
                    onChange={(e) => setNewSecret(e.target.value)}
                    required
                  />
                </Field>
                <Button type="submit" variant="accent" disabled={rotate.isPending || !newSecret}>
                  Save
                </Button>
                <Button type="button" onClick={() => setRotatingId(null)}>
                  Cancel
                </Button>
              </form>
            )}
            {rotatingId === s.id && rotate.error != null && (
              <div className="mt-2">
                <ProblemBanner error={rotate.error} title={`The token of ${s.name} was not rotated`} />
              </div>
            )}
          </ItemTile>
        ))}
        {!data && !query.isError && (
          <span role="status" className="text-[13px] text-muted">
            Loading…
          </span>
        )}
        {query.isError && !data && (
          <QueryError
            error={query.error}
            title="The secret sources could not be loaded"
            onRetry={() => void query.refetch()}
          />
        )}
        {remove.error && <ProblemBanner error={remove.error} title="The source was not deleted" />}
        {data && data.length === 0 && <span className="text-[13px] text-muted">No secret source yet.</span>}
      </div>

      <form
        className="mt-3 flex flex-wrap items-start gap-2 [&>button]:mt-5"
        onSubmit={(e) => {
          e.preventDefault();
          create.mutate();
        }}
      >
        <Field label="Name" error={fieldError(create.error, "name")}>
          <TextInput
            value={form.name}
            onChange={(e) => setForm({ ...form, name: e.target.value })}
            required
          />
        </Field>
        <Field label="Provider" error={fieldError(create.error, "provider")}>
          <Select
            value={form.provider}
            onChange={(e) => setForm({ ...form, provider: e.target.value as NewSecretSource["provider"] })}
          >
            {(Object.entries(PROVIDERS) as [SecretProvider, (typeof PROVIDERS)[SecretProvider]][]).map(
              ([value, meta]) => (
                <option key={value} value={value}>
                  {meta.label}
                </option>
              ),
            )}
          </Select>
        </Field>
        <Field label="Bootstrap token (write-only)" error={fieldError(create.error, "bootstrap_secret")}>
          <TextInput
            type="password"
            value={form.bootstrap_secret}
            placeholder={PROVIDERS[form.provider].credential}
            onChange={(e) => setForm({ ...form, bootstrap_secret: e.target.value })}
            required
          />
        </Field>
        <Button type="submit" variant="accent" disabled={create.isPending}>
          Add source
        </Button>
      </form>

      {create.error && (
        <div className="mt-2">
          <ProblemBanner error={create.error} title="The source was not added" />
        </div>
      )}
    </div>
  );
}
