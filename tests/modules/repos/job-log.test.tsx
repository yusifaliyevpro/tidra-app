import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it, vi } from "vitest";
import type { StepLog } from "@/integrations/actions-log";
import { JobSteps } from "@/modules/repos/job-log";

const step = (number: number, name: string, conclusion: string, log = `${name} output`): StepLog => ({
  number,
  name,
  conclusion,
  seconds: 65,
  log,
  mixedWith: [],
});

it("opens and scrolls to the first failed step, and folds steps on click", async () => {
  const scrolled: (string | null)[] = [];
  // jsdom has no scrollIntoView; current Chromium returns a promise, which React must not take for a cleanup.
  Element.prototype.scrollIntoView = vi.fn<(this: Element) => Promise<void>>(async function (this: Element) {
    scrolled.push(this.textContent);
  });
  const { unmount } = render(
    <JobSteps
      steps={[
        step(1, "Install", "success"),
        step(2, "Test", "failure"),
        step(3, "Deploy", "failure"),
        step(4, "Post", "skipped", ""),
      ]}
    />,
  );
  expect(screen.getByText("Test output")).toBeTruthy();
  expect(screen.queryByText("Install output")).toBeNull();
  expect(screen.queryByText("Deploy output")).toBeNull();
  expect(scrolled).toHaveLength(1);
  expect(scrolled[0]).toContain("Test");
  expect(screen.getByRole("button", { name: /Post/ })).toHaveProperty("disabled", true);

  await userEvent.click(screen.getByRole("button", { name: /Install/ }));
  expect(screen.getByText("Install output")).toBeTruthy();
  await userEvent.click(screen.getByRole("button", { name: /Test/ }));
  expect(screen.queryByText("Test output")).toBeNull();
  expect(unmount).not.toThrow();
});
