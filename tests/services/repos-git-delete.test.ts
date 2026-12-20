import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { Services } from "@/services/context";
import { readReport } from "@/services/projects";
import { deleteBranches, listBranchDetails } from "@/services/repos";
import { gitRepos } from "../support/git-repos";

const stateOf = async (svc: Services) =>
  Object.fromEntries(
    (await listBranchDetails(svc, "p1")).branches.map((b) => [
      b.name,
      { merged: b.merged, current: b.current, isDefault: b.isDefault },
    ]),
  );

// Apart from repos-git.test.ts so the two slowest files run side by side.
describe("deleting branches on real repositories", { timeout: 30_000 }, () => {
  const { git, branchesInEveryState, open } = gitRepos();

  it("tells merged branches, squash merges included, from unmerged ones", async () => {
    const { work } = branchesInEveryState();
    const svc = await open(work);
    expect(await stateOf(svc)).toEqual({
      main: { merged: true, current: true, isDefault: true },
      merged: { merged: true, current: false, isDefault: false },
      squashed: { merged: true, current: false, isDefault: false },
      experiment: { merged: false, current: false, isDefault: false },
      shared: { merged: false, current: false, isDefault: false },
    });
  });

  it("lists branches that only exist on origin", async () => {
    const { work } = branchesInEveryState();
    git(work, "branch", "--quiet", "-D", "squashed");
    const svc = await open(work);
    const byName = Object.fromEntries((await listBranchDetails(svc, "p1")).branches.map((b) => [b.name, b]));
    expect(byName.shared).toMatchObject({ remote: true, onOrigin: true, merged: false });
    expect(byName.squashed).toMatchObject({ remote: true, onOrigin: true, merged: true });
    expect(byName.experiment).toMatchObject({ remote: false, onOrigin: false });
  });

  it("deletes an unmerged branch and shows it gone", async () => {
    const { work } = branchesInEveryState();
    const svc = await open(work);
    expect(await deleteBranches(svc, "p1", ["experiment"])).toBe("Deleted experiment.");
    expect(git(work, "branch", "--list", "experiment")).toBe("");
    expect((await readReport(svc, "p1"))?.branches.map((b) => b.name)).not.toContain("experiment");
  });

  it("deletes several at once, but never the checked-out branch", async () => {
    const { work } = branchesInEveryState();
    const svc = await open(work);
    expect(await deleteBranches(svc, "p1", ["main", "merged", "squashed", "experiment"])).toBe("Deleted 3 branches.");
    expect(git(work, "branch", "--format=%(refname:short)")).toBe("main");
  });

  it("deletes the copy on origin too", async () => {
    const { work } = branchesInEveryState();
    const svc = await open(work);
    await deleteBranches(svc, "p1", ["squashed"]);
    expect(git(work, "branch", "--list", "squashed")).toBe("");
    expect(git(work, "ls-remote", "origin", "refs/heads/squashed")).toBe("");
  });

  it("deletes a branch that only exists on origin", async () => {
    const { work } = branchesInEveryState();
    const svc = await open(work);
    expect(await deleteBranches(svc, "p1", ["shared"])).toBe("Deleted shared.");
    expect(git(work, "ls-remote", "origin", "refs/heads/shared")).toBe("");
    expect((await listBranchDetails(svc, "p1")).branches.map((b) => b.name)).not.toContain("shared");
  });

  it("never deletes the default branch", async () => {
    const { work } = branchesInEveryState();
    git(work, "switch", "--quiet", "experiment");
    const svc = await open(work);
    await expect(deleteBranches(svc, "p1", ["main"])).rejects.toThrow("default branch");
    expect(git(work, "ls-remote", "origin", "refs/heads/main")).not.toBe("");
  });

  it("says why when a branch can't be deleted", async () => {
    const { base, work } = branchesInEveryState();
    git(work, "worktree", "add", "--quiet", join(base, "elsewhere"), "experiment");
    const svc = await open(work);
    await expect(deleteBranches(svc, "p1", ["experiment"])).rejects.toThrow("Couldn't delete experiment");
    expect(await deleteBranches(svc, "p1", ["experiment", "merged"])).toMatch(/^Deleted merged\. Kept experiment: /);
  });
});
