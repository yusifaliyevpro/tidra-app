import { globSync, readFileSync } from "node:fs";
import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { Page } from "@/ui/layout";

const region = (element: HTMLElement) =>
  element.closest("[data-tauri-drag-region]")?.getAttribute("data-tauri-drag-region");

describe("window dragging", () => {
  // WebView2 turns app-region into ~25 native windows and restacks them on every update, which froze the window.
  it("never uses CSS app-region", () => {
    const files = globSync("src/**/*.{css,ts,tsx}");
    expect(files.length).toBeGreaterThan(50);
    const offenders = files.filter((file) =>
      /app-region\s*:|["'\s](?:no-)?drag(?=["'\s])[^=:]*["']/.test(readFileSync(file, "utf8")),
    );
    expect(offenders).toEqual([]);
  });

  it("drags from anywhere in the header except its actions", () => {
    render(
      <Page title={<span>Projects</span>} actions={<button type="button">Add</button>}>
        Body
      </Page>,
    );
    expect(region(screen.getByText("Projects"))).toBe("deep");
    expect(region(screen.getByRole("button", { name: "Add" }))).toBe("false");
  });
});
