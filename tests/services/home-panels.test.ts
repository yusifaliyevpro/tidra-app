import { describe, expect, it } from "vitest";
import type { WorkflowRun } from "@/integrations/github";
import { recentActivity } from "@/services/home-panels";

const run = (extra: Partial<WorkflowRun>): WorkflowRun => ({
  id: 1,
  status: "completed",
  conclusion: "success",
  head_branch: "main",
  event: "push",
  html_url: "https://github.com/me/app/actions/runs/1",
  created_at: "2026-11-02T00:00:00Z",
  run_number: 1,
  ...extra,
});
const deploy = (id: string, state: "ready" | "error", createdAt: string) => ({
  provider: "vercel",
  id,
  project: "web",
  state,
  createdAt,
});

describe("recentActivity", () => {
  it("mixes default-branch runs and each site's latest deploy, failures first", () => {
    const items = recentActivity(
      {
        entries: [
          {
            name: "app",
            repo: "me/app",
            defaultBranch: "main",
            runs: [run({ conclusion: "timed_out", display_title: "Fix login" })],
          },
          { name: "lib", repo: "me/lib", defaultBranch: "main", runs: [run({ head_branch: "feature" })] },
        ],
        updatedAt: "",
      },
      {
        deployments: [deploy("2", "ready", "2026-11-03T00:00:00Z"), deploy("1", "error", "2026-11-01T00:00:00Z")],
        errors: [],
        configured: [],
        updatedAt: "",
      },
    );
    expect(items.map((i) => [i.kind, i.name, i.state, i.label])).toEqual([
      ["ci", "app", "bad", "timed out"],
      ["deploy", "web", "ok", "deployed"],
    ]);
    expect(items[0]?.detail).toBe("Fix login");
  });

  it("is empty before anything was checked", () => {
    expect(recentActivity(undefined, undefined)).toEqual([]);
  });
});
