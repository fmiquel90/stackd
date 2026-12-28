import { afterEach, describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import { ScrollX } from "./primitives";

/** jsdom has no layout: pretend every element is `client` wide with `scroll` px of content. */
function layout(scroll: number, client: number) {
  vi.spyOn(HTMLElement.prototype, "scrollWidth", "get").mockReturnValue(scroll);
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(client);
}
afterEach(() => vi.restoreAllMocks());

describe("ScrollX", () => {
  it("is a named region the keyboard can reach when its content overflows", () => {
    layout(800, 390);
    render(<ScrollX label="Workers">table</ScrollX>);
    expect(screen.getByRole("region", { name: "Workers" })).toHaveAttribute("tabindex", "0");
  });
  it("adds no tab stop when everything fits", () => {
    layout(390, 390);
    render(<ScrollX label="Workers">table</ScrollX>);
    expect(screen.queryByRole("region")).toBeNull();
    expect(screen.getByText("table")).not.toHaveAttribute("tabindex");
  });
});
