import type { ReactNode } from "react";
import { Plus } from "lucide-react";
import type { CloudProfile } from "@/api/resources";
import { Button } from "@/ui/Button";
import { Field, Input, Table, Td, Th } from "@/ui/primitives";
import { MAX_PROFILES, sortedProfiles, type FormErrors, type ProfileRow } from "./cloudIntegrationModel";

// Named AWS profiles (SPECS §10.6), as an editable table and as a read-only one: the same for a
// space (Settings → AWS profiles) and for an environment's cloud integration (DESIGN §5.8, §5.10).

function FieldError({ id, message }: { id: string; message?: string }) {
  return message ? (
    <span id={id} className="text-[13px] text-st-failed">
      {message}
    </span>
  ) : null;
}

/** An input with its error underneath, shown once the field was edited or left. */
export function Checked({
  name,
  label,
  value,
  errors,
  touched,
  onTouch,
  onChange,
  help,
  hideLabel,
  type,
}: {
  name: string;
  label: string;
  value: string;
  errors: FormErrors;
  touched: Set<string>;
  onTouch: (name: string) => void;
  onChange: (v: string) => void;
  help?: ReactNode;
  hideLabel?: boolean;
  type?: string;
}) {
  const error = touched.has(name) || value.trim() ? errors[name] : undefined;
  const errorId = `${name}-error`;
  const input = (
    <Input
      type={type}
      aria-label={hideLabel ? label : undefined}
      aria-invalid={error ? true : undefined}
      aria-describedby={error ? errorId : undefined}
      value={value}
      spellCheck={false}
      autoComplete="off"
      onChange={(e) => {
        onTouch(name);
        onChange(e.target.value);
      }}
      onBlur={() => onTouch(name)}
      className="w-full"
    />
  );
  return hideLabel ? (
    <div className="flex min-w-40 flex-col gap-1">
      {input}
      <FieldError id={errorId} message={error} />
    </div>
  ) : (
    <div className="flex flex-col gap-1">
      <Field label={label} help={help}>
        {input}
      </Field>
      <FieldError id={errorId} message={error} />
    </div>
  );
}

/** One row per profile; the caller holds the rows, their errors and which fields were touched. */
export function ProfileRowsEditor({
  rows,
  total = rows.length,
  errors,
  touched,
  onTouch,
  onChange,
  onAdd,
  onRemove,
  note,
}: {
  rows: ProfileRow[];
  /** Every profile of the set, when `rows` leaves some out: what the limit counts. */
  total?: number;
  errors: FormErrors;
  touched: Set<string>;
  onTouch: (name: string) => void;
  onChange: (id: number, patch: Partial<ProfileRow>) => void;
  onAdd: () => void;
  onRemove: (id: number) => void;
  /** Shown under the row's name. */
  note?: (row: ProfileRow) => ReactNode;
}) {
  const cell = (r: ProfileRow, field: keyof Omit<ProfileRow, "id">, label: string) => (
    <Checked
      name={`row:${r.id}:${field}`}
      label={label}
      value={r[field]}
      errors={errors}
      touched={touched}
      onTouch={onTouch}
      onChange={(v) => onChange(r.id, { [field]: v })}
      hideLabel
    />
  );
  return (
    <>
      {rows.length > 0 && (
        <div className="overflow-x-auto">
          <Table className="text-[13px]">
            <thead>
              <tr>
                <Th className="w-[19%]">Name</Th>
                <Th>Role ARNs</Th>
                <Th className="w-[13%]">Region</Th>
                <Th className="w-px">
                  <span className="sr-only">Remove</span>
                </Th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r, i) => {
                const label = `Profile ${r.name.trim() || i + 1}`;
                return (
                  <tr key={r.id} className="align-top">
                    <Td className="align-top">
                      {cell(r, "name", `${label} name`)}
                      {note?.(r)}
                    </Td>
                    {/* Stacked: side by side, the fields cut the ARNs before the role's name. */}
                    <Td className="align-top">
                      <div className="grid min-w-[420px] grid-cols-[max-content_1fr] items-baseline gap-x-3 gap-y-2">
                        <span className="text-muted">Plan</span>
                        {cell(r, "plan_role_arn", `${label} plan role ARN`)}
                        <span className="text-muted">Apply</span>
                        {cell(r, "apply_role_arn", `${label} apply role ARN`)}
                      </div>
                    </Td>
                    <Td className="align-top">{cell(r, "region", `${label} region`)}</Td>
                    <Td className="align-top">
                      <Button size="sm" variant="ghost" onClick={() => onRemove(r.id)}>
                        Remove <span className="sr-only">{label}</span>
                      </Button>
                    </Td>
                  </tr>
                );
              })}
            </tbody>
          </Table>
        </div>
      )}
      <div className="flex flex-wrap items-center gap-2">
        <Button
          size="sm"
          disabled={total >= MAX_PROFILES}
          icon={<Plus size={13} strokeWidth={1.75} aria-hidden />}
          onClick={onAdd}
        >
          Add profile
        </Button>
        {total >= MAX_PROFILES && (
          <span className="text-[13px] text-muted">At most {MAX_PROFILES} profiles.</span>
        )}
      </div>
    </>
  );
}

export function ProfilesTable({
  profiles,
  note,
}: {
  profiles: Record<string, CloudProfile>;
  /** Shown next to the name. */
  note?: (name: string) => ReactNode;
}) {
  return (
    <div className="overflow-x-auto">
      <Table className="text-[13px]">
        <thead>
          <tr>
            <Th>Profile</Th>
            <Th>Plan role</Th>
            <Th>Apply role</Th>
            <Th>Region</Th>
          </tr>
        </thead>
        <tbody>
          {sortedProfiles(profiles).map(([name, p]) => (
            <tr key={name}>
              <Td className="font-data whitespace-nowrap">
                {name}
                {note?.(name)}
              </Td>
              <Td className="font-data break-all">{p.plan_role_arn}</Td>
              <Td className="font-data break-all">{p.apply_role_arn}</Td>
              <Td className="font-data whitespace-nowrap">{p.region ?? "—"}</Td>
            </tr>
          ))}
        </tbody>
      </Table>
    </div>
  );
}
