import { describe, expect, it } from "vitest";
import { splitJobLog } from "@/integrations/actions-log";

const step = (number: number, name: string, from: string, to: string, conclusion = "success") => ({
  number,
  name,
  conclusion,
  started_at: `2026-12-13T14:${from}Z`,
  completed_at: `2026-12-13T14:${to}Z`,
});
const log = (...lines: [string, string][]) =>
  `﻿${lines.map(([at, text]) => `2026-12-13T14:${at}Z ${text}`).join("\r\n")}\r\n`;

describe("splitJobLog", () => {
  it("splits steps that share a second at each step's first line", () => {
    const steps = splitJobLog(
      log(
        ["02:51.5910195", "Current runner version"],
        ["02:54.8189835", "##[group]Run actions/checkout@v7"],
        ["02:59.1417633", "##[group]Fetching the repository"],
        ["02:59.7934216", "##[group]Run pnpm audit"],
        ["02:59.8991691", "##[error]Process completed with exit code 1."],
        ["02:59.9073272", "Post job cleanup."],
        ["02:59.9573272", "Cleaning up orphan processes"],
      ),
      [
        step(1, "Set up job", "02:51", "02:54"),
        step(2, "Checkout", "02:54", "02:59"),
        step(3, "Audit", "02:59", "02:59", "failure"),
        step(4, "Run checks", "02:59", "02:59", "skipped"),
        step(5, "Post Checkout", "02:59", "02:59"),
        step(6, "Complete job", "02:59", "02:59"),
      ],
    );
    expect(steps.map((s) => [s.name, s.log, s.seconds])).toEqual([
      ["Set up job", "Current runner version", 3],
      ["Checkout", "##[group]Run actions/checkout@v7\n##[group]Fetching the repository", 5],
      ["Audit", "##[group]Run pnpm audit\n##[error]Process completed with exit code 1.", 0],
      ["Run checks", "", undefined],
      ["Post Checkout", "Post job cleanup.", 0],
      ["Complete job", "Cleaning up orphan processes", 0],
    ]);
  });

  it("doesn't take an action's inner steps for the next step", () => {
    const steps = splitJobLog(
      log(
        ["00:00.1", "##[group]Run setup@v1"],
        ["00:01.1", "##[start-action display=Install;id=a.b]"],
        ["00:01.2", "##[group]Run curl"],
        ["00:01.3", "##[end-action id=a.b;outcome=success]"],
        ["00:01.4", "##[group]Run pnpm test"],
      ),
      [step(1, "Setup", "00:00", "00:01"), step(2, "Test", "00:01", "00:02")],
    );
    expect(steps[1]?.log).toBe("##[group]Run pnpm test");
  });

  it("gives parallel steps the lines of their own time and says who is mixed in", () => {
    const steps = splitJobLog(
      log(
        ["00:00.1", "##[group]Run pnpm install"],
        ["00:10.1", "##[group]Run pnpm check"],
        ["00:10.1", "##[endgroup]"],
        ["00:10.2", "##[group]Run pnpm audit"],
        ["00:10.2", "##[endgroup]"],
        ["00:12.1", "##[error]Process completed with exit code 1."],
        ["05:00.1", "All checks passed!"],
        ["05:02.1", "Post job cleanup."],
      ),
      [
        step(1, "Install", "00:00", "00:10"),
        step(2, "Check", "00:10", "05:02"),
        step(3, "Audit", "00:10", "00:12", "failure"),
        step(4, "Parallel group", "00:10", "05:02", "failure"),
        step(5, "Post Install", "05:02", "05:03"),
      ],
    );
    expect(steps.map((s) => s.name)).toEqual(["Install", "Check", "Audit", "Post Install"]);
    expect(steps[0]?.log).toBe("##[group]Run pnpm install");
    expect(steps[1]?.log).toContain("All checks passed!");
    // Only its own command heads it, though the other one printed in the same second.
    expect(steps[2]?.log).toBe("##[group]Run pnpm audit\n##[endgroup]\n##[error]Process completed with exit code 1.");
    expect(steps[2]?.mixedWith).toEqual(["Check"]);
    expect(steps[3]).toMatchObject({ log: "Post job cleanup.", mixedWith: [] });
  });

  it("keeps the end of a very long step", () => {
    const lines = Array.from({ length: 2500 }, (_, i): [string, string] => ["00:00.1", `line ${i}`]);
    const [only] = splitJobLog(log(...lines), [step(1, "Build", "00:00", "00:01", "failure")]);
    expect(only?.log.split("\n")[0]).toBe("… 500 earlier lines, on GitHub");
    expect(only?.log.endsWith("line 2499")).toBe(true);
  });
});
