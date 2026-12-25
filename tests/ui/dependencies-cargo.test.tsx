import { QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ServicesProvider } from "@/app/services";
import { Dependencies } from "@/modules/projects/dependencies";
import type { Services } from "@/services/context";
import { createProcessManager } from "@/services/processes";
import type { ProjectReport } from "@/services/projects";
import { outdatedEntry, projectReport, testServices } from "../support/services";

vi.mock("@/modules/changelog-panel", () => ({ ChangelogPanel: ({ name }: { name: string }) => <p>notes:{name}</p> }));

let svc: Services;
let close: () => void;

beforeEach(async () => {
  ({ svc, close } = await testServices());
});
afterEach(() => close());

const show = (report: ProjectReport) =>
  render(
    <QueryClientProvider client={svc.queryClient}>
      <ServicesProvider value={{ svc, processes: createProcessManager(svc) }}>
        <Dependencies projectId="p1" report={report} onStarted={() => undefined} />
      </ServicesProvider>
    </QueryClientProvider>,
  );

const tokio = { ...outdatedEntry("tokio", "1.50.0", "1.55.0", "minor"), catalog: "workspace.dependencies" };

describe("Dependencies of a Rust project", () => {
  it("asks for the crate's notes and says where its requirement lives", () => {
    show({ ...projectReport([tokio]), pm: { name: "cargo", yarnBerry: false } });
    expect(screen.getByText("notes:crate:tokio")).toBeTruthy();
    expect(screen.getByText("workspace.dependencies")).toBeTruthy();
  });

  it("names cargo's own setting for updates that are too young", () => {
    show({ ...projectReport([]), waiting: [tokio], pm: { name: "cargo", yarnBerry: false } });
    expect(screen.getByText("Waiting for min-publish-age")).toBeTruthy();
  });
});
