import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterAll, afterEach, beforeEach } from "vitest";
import { refreshProject } from "@/services/projects";
import { nodeIo } from "./node-io";
import { testServices } from "./services";

const tempDir = () => mkdtempSync(join(tmpdir(), "tidra-git-"));
const removeDir = (path: string) => rmSync(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });

/** Throwaway git repositories, separate for every test. Call it once inside a `describe`. */
export function gitRepos() {
  let base: string;
  let env: Record<string, string>;
  let cleanups: (() => Promise<void>)[] = [];
  const templates = new Map<string, string>();

  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", args, { cwd, env: { ...process.env, ...env }, encoding: "utf8", stdio: "pipe" }).trim();

  const commit = (cwd: string, file: string) => {
    writeFileSync(join(cwd, file), file);
    git(cwd, "add", "--all");
    git(cwd, "commit", "-m", `add ${file}`);
  };

  // Building takes 15 to 35 git processes (~50 ms each on Windows), so each layout is built once and copied per test.
  function copyOf(name: string, build: (dir: string) => void) {
    let template = templates.get(name);
    if (!template) {
      template = tempDir();
      templates.set(name, template);
      build(template);
    }
    cpSync(template, base, { recursive: true, preserveTimestamps: true });
    // Remotes are absolute paths, so point the copy's at the copy.
    for (const repo of readdirSync(base)) {
      const config = [join(base, repo, ".git", "config"), join(base, repo, "config")].find((path) => existsSync(path));
      if (!config) continue;
      writeFileSync(config, readFileSync(config, "utf8").replaceAll(basename(template), basename(base)));
    }
  }

  function buildOriginAndClone(dir: string) {
    git(dir, "init", "--quiet", "--bare", "-b", "main", "origin.git");
    git(dir, "clone", "--quiet", "origin.git", "seed");
    const seed = join(dir, "seed");
    writeFileSync(join(seed, "package.json"), JSON.stringify({ name: "app" }));
    commit(seed, "a");
    git(seed, "push", "--quiet", "origin", "main");
    git(seed, "switch", "--quiet", "-c", "shared");
    commit(seed, "b");
    git(seed, "push", "--quiet", "origin", "shared");
    git(seed, "switch", "--quiet", "main");
    git(dir, "clone", "--quiet", "origin.git", "work");
  }

  function buildForkClone(dir: string) {
    buildOriginAndClone(dir);
    git(dir, "init", "--quiet", "--bare", "-b", "main", "fork.git");
    git(join(dir, "seed"), "push", "--quiet", join(dir, "fork.git"), "main", "shared");
    git(dir, "clone", "--quiet", "fork.git", "forked");
    const work = join(dir, "forked");
    // A file:// URL: a bare POSIX path isn't a URL, so fork detection misses it off Windows.
    git(work, "remote", "add", "upstream", pathToFileURL(join(dir, "origin.git")).href);
    git(work, "fetch", "--quiet", "upstream");
  }

  function buildBranchesInEveryState(dir: string) {
    buildOriginAndClone(dir);
    const seed = join(dir, "seed");
    const work = join(dir, "work");
    git(seed, "switch", "--quiet", "-c", "squashed");
    commit(seed, "s1");
    commit(seed, "s2");
    git(seed, "switch", "--quiet", "main");
    git(seed, "merge", "--quiet", "--squash", "squashed");
    git(seed, "commit", "-m", "squash merge");
    git(seed, "push", "--quiet", "origin", "main", "squashed");
    git(work, "fetch", "--quiet");
    git(work, "merge", "--quiet", "--ff-only", "origin/main");
    git(work, "branch", "squashed", "origin/squashed");
    git(work, "branch", "merged", "HEAD~1");
    git(work, "switch", "--quiet", "-c", "experiment");
    commit(work, "idea");
    git(work, "switch", "--quiet", "main");
  }

  beforeEach(() => {
    base = tempDir();
    const config = join(base, "gitconfig");
    writeFileSync(config, "[user]\n  name = Test\n  email = test@example.com\n");
    env = { GIT_CONFIG_GLOBAL: config, GIT_CONFIG_NOSYSTEM: "1", HOME: base.replaceAll("\\", "/") };
    cleanups = [];
  });

  afterEach(async () => {
    for (const cleanup of cleanups) await cleanup();
    removeDir(base);
  });

  afterAll(() => {
    for (const template of templates.values()) removeDir(template);
  });

  return {
    git,
    commit,

    /** A remote with `main` and `shared`, and a clone of it holding a package. */
    originAndClone: () => {
      copyOf("origin", buildOriginAndClone);
      return { base, seed: join(base, "seed"), work: join(base, "work") };
    },

    /** A clone of a fork, whose `upstream` remote also has every branch. */
    forkClone: () => {
      copyOf("fork", buildForkClone);
      return { base, seed: join(base, "seed"), work: join(base, "forked") };
    },

    /** A clone holding a merged branch, a squash-merged one and an experiment nobody merged. */
    branchesInEveryState: () => {
      copyOf("branches", buildBranchesInEveryState);
      return { base, work: join(base, "work") };
    },

    /** Real services with the repository at `path` added as project `p1`. */
    open: async (path: string) => {
      const io = nodeIo(env);
      const { svc, close } = await testServices(io);
      await svc.store.addProject({
        id: "p1",
        name: "app",
        remote: "github.com/me/app",
        path: path.replaceAll("\\", "/"),
      });
      cleanups.push(async () => {
        await io.settled();
        close();
      });
      await refreshProject(svc, "p1");
      return svc;
    },
  };
}
