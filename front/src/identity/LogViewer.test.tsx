import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import Anser from "anser";
import { VirtuosoMockContext } from "react-virtuoso";
import type { LogChunk } from "@/api/types";
import { mergeChunks } from "@/lib/logModel";
import { LogViewer } from "./LogViewer";

const ESC = String.fromCharCode(27);
const chunk = (seq: number, n: number): LogChunk => ({
  phase: "applying",
  seq,
  section: null,
  lines: Array.from({ length: n }, (_, i) => ({
    t: "20:00:00",
    msg: `${ESC}[1maws_subnet.private[${seq * n + i}]${ESC}[0m: Creating...`,
  })),
});

describe("LogViewer — search", () => {
  it("strips ANSI once per line, not again on each appended chunk", () => {
    const strip = vi.spyOn(Anser, "ansiToText");
    let chunks = mergeChunks([], [chunk(0, 50)]);
    const view = render(<LogViewer chunks={chunks} live className="h-[400px]" />);
    fireEvent.change(screen.getByPlaceholderText(/search logs/i), { target: { value: "creating" } });
    expect(screen.getByText("1/50")).toBeInTheDocument();
    const afterFirstSearch = strip.mock.calls.length;
    expect(afterFirstSearch).toBeGreaterThanOrEqual(50);

    chunks = mergeChunks(chunks, [chunk(1, 50)]);
    view.rerender(<LogViewer chunks={chunks} live className="h-[400px]" />);
    expect(screen.getByText("1/100")).toBeInTheDocument();
    // Only the 50 new lines were stripped.
    expect(strip.mock.calls.length - afterFirstSearch).toBe(50);
    strip.mockRestore();
  });
});

describe("LogViewer — shortcuts", () => {
  it("does not swallow viewer keys typed in a field rendered inside it (inline comments)", () => {
    render(
      <VirtuosoMockContext.Provider value={{ viewportHeight: 400, itemHeight: 20 }}>
        <LogViewer
          chunks={mergeChunks([], [chunk(0, 1)])}
          live={false}
          className="h-[400px]"
          renderAfterLine={() => <textarea aria-label="Comment" />}
        />
      </VirtuosoMockContext.Provider>,
    );
    const ta = screen.getByLabelText("Comment");
    for (const key of ["e", "f", "t", "w", "n", "N", "/"]) {
      expect(fireEvent.keyDown(ta, { key })).toBe(true); // true = not default-prevented
    }
    expect(screen.getByRole("region", { name: "Run logs" })).not.toHaveClass("fixed");
  });
});

describe("LogViewer — search and jumps", () => {
  const plain = (n: number): LogChunk[] => [
    {
      phase: "planning",
      seq: 0,
      section: null,
      lines: Array.from({ length: n }, (_, i) => ({ t: "20:00:00", msg: `line ${i} owner tag` })),
    },
  ];
  const viewer = (props: Partial<Parameters<typeof LogViewer>[0]> = {}) => (
    <VirtuosoMockContext.Provider value={{ viewportHeight: 400, itemHeight: 20 }}>
      <LogViewer chunks={plain(3)} live={false} className="h-[400px]" {...props} />
    </VirtuosoMockContext.Provider>
  );

  it("highlights the matched term, not the whole line", () => {
    render(viewer());
    fireEvent.change(screen.getByPlaceholderText(/search logs/i), { target: { value: "OWNER" } });
    const marks = document.querySelectorAll("mark");
    expect(marks.length).toBe(3);
    expect(marks[0].textContent).toBe("owner");
    expect(document.querySelector(".underline")).toBeNull();
  });

  it("offers the failing hook as the jump target when no line reads Error:", () => {
    render(viewer({ errorLine: "planning.2" }));
    expect(screen.getByRole("button", { name: /Failing hook/ })).toBeInTheDocument();
  });

  it("follows a new ?line= while mounted, and scrolls the page to it when asked", () => {
    const scroll = vi.fn();
    Element.prototype.scrollIntoView = scroll;
    const { rerender } = render(viewer({ initialLine: null }));
    rerender(viewer({ initialLine: "planning.3", revealPage: true }));
    expect(document.getElementById("L-planning.3")?.firstElementChild?.className).toContain("outline");
    expect(scroll).toHaveBeenCalledWith({ block: "nearest" });
  });

  it("does not scroll the page for the automatic first error of a failed run", () => {
    const scroll = vi.fn();
    Element.prototype.scrollIntoView = scroll;
    const { rerender } = render(viewer({ initialLine: null }));
    rerender(viewer({ initialLine: "planning.2" }));
    expect(scroll).not.toHaveBeenCalled();
  });

  it("separates the timestamp from the text", () => {
    render(viewer());
    fireEvent.click(screen.getByRole("button", { name: "Timestamps" }));
    const stamp = screen.getAllByText("20:00:00")[0];
    expect(stamp.className).toContain("pr-3");
  });
});
