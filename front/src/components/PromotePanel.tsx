import { useState } from "react";
import { useMutation } from "@tanstack/react-query";
import { useNavigate } from "react-router-dom";
import { runs } from "@/api/resources";
import { Button, Field, Select } from "@/components/ui";

// Promote the commit currently applied on a sibling environment of the same stack to this one.
export function PromotePanel({
  envId,
  siblings,
}: {
  envId: string;
  siblings: { id: string; name: string }[];
}) {
  const navigate = useNavigate();
  const [picked, setFrom] = useState("");
  // Default to the first sibling until the user picks one (derived, so late-arriving siblings work).
  const from = picked || siblings[0]?.id || "";

  const promote = useMutation({
    mutationFn: () => runs.promote(envId, from),
    onSuccess: (r) => navigate(`/runs/${r.id}`),
  });

  if (siblings.length === 0) {
    return (
      <p className="text-[14px] text-muted">
        No sibling environment to promote from — add another environment to this stack.
      </p>
    );
  }

  return (
    <div className="flex flex-col gap-3">
      <p className="text-[14px] text-muted">
        The exact commit currently applied on the chosen environment is planned here. The apply is gated as
        usual (tier + four-eyes) at confirmation.
      </p>
      <form
        className="flex flex-wrap items-end gap-3"
        onSubmit={(e) => {
          e.preventDefault();
          promote.mutate();
        }}
      >
        <Field label="From environment">
          <Select value={from} onChange={(e) => setFrom(e.target.value)}>
            {siblings.map((s) => (
              <option key={s.id} value={s.id}>
                {s.name}
              </option>
            ))}
          </Select>
        </Field>
        <Button type="submit" variant="accent" disabled={promote.isPending || !from}>
          Promote here
        </Button>
      </form>
      {promote.isError && (
        <div className="text-[14px] text-st-failed">{(promote.error as Error).message}</div>
      )}
    </div>
  );
}
