import { afterEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router-dom";
import { stacks } from "@/api/resources";
import type { Stack } from "@/api/types";
import { TooltipProvider } from "@/ui/overlays";
import { NewStackDialog } from "./NewStackDialog";

afterEach(() => vi.restoreAllMocks());

function setup() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={qc}>
      <TooltipProvider>
        <MemoryRouter>
          <NewStackDialog spaceId="sp1" spaceName="demo" />
        </MemoryRouter>
      </TooltipProvider>
    </QueryClientProvider>,
  );
  fireEvent.click(screen.getByRole("button", { name: "New stack" }));
}

describe("NewStackDialog", () => {
  it("refuses a name that is not a slug before creating anything", () => {
    const create = vi.spyOn(stacks, "create");
    setup();
    fireEvent.change(screen.getByLabelText(/^Name/), { target: { value: "My Stack" } });
    fireEvent.change(screen.getByLabelText(/^Repository URL/), { target: { value: "https://h/o/r.git" } });
    fireEvent.click(screen.getByRole("button", { name: "Create and check the repository" }));
    expect(screen.getByText(/No spaces/)).toBeInTheDocument();
    expect(create).not.toHaveBeenCalled();
  });

  it("after a failed repository check, offers to edit the stack or delete it", async () => {
    const s = { id: "s1", name: "net", repo_url: "https://h/o/r.git" } as Stack;
    vi.spyOn(stacks, "create").mockResolvedValue(s);
    const check = vi
      .spyOn(stacks, "checkRepo")
      .mockResolvedValueOnce({ ok: false, branches: [], detail: "not found." })
      .mockResolvedValueOnce({ ok: true, branches: ["main"], detail: null });
    const update = vi.spyOn(stacks, "update").mockResolvedValue({ ...s, repo_url: "https://h/o/infra.git" });
    const remove = vi.spyOn(stacks, "remove").mockResolvedValue(undefined);
    setup();
    fireEvent.change(screen.getByLabelText(/^Name/), { target: { value: "net" } });
    fireEvent.change(screen.getByLabelText(/^Repository URL/), { target: { value: "https://h/o/r.git" } });
    fireEvent.click(screen.getByRole("button", { name: "Create and check the repository" }));
    expect(await screen.findByText("The repository could not be reached")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Delete this stack" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Edit the repository" }));
    fireEvent.change(screen.getByLabelText(/^Repository URL/), {
      target: { value: "https://h/o/infra.git" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Save and check again" }));
    expect(await screen.findByText("Repository reachable")).toBeInTheDocument();
    expect(update).toHaveBeenCalledWith("s1", expect.objectContaining({ repo_url: "https://h/o/infra.git" }));
    expect(check).toHaveBeenCalledTimes(2);
    expect(remove).not.toHaveBeenCalled();
  });

  it("deletes the half-created stack and returns to the form", async () => {
    vi.spyOn(stacks, "create").mockResolvedValue({ id: "s1", name: "net" } as Stack);
    vi.spyOn(stacks, "checkRepo").mockResolvedValue({ ok: false, branches: [], detail: "nope." });
    const remove = vi.spyOn(stacks, "remove").mockResolvedValue(undefined);
    setup();
    fireEvent.change(screen.getByLabelText(/^Name/), { target: { value: "net" } });
    fireEvent.change(screen.getByLabelText(/^Repository URL/), { target: { value: "https://h/o/r.git" } });
    fireEvent.click(screen.getByRole("button", { name: "Create and check the repository" }));
    fireEvent.click(await screen.findByRole("button", { name: "Delete this stack" }));
    await waitFor(() => expect(remove).toHaveBeenCalledWith("s1"));
    expect(
      await screen.findByRole("button", { name: "Create and check the repository" }),
    ).toBeInTheDocument();
    expect(screen.getByLabelText(/^Name/)).toHaveValue("net");
  });
});
