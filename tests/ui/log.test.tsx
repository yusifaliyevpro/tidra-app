import { fireEvent, render } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { Log } from "@/ui/log";

/** jsdom lays nothing out: 100px visible, and the content height is whatever the test says. */
function renderLog(scrollHeight: number) {
  const view = render(<Log text="one" />);
  const log = view.container.querySelector("pre");
  if (!log) throw new Error("no log");
  let height = scrollHeight;
  Object.defineProperty(log, "clientHeight", { get: () => 100 });
  Object.defineProperty(log, "scrollHeight", { get: () => height });
  return {
    log,
    grow: (to: number) => (height = to),
    print: (text: string) => view.rerender(<Log text={text} />),
    scrollTo: (top: number) => {
      log.scrollTop = top;
      fireEvent.scroll(log);
    },
  };
}

describe("Log", () => {
  it("shows colored output and a placeholder when empty", () => {
    const { container, rerender } = render(<Log text="" empty="Nothing yet" />);
    expect(container.textContent).toBe("Nothing yet");
    rerender(<Log text={"\u001B[32mok\u001B[39m done"} />);
    expect(container.textContent).toBe("ok done");
    expect(container.querySelectorAll("span")).toHaveLength(1);
  });

  it("keeps the page small for a long colored log", () => {
    const line = "\u001B[32m✓\u001B[39m tests/engine/spec.test.ts (12 tests) 4ms\n";
    const { container } = render(<Log text={line.repeat(10_000).slice(-400_000)} />);
    expect(container.querySelectorAll("span").length).toBeLessThan(2000);
  });

  describe("auto-scroll", () => {
    it("keeps following when more output lands before the scroll event of the last one", () => {
      const { log, grow, print } = renderLog(500);
      print("two");
      expect(log.scrollTop).toBe(500);
      // The browser reports our own scroll late: by then a fast command has already printed more.
      grow(2000);
      fireEvent.scroll(log);
      print("three");
      expect(log.scrollTop).toBe(2000);
    });

    it("stops following when the user scrolls up, and starts again at the bottom", () => {
      const { log, grow, print, scrollTo } = renderLog(500);
      print("two");
      scrollTo(200);
      grow(600);
      print("three");
      expect(log.scrollTop).toBe(200);
      scrollTo(500);
      grow(900);
      print("four");
      expect(log.scrollTop).toBe(900);
    });
  });
});
