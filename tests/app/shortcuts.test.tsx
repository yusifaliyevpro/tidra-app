import { fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_PALETTE_SHORTCUT } from "@/app/accelerator";
import { MODULES } from "@/app/modules";
import { useGlobalShortcuts, useListKeys } from "@/app/shortcuts";

const navigate = vi.hoisted(() => vi.fn<(options: { to: string }) => Promise<void>>());
vi.mock("@tanstack/react-router", () => ({ useNavigate: () => navigate }));

function Shell({ onPalette, onSidebar }: { onPalette: () => void; onSidebar?: () => void }) {
  useGlobalShortcuts(onPalette, DEFAULT_PALETTE_SHORTCUT, onSidebar);
  return <input aria-label="Search" />;
}

beforeEach(() => navigate.mockReset());

describe("useGlobalShortcuts", () => {
  const target = MODULES[1];

  it("opens the palette with its accelerator, even while typing", async () => {
    const onPalette = vi.fn<() => void>();
    render(<Shell onPalette={onPalette} />);
    await userEvent.click(screen.getByRole("textbox", { name: "Search" }));
    await userEvent.keyboard("{Control>}k{/Control}");
    expect(onPalette).toHaveBeenCalledOnce();
  });

  it("folds the sidebar with Ctrl+B", async () => {
    const onSidebar = vi.fn<() => void>();
    render(<Shell onPalette={() => {}} onSidebar={onSidebar} />);
    await userEvent.keyboard("{Control>}b{/Control}");
    expect(onSidebar).toHaveBeenCalledOnce();
  });

  it("goes to a screen with g and its key", async () => {
    render(<Shell onPalette={() => {}} />);
    await userEvent.keyboard(`g${target?.key ?? ""}`);
    expect(navigate).toHaveBeenCalledWith({ to: target?.path });
  });

  it("ignores g sequences typed into a field, and keys that aren't screens", async () => {
    render(<Shell onPalette={() => {}} />);
    await userEvent.click(screen.getByRole("textbox", { name: "Search" }));
    await userEvent.keyboard(`g${target?.key ?? ""}`);
    if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
    await userEvent.keyboard("g7");
    expect(navigate).not.toHaveBeenCalled();
  });

  it("forgets a g pressed long ago", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    render(<Shell onPalette={() => {}} />);
    await userEvent.keyboard("g");
    vi.advanceTimersByTime(2000);
    await userEvent.keyboard(target?.key ?? "");
    vi.useRealTimers();
    expect(navigate).not.toHaveBeenCalled();
  });
});

function List() {
  const [selected, setSelected] = useState<string>();
  const cursorShown = useListKeys({ ids: ["a", "b"], selected, onSelect: setSelected });
  return (
    <>
      <button type="button" onClick={() => setSelected("a")}>
        Row a
      </button>
      <output>{cursorShown ? `on ${selected}` : "hidden"}</output>
    </>
  );
}

describe("useListKeys", () => {
  it("doesn't leave a clicked row looking hovered", async () => {
    render(<List />);
    await userEvent.click(screen.getByRole("button", { name: "Row a" }));
    expect(screen.getByRole("status").textContent).toBe("hidden");
  });

  it("shows the cursor while the keyboard moves it, until the mouse moves", async () => {
    render(<List />);
    await userEvent.click(screen.getByRole("button", { name: "Row a" }));
    await userEvent.keyboard("j");
    expect(screen.getByRole("status").textContent).toBe("on b");
    // Scrolling the row into view can fire a move under a mouse that stands still.
    fireEvent.mouseMove(window, { screenX: 5, screenY: 5 });
    fireEvent.mouseMove(window, { screenX: 5, screenY: 5 });
    expect(screen.getByRole("status").textContent).toBe("on b");
    fireEvent.mouseMove(window, { screenX: 9, screenY: 5 });
    expect(screen.getByRole("status").textContent).toBe("hidden");
  });
});
