import { useId, useState, type ChangeEvent, type ReactNode } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { pools } from "@/api/resources";
import type { WakeupProbe, WorkerPool } from "@/api/types";
import { Button } from "@/ui/Button";
import { Badge, Banner, Field, Input } from "@/ui/primitives";
import { ProblemBanner } from "@/ui/ProblemBanner";
import {
  MAX_LAUNCHES_MAX,
  MAX_LAUNCHES_MIN,
  TOOLS,
  launchFormFrom,
  serverFieldErrors,
  updatePayload,
  validateLaunchForm,
  type FormErrors,
  type LaunchForm,
} from "./poolLaunchModel";

// A pool's launch configuration (DESIGN §5.9, SPECS §7.6): how its workers start — run by the
// operator (manual), or one disposable worker per job asked of the pool's launcher (on demand).
// The wake-up key is write-only: a stored key is shown as "set", never as a value.

function FieldError({ id, message }: { id: string; message?: string }) {
  return message ? (
    <span id={id} className="text-[12px] text-st-failed">
      {message}
    </span>
  ) : null;
}

function Checked({
  name,
  label,
  help,
  errors,
  shown,
  children,
}: {
  name: string;
  label: string;
  help?: ReactNode;
  errors: FormErrors;
  /** Whether this field's error is shown yet (edited, left, or a save was attempted). */
  shown: boolean;
  children: (a11y: { "aria-invalid"?: true; "aria-describedby"?: string }) => ReactNode;
}) {
  const uid = useId();
  const error = shown ? errors[name] : undefined;
  const errorId = `${uid}-error`;
  return (
    <div className="flex flex-col gap-1">
      <Field label={label} help={help}>
        {children(error ? { "aria-invalid": true, "aria-describedby": errorId } : {})}
      </Field>
      <FieldError id={errorId} message={error} />
    </div>
  );
}

export function LaunchFields({
  form,
  onChange,
  errors,
  touched,
  onTouch,
  keySet,
  production,
}: {
  form: LaunchForm;
  onChange: (patch: Partial<LaunchForm>) => void;
  errors: FormErrors;
  /** Field names whose error is shown; `*` shows every one. */
  touched: Set<string>;
  onTouch: (name: string) => void;
  /** Whether the saved pool holds a key (false for a new pool). */
  keySet: boolean;
  /** The API runs in production: the wake-up URL must be https. */
  production: boolean;
}) {
  const uid = useId();
  const shown = (name: string) => touched.has("*") || touched.has(name);
  const onDemand = form.mode === "on_demand";
  const text = (name: string, value: string, set: (v: string) => void) => ({
    value,
    spellCheck: false,
    autoComplete: "off",
    className: "w-full",
    onChange: (e: ChangeEvent<HTMLInputElement>) => set(e.target.value),
    onBlur: () => onTouch(name),
  });

  return (
    <fieldset className="flex flex-col gap-3">
      <legend className="eyebrow mb-1 text-muted">Launch</legend>
      <div role="radiogroup" aria-label="Launch mode" className="flex flex-col gap-2">
        {(
          [
            ["manual", "Manual", "You run the pool's agents yourself, with the pool token."],
            [
              "on_demand",
              "On demand",
              "Stackd asks the pool's launcher for one disposable worker per job, when a run needs one.",
            ],
          ] as const
        ).map(([mode, label, help]) => (
          <label key={mode} className="flex items-start gap-2 text-ui">
            <input
              type="radio"
              name={`${uid}-mode`}
              className="mt-0.5 size-4 accent-ring"
              checked={form.mode === mode}
              onChange={() => onChange({ mode })}
            />
            <span className="flex flex-col">
              <span>{label}</span>
              <span className="text-[12px] text-muted">{help}</span>
            </span>
          </label>
        ))}
      </div>

      {onDemand ? (
        <div className="flex flex-col gap-3 rounded-base border border-line p-3">
          <Checked
            name="wakeup_url"
            label="Wake-up URL"
            help={
              <>
                The launcher&apos;s base URL: Stackd sends{" "}
                <span className="font-data">POST …/launches/{"{id}"}</span> and the test{" "}
                <span className="font-data">GET …/probe</span>.{" "}
                {production ? "https: this API runs in production" : "https in production"}; no query string.
              </>
            }
            errors={errors}
            shown={shown("wakeup_url")}
          >
            {(a11y) => (
              <Input
                {...a11y}
                {...text("wakeup_url", form.wakeupUrl, (v) => onChange({ wakeupUrl: v }))}
                type="url"
                placeholder="https://abc123.execute-api.eu-west-1.amazonaws.com/prod"
              />
            )}
          </Checked>
          <KeyField
            form={form}
            onChange={onChange}
            errors={errors}
            shown={shown}
            onTouch={onTouch}
            keySet={keySet}
          />
          <Checked
            name="max_launches"
            label="Max launches"
            help="Launches under way at once for this pool; past it, runs wait."
            errors={errors}
            shown={shown("max_launches")}
          >
            {(a11y) => (
              <Input
                {...a11y}
                {...text("max_launches", form.maxLaunches, (v) => onChange({ maxLaunches: v }))}
                type="number"
                min={MAX_LAUNCHES_MIN}
                max={MAX_LAUNCHES_MAX}
                className="w-28"
              />
            )}
          </Checked>
          <div className="flex flex-col gap-2">
            <span className="text-[12px] text-muted">
              Tool versions a launched worker has — exact releases, comma-separated. A run goes to the pool
              only when its stack&apos;s version is listed.
            </span>
            <div className="grid gap-3 md:grid-cols-2">
              {TOOLS.map(({ tool, label }) => (
                <Checked
                  key={tool}
                  name={`tools.${tool}`}
                  label={`${label} versions`}
                  errors={errors}
                  shown={shown(`tools.${tool}`) || shown("tools")}
                >
                  {(a11y) => (
                    <Input
                      {...a11y}
                      {...text(`tools.${tool}`, form.versions[tool], (v) =>
                        onChange({ versions: { ...form.versions, [tool]: v } }),
                      )}
                      placeholder={tool === "opentofu" ? "1.12.2" : "1.9.8"}
                    />
                  )}
                </Checked>
              ))}
            </div>
            <FieldError id={`${uid}-tools`} message={shown("tools") ? errors.tools : undefined} />
          </div>
        </div>
      ) : (
        keySet && (
          <div className="flex flex-wrap items-center gap-2 text-[12px] text-muted">
            {form.keyAction === "clear" ? (
              <>
                <span>The stored wake-up key will be removed on save.</span>
                <Button size="sm" variant="ghost" onClick={() => onChange({ keyAction: "keep", key: "" })}>
                  Keep the key
                </Button>
              </>
            ) : (
              <>
                <span>
                  The launch settings are kept for a switch back to on demand, the wake-up key included.
                </span>
                <Button size="sm" variant="ghost" onClick={() => onChange({ keyAction: "clear", key: "" })}>
                  Remove the stored key
                </Button>
              </>
            )}
          </div>
        )
      )}
    </fieldset>
  );
}

function KeyField({
  form,
  onChange,
  errors,
  shown,
  onTouch,
  keySet,
}: {
  form: LaunchForm;
  onChange: (patch: Partial<LaunchForm>) => void;
  errors: FormErrors;
  shown: (name: string) => boolean;
  onTouch: (name: string) => void;
  keySet: boolean;
}) {
  if (keySet && form.keyAction !== "set")
    return (
      <div className="flex flex-col gap-1">
        <span className="eyebrow text-muted">Wake-up API key</span>
        <div className="flex flex-wrap items-center gap-2">
          <Badge glyph="●">{form.keyAction === "clear" ? "removed on save" : "set"}</Badge>
          <span className="text-[12px] text-muted">Write-only: a stored key is never shown.</span>
          <Button size="sm" onClick={() => onChange({ keyAction: "set", key: "" })}>
            Replace key
          </Button>
        </div>
        <FieldError
          id="wakeup_api_key-error"
          message={shown("wakeup_api_key") ? errors.wakeup_api_key : undefined}
        />
      </div>
    );
  return (
    <div className="flex flex-col gap-1">
      <Checked
        name="wakeup_api_key"
        label={keySet ? "New wake-up API key" : "Wake-up API key"}
        help="Sent as x-api-key with every wake-up. Write-only: it is never shown again."
        errors={errors}
        shown={shown("wakeup_api_key")}
      >
        {(a11y) => (
          <Input
            {...a11y}
            type="password"
            autoComplete="new-password"
            spellCheck={false}
            value={form.key}
            onChange={(e) => onChange({ key: e.target.value })}
            onBlur={() => onTouch("wakeup_api_key")}
            className="w-full"
          />
        )}
      </Checked>
      {keySet && (
        <div>
          <Button size="sm" variant="ghost" onClick={() => onChange({ keyAction: "keep", key: "" })}>
            Keep the current key
          </Button>
        </div>
      )}
    </div>
  );
}

export function ProbeResult({ result }: { result: WakeupProbe }) {
  const status = result.status !== null ? `HTTP ${result.status}` : "no answer";
  return result.ok ? (
    <Banner
      tone="info"
      role="status"
      inline
      title={`✓ The launcher answered (${status}) and accepted the key.`}
    >
      It started nothing.
    </Banner>
  ) : (
    <Banner tone="failed" role="status" inline title={`The wake-up test failed (${status}).`}>
      {result.error && <span className="font-data break-all">{result.error}</span>}
    </Banner>
  );
}

/**
 * A refused save: the API's field errors are shown under their fields (`withServerErrors`), so the
 * banner only points at them — unless some error has no launch field to go under.
 */
export function SaveError({ error, title }: { error: unknown; title: string }) {
  if (!error) return null;
  if (serverFieldErrors(error).rest) return <ProblemBanner error={error} title={title} />;
  return (
    <p role="alert" className="text-[12px] text-st-failed">
      <span aria-hidden>✕ </span>
      {title}: see the fields marked above.
    </p>
  );
}

/** The client-side errors, plus the API's field errors of the last refused save, shown at once. */
export function withServerErrors(
  client: FormErrors,
  touched: Set<string>,
  saveError: unknown,
): { errors: FormErrors; touched: Set<string> } {
  const server = serverFieldErrors(saveError).fields;
  if (!Object.keys(server).length) return { errors: client, touched };
  return { errors: { ...server, ...client }, touched: new Set([...touched, ...Object.keys(server)]) };
}

/** The launch settings of an existing pool (admin): edit, save, then test the saved wake-up. */
export function PoolLaunchEditor({ pool, production }: { pool: WorkerPool; production: boolean }) {
  const qc = useQueryClient();
  const [form, setForm] = useState<LaunchForm>(() => launchFormFrom(pool));
  const [touched, setTouched] = useState<Set<string>>(() => new Set());
  const touch = (name: string) => setTouched((t) => (t.has(name) ? t : new Set(t).add(name)));
  const change = (patch: Partial<LaunchForm>) => setForm((f) => ({ ...f, ...patch }));
  const clientErrors = validateLaunchForm(form, { keySet: pool.wakeup_api_key_set, production });
  const invalid = Object.keys(clientErrors).length;
  const payload = updatePayload(form, pool);
  const dirty = Object.keys(payload).length > 0;

  const probe = useMutation({ mutationFn: () => pools.probe(pool.id) });
  const save = useMutation({
    mutationFn: () => pools.update(pool.id, payload),
    onSuccess: (saved) => {
      setForm(launchFormFrom(saved));
      setTouched(new Set());
      probe.reset();
      qc.setQueryData<WorkerPool[]>(["worker-pools"], (list) =>
        list?.map((p) => (p.id === saved.id ? saved : p)),
      );
    },
  });

  // The probe calls the saved URL with the saved key: an unsaved change to either is not tested.
  const probeBlocked =
    !pool.wakeup_url || !pool.wakeup_api_key_set
      ? "Save a wake-up URL and key first."
      : "wakeup_url" in payload || "wakeup_api_key" in payload
        ? "Save first: the test uses the saved URL and key."
        : null;
  const shown = withServerErrors(clientErrors, touched, save.error);

  return (
    <form
      noValidate
      className="flex flex-col gap-4"
      onSubmit={(e) => {
        e.preventDefault();
        if (invalid) setTouched(new Set(["*"]));
        else save.mutate();
      }}
    >
      <LaunchFields
        form={form}
        onChange={(p) => {
          change(p);
          save.reset();
        }}
        errors={shown.errors}
        touched={shown.touched}
        onTouch={touch}
        keySet={pool.wakeup_api_key_set}
        production={production}
      />
      <div className="flex flex-wrap items-center gap-2">
        <Button type="submit" variant="primary" loading={save.isPending} disabled={!dirty}>
          Save
        </Button>
        <Button
          loading={probe.isPending}
          disabled={!!probeBlocked}
          title={probeBlocked ?? undefined}
          onClick={() => probe.mutate()}
        >
          Test wake-up
        </Button>
        {save.isSuccess && !dirty && (
          <span role="status" className="text-[12px] text-muted">
            Saved.
          </span>
        )}
      </div>
      {probeBlocked && <p className="text-[12px] text-muted">{probeBlocked}</p>}
      {touched.has("*") && invalid > 0 && (
        <p className="text-[12px] text-muted">
          Save is blocked: {invalid} {invalid === 1 ? "field" : "fields"} to fill in or fix.
        </p>
      )}
      <SaveError error={save.error} title="The API refused the launch settings" />
      {probe.data && <ProbeResult result={probe.data} />}
      {probe.error && <ProblemBanner error={probe.error} title="The wake-up test could not run" />}
    </form>
  );
}
