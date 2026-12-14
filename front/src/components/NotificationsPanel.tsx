import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { MessageSquare, Webhook } from "lucide-react";
import {
  notificationsApi,
  type HookScope,
  type NotificationKind,
  type NotificationState,
} from "@/api/resources";
import { Badge, Button, Checkbox, DeleteButton, ItemTile, Select, TextInput } from "@/components/ui";
import { Field } from "@/ui/primitives";
import { ProblemBanner, QueryError, fieldError, problemText } from "@/ui/ProblemBanner";

const STATES: NotificationState[] = ["unconfirmed", "finished", "failed"];

// Each fire-on state pairs a token color with its label (color is never the only signal).
const STATE_COLOR: Record<NotificationState, string> = {
  unconfirmed: "var(--color-state-decision)",
  finished: "var(--color-state-finished)",
  failed: "var(--color-state-failed)",
};

/** The API only delivers over https (and refuses private addresses): say so before it refuses. */
export function urlProblem(url: string): string | undefined {
  const v = url.trim();
  if (!v) return undefined;
  if (!/^https:\/\//i.test(v)) return "The URL must start with https:// — Stackd only delivers over HTTPS.";
  return undefined;
}

export function NotificationsPanel({ scope, id }: { scope: HookScope; id: string }) {
  const qc = useQueryClient();
  const key = ["notifications", scope, id];
  const query = useQuery({ queryKey: key, queryFn: () => notificationsApi.list(scope, id) });
  const { data } = query;
  const [form, setForm] = useState({
    name: "",
    kind: "slack" as NotificationKind,
    url: "",
    on_states: ["unconfirmed", "failed"] as NotificationState[],
  });

  const create = useMutation({
    mutationFn: () => notificationsApi.create(scope, id, form),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: key });
      setForm({ ...form, name: "", url: "" });
    },
  });
  const toggle = useMutation({
    mutationFn: (t: { id: string; enabled: boolean }) =>
      notificationsApi.update(scope, id, t.id, { enabled: !t.enabled }),
    onSuccess: () => qc.invalidateQueries({ queryKey: key }),
  });
  const remove = useMutation({
    mutationFn: (targetId: string) => notificationsApi.remove(scope, id, targetId),
    onSuccess: () => qc.invalidateQueries({ queryKey: key }),
  });
  const [tested, setTested] = useState<Record<string, { ok: true } | { ok: false; why: string }>>({});
  const sendTest = useMutation({
    mutationFn: (targetId: string) => notificationsApi.test(scope, id, targetId),
    onSuccess: (_r, targetId) => setTested((m) => ({ ...m, [targetId]: { ok: true } })),
    onError: (e, targetId) => setTested((m) => ({ ...m, [targetId]: { ok: false, why: problemText(e) } })),
  });
  const typedUrl = urlProblem(form.url);

  const flipState = (s: NotificationState) =>
    setForm((f) => ({
      ...f,
      on_states: f.on_states.includes(s) ? f.on_states.filter((x) => x !== s) : [...f.on_states, s],
    }));

  return (
    <div className="flex flex-col">
      <div className="mb-3 max-w-[72ch] text-[14px] text-muted">
        Outbound webhooks fired on run events — close the approval loop without watching the UI. Stackd posts
        to <span className="font-data">https://</span> URLs only, and refuses private or internal addresses.
      </div>
      {query.isError && !data && (
        <QueryError
          error={query.error}
          title="The notification targets could not be loaded"
          onRetry={() => void query.refetch()}
        />
      )}
      <div className="flex flex-col gap-2">
        {(data ?? []).map((t) => (
          <ItemTile key={t.id} dimmed={!t.enabled}>
            <div className="flex items-start justify-between gap-3">
              <div className="flex min-w-0 flex-wrap items-center gap-2">
                <span aria-hidden className="font-data text-[13px] text-muted">
                  {t.enabled ? "●" : "○"}
                </span>
                <span className="text-[14px] font-medium">{t.name}</span>
                <Badge icon={t.kind === "slack" ? MessageSquare : Webhook}>{t.kind}</Badge>
                <span className="text-[13px] text-muted">{t.enabled ? "Enabled" : "Disabled"}</span>
              </div>
              <div className="flex shrink-0 items-center gap-2">
                {tested[t.id]?.ok === true && (
                  <span role="status" className="text-[13px] text-st-finished">
                    Sent ✓
                  </span>
                )}
                <Button
                  onClick={() => sendTest.mutate(t.id)}
                  disabled={sendTest.isPending}
                  aria-label={`Send a test to ${t.name}`}
                >
                  Send a test
                </Button>
                <Button onClick={() => toggle.mutate({ id: t.id, enabled: t.enabled })}>
                  {t.enabled ? "Disable" : "Enable"}
                </Button>
                <DeleteButton label="Delete notification target" onClick={() => remove.mutate(t.id)} />
              </div>
            </div>
            <div className="mt-2 flex flex-wrap items-center gap-2">
              <span className="text-[13px] text-muted">Fires on</span>
              {t.on_states.map((s) => (
                <Badge key={s} color={STATE_COLOR[s]}>
                  {s}
                </Badge>
              ))}
            </div>
            <div className="font-data mt-1 truncate text-[12px] text-muted" title={t.url}>
              {t.url}
            </div>
            {(() => {
              const r = tested[t.id];
              return r && !r.ok ? (
                <p role="alert" className="mt-1 text-[13px] text-st-failed">
                  ✕ The test did not arrive: {r.why}
                </p>
              ) : null;
            })()}
          </ItemTile>
        ))}
        {toggle.error && <ProblemBanner error={toggle.error} title="The target was not changed" />}
        {remove.error && <ProblemBanner error={remove.error} title="The target was not deleted" />}
        {data && data.length === 0 && (
          <span className="text-[14px] text-muted">No notification targets.</span>
        )}
      </div>
      <form
        className="mt-3 flex flex-wrap items-start gap-2 [&>button]:mt-5"
        onSubmit={(e) => {
          e.preventDefault();
          if (!typedUrl) create.mutate();
        }}
      >
        <Field label="Name" error={fieldError(create.error, "name")}>
          <TextInput
            value={form.name}
            onChange={(e) => setForm({ ...form, name: e.target.value })}
            required
          />
        </Field>
        <Field label="Kind" error={fieldError(create.error, "kind")}>
          <Select
            value={form.kind}
            onChange={(e) => setForm({ ...form, kind: e.target.value as NotificationKind })}
          >
            <option value="slack">slack</option>
            <option value="webhook">webhook</option>
          </Select>
        </Field>
        <Field label="Webhook URL" error={typedUrl ?? fieldError(create.error, "url")}>
          <TextInput
            type="url"
            inputMode="url"
            placeholder={form.kind === "slack" ? "https://hooks.slack.com/services/…" : "https://…"}
            spellCheck={false}
            autoComplete="off"
            value={form.url}
            onChange={(e) => setForm({ ...form, url: e.target.value })}
            required
          />
        </Field>
        <fieldset className="flex flex-col gap-1">
          <legend className="eyebrow mb-1 text-muted">On states</legend>
          <div className="flex items-center gap-3 pb-1">
            {STATES.map((s) => (
              <Checkbox
                key={s}
                checked={form.on_states.includes(s)}
                onChange={() => flipState(s)}
                label={s}
              />
            ))}
          </div>
          {fieldError(create.error, "on_states") && (
            <span className="text-[13px] text-st-failed">✕ {fieldError(create.error, "on_states")}</span>
          )}
        </fieldset>
        <Button type="submit" disabled={create.isPending || form.on_states.length === 0 || !!typedUrl}>
          Add target
        </Button>
      </form>
      {create.error && <ProblemBanner error={create.error} title="The target was not added" />}
    </div>
  );
}
