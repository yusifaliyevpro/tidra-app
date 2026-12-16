import { QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { expect, it, vi } from "vitest";
import { ServicesProvider } from "@/app/services";
import { RunningPanel } from "@/modules/home/panels";
import { createProcessManager } from "@/services/processes";
import { memoryIo } from "../../support/memory-io";
import { testServices } from "../../support/services";

vi.mock("@tanstack/react-router", () => ({
  Link: ({ to, children }: { to: string; children: ReactNode }) => <a href={to}>{children}</a>,
}));

it("lists running scripts and stops one", async () => {
  const io = memoryIo();
  // Like a dev server: runs until it is stopped.
  io.run = (_program, _args, options) =>
    new Promise((resolve) =>
      options?.signal?.addEventListener("abort", () => resolve({ code: null, stdout: "", stderr: "" })),
    );
  const { svc, close } = await testServices(io);
  const processes = createProcessManager(svc);
  render(
    <QueryClientProvider client={svc.queryClient}>
      <ServicesProvider value={{ svc, processes }}>
        <RunningPanel />
      </ServicesProvider>
    </QueryClientProvider>,
  );
  expect(screen.getByText("Nothing running")).toBeTruthy();
  processes.start({ label: "web dev", command: { program: "pnpm", args: ["dev"] } });
  expect(await screen.findByText("web dev")).toBeTruthy();
  await userEvent.click(screen.getByRole("button", { name: "Stop web dev" }));
  await waitFor(() => expect(screen.getByText("Nothing running")).toBeTruthy());
  close();
});
