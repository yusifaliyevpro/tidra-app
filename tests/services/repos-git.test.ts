import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { readReport } from "@/services/projects";
import { deleteBranchEverywhere, listBranches, switchBranch, syncRepo } from "@/services/repos";
import { gitRepos } from "../support/git-repos";

// Real git against throwaway repositories: what these pin is git's own behaviour, which a fake Io can't show.
describe("branches and sync on real repositories", { timeout: 30_000 }, () => {
  const { git, commit, originAndClone, forkClone, open } = gitRepos();

  it("switches to a branch that only exists on origin and shows it", async () => {
    const { work } = originAndClone();
    const svc = await open(work);
    expect(await listBranches(svc, "p1")).toEqual([
      { name: "main", remote: false, onOrigin: true, isDefault: true },
      { name: "shared", remote: true, onOrigin: true, isDefault: false },
    ]);
    await switchBranch(svc, "p1", "shared");
    expect(git(work, "branch", "--show-current")).toBe("shared");
    expect((await readReport(svc, "p1"))?.git?.branch).toBe("shared");
  });

  it("deletes a branch here and on origin", async () => {
    const { work } = originAndClone();
    const svc = await open(work);
    git(work, "switch", "--quiet", "shared");
    git(work, "switch", "--quiet", "main");
    expect(await deleteBranchEverywhere(svc, "p1", "shared")).toBe("Deleted shared here and on origin.");
    expect(git(work, "branch", "--list", "shared")).toBe("");
    expect(git(join(work, "..", "origin.git"), "branch", "--list", "shared")).toBe("");
  });

  it("creates a branch from HEAD and carries uncommitted changes along", async () => {
    const { work } = originAndClone();
    const svc = await open(work);
    writeFileSync(join(work, "edit"), "work in progress");
    await switchBranch(svc, "p1", "fix/new", { create: true });
    const report = await readReport(svc, "p1");
    expect(report?.git).toMatchObject({ branch: "fix/new", untracked: 1 });
  });

  it("surfaces git's message when a change would be overwritten", async () => {
    const { work } = originAndClone();
    const svc = await open(work);
    writeFileSync(join(work, "b"), "conflicts with the file on shared");
    await expect(switchBranch(svc, "p1", "shared")).rejects.toThrow("would be overwritten");
    expect(git(work, "branch", "--show-current")).toBe("main");
  });

  it("switches a fork to a branch that origin and upstream both have", async () => {
    const { work } = forkClone();
    const svc = await open(work);
    await switchBranch(svc, "p1", "shared");
    expect(git(work, "branch", "--show-current")).toBe("shared");
  });

  it("lists a branch by its name when a tag has the same name", async () => {
    const { work } = originAndClone();
    git(work, "branch", "1.0");
    git(work, "update-ref", "refs/tags/1.0", "HEAD");
    const svc = await open(work);
    expect((await listBranches(svc, "p1")).map((branch) => branch.name)).toContain("1.0");
  });

  it("pulls what origin has", async () => {
    const { seed, work } = originAndClone();
    commit(seed, "c");
    git(seed, "push", "--quiet", "origin", "main");
    const svc = await open(work);
    expect(await syncRepo(svc, "p1")).toBe("Synced app: pulled 1.");
    expect(git(work, "rev-parse", "HEAD")).toBe(git(seed, "rev-parse", "HEAD"));
  });

  it("pushes what origin lacks", async () => {
    const { base, work } = originAndClone();
    commit(work, "c");
    const svc = await open(work);
    expect(await syncRepo(svc, "p1")).toBe("Synced app: pushed 1.");
    expect(git(work, "rev-parse", "HEAD")).toBe(git(join(base, "origin.git"), "rev-parse", "main"));
  });

  it("pushes the branch it's on, not the default one", async () => {
    const { seed, work } = originAndClone();
    git(work, "switch", "--quiet", "shared");
    commit(work, "mine");
    const svc = await open(work);
    expect(await syncRepo(svc, "p1")).toBe("Synced app: pushed 1.");
    expect(git(seed, "ls-remote", "origin", "refs/heads/shared").split("\t")[0]).toBe(git(work, "rev-parse", "HEAD"));
  });

  it("stops on a diverged branch and leaves both sides alone", async () => {
    const { base, seed, work } = originAndClone();
    commit(seed, "theirs");
    git(seed, "push", "--quiet", "origin", "main");
    commit(work, "mine");
    const head = git(work, "rev-parse", "HEAD");
    const remote = git(seed, "rev-parse", "HEAD");
    const svc = await open(work);
    await expect(syncRepo(svc, "p1")).rejects.toThrow(/fast-forward/i);
    expect(git(work, "rev-parse", "HEAD")).toBe(head);
    expect(git(join(base, "origin.git"), "rev-parse", "main")).toBe(remote);
  });

  it("publishes a branch that has no upstream", async () => {
    const { work } = originAndClone();
    git(work, "switch", "--quiet", "-c", "feature/new");
    const svc = await open(work);
    expect(await syncRepo(svc, "p1")).toBe("Synced app: published the branch.");
    expect(git(work, "rev-parse", "--abbrev-ref", "@{u}")).toBe("origin/feature/new");
  });

  it("fast-forwards a fork's default branch to upstream and pushes it to the fork", async () => {
    const { base, seed, work } = forkClone();
    commit(seed, "upstream-work");
    git(seed, "push", "--quiet", "origin", "main");
    const svc = await open(work);
    expect(await syncRepo(svc, "p1")).toBe("Synced app: took 1 from upstream, pushed 1.");
    expect(git(join(base, "fork.git"), "rev-parse", "main")).toBe(git(seed, "rev-parse", "HEAD"));
  });
});
