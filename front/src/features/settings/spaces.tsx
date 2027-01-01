import { useState } from "react";
import { Plus } from "lucide-react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate } from "react-router-dom";
import { spaces as spacesApi, stacks } from "@/api/resources";
import type { Space } from "@/api/types";
import { useSpaces } from "@/app/SpaceContext";
import { slugError } from "@/features/stacks/validation";
import { Button } from "@/ui/Button";
import { Dialog, DialogContent, DialogTrigger } from "@/ui/overlays";
import { Field, Input, Table, Td, Th } from "@/ui/primitives";
import { fieldError, ProblemBanner } from "@/ui/ProblemBanner";
import { Section } from "./Section";

// The instance's spaces (DESIGN §5.10, SPECS §3.0) — instance admin. A space cannot be renamed or
// deleted: the form says so before, not after.

const membersHref = (space: string) => `/settings?section=members&space=${encodeURIComponent(space)}`;

function NewSpaceDialog() {
  const qc = useQueryClient();
  const navigate = useNavigate();
  const [open, setOpen] = useState(false);
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const valid = !!name.trim() && !slugError(name);
  const create = useMutation({
    mutationFn: () => spacesApi.create({ name: name.trim(), description: description.trim() || undefined }),
    onSuccess: (space) => {
      // In the list before the page it opens looks the name up; the refetch then confirms it.
      qc.setQueryData<Space[]>(["spaces"], (old) => (old ? [...old, space] : old));
      qc.invalidateQueries({ queryKey: ["spaces"] });
      setOpen(false);
      navigate(membersHref(space.name));
    },
  });
  return (
    <Dialog
      open={open}
      onOpenChange={(o) => {
        setOpen(o);
        if (!o) {
          setName("");
          setDescription("");
          create.reset();
        }
      }}
    >
      <DialogTrigger asChild>
        <Button variant="secondary" icon={<Plus size={14} strokeWidth={1.75} aria-hidden />}>
          New space
        </Button>
      </DialogTrigger>
      <DialogContent
        title="New space"
        description="You become its admin. Nobody else is a member yet, and it needs a worker pool of its own before its first run."
      >
        <form
          className="flex flex-col gap-3"
          onSubmit={(e) => {
            e.preventDefault();
            if (valid) create.mutate();
          }}
        >
          <Field
            label="Name"
            error={fieldError(create.error, "name") ?? slugError(name) ?? undefined}
            help="Shown in every URL of the space. It cannot be renamed or deleted."
          >
            <Input
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="payments"
              spellCheck={false}
              autoComplete="off"
              required
            />
          </Field>
          <Field label="Description (optional)" error={fieldError(create.error, "description")}>
            <Input value={description} onChange={(e) => setDescription(e.target.value)} />
          </Field>
          {create.isError && <ProblemBanner error={create.error} />}
          <div className="flex justify-end gap-2">
            <Button type="submit" variant="primary" disabled={!valid} loading={create.isPending}>
              Create {name.trim() || "space"}
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}

export function Spaces() {
  const { list } = useSpaces();
  const stackList = useQuery({ queryKey: ["stacks"], queryFn: stacks.list });
  return (
    <Section
      id="spaces"
      title="Spaces"
      help="A space holds its own stacks, environments, variable sets and worker pools, and has its own members."
    >
      <div>
        <NewSpaceDialog />
      </div>
      <Table className="max-w-[960px]">
        <thead>
          <tr>
            <Th>Space</Th>
            <Th>Description</Th>
            <Th>Stacks</Th>
            <Th>
              <span className="sr-only">Actions</span>
            </Th>
          </tr>
        </thead>
        <tbody>
          {list.map((s) => (
            <tr key={s.id}>
              <Td>
                <Link className="cell-link" to={`/s/${encodeURIComponent(s.name)}`}>
                  {s.name}
                </Link>
              </Td>
              <Td className="text-muted">{s.description || "—"}</Td>
              <Td className="tabular-nums">
                {stackList.data ? stackList.data.filter((k) => k.space_id === s.id).length : "—"}
              </Td>
              <Td>
                <Link className="link" to={membersHref(s.name)}>
                  Members<span className="sr-only"> of {s.name}</span>
                </Link>
              </Td>
            </tr>
          ))}
        </tbody>
      </Table>
    </Section>
  );
}
