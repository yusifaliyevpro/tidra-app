import {
  checkState,
  failingSection,
  readableActionsLog,
  runFailed,
  type CheckState,
  type GitHubNotification,
  type PullRequest,
  type WorkflowRun,
} from "@/integrations/github";
import type { Services } from "./context";
import { listRepos } from "./repos";
import { readSnapshot, writeSnapshot } from "./snapshot";

export interface PullSummary {
  repo: string;
  number: number;
  title: string;
  url: string;
  author?: string;
  draft: boolean;
  checks: CheckState;
  mergeable?: string;
  updatedAt: string;
}

const toSummary = (pull: PullRequest): PullSummary => ({
  repo: pull.repository.nameWithOwner,
  number: pull.number,
  title: pull.title,
  url: pull.url,
  author: pull.author?.login,
  draft: pull.isDraft,
  checks: checkState(pull),
  mergeable: pull.mergeable,
  updatedAt: pull.updatedAt,
});

export interface InboxSnapshot {
  notifications: GitHubNotification[];
  reviewRequests: PullSummary[];
  myPulls: PullSummary[];
  error?: string;
  updatedAt: string;
}

export async function refreshInbox(svc: Services): Promise<InboxSnapshot> {
  const github = await svc.github();
  const updatedAt = new Date().toISOString();
  let snapshot: InboxSnapshot;
  if (!github.hasToken) {
    snapshot = {
      notifications: [],
      reviewRequests: [],
      myPulls: [],
      error: "Add a GitHub token in Settings to see your inbox.",
      updatedAt,
    };
  } else {
    try {
      const [notifications, reviewRequests, myPulls] = await Promise.all([
        github.notifications(),
        github.reviewRequests(),
        github.myPulls(),
      ]);
      snapshot = {
        notifications,
        reviewRequests: reviewRequests.map(toSummary),
        myPulls: myPulls.map(toSummary),
        updatedAt,
      };
    } catch (error) {
      snapshot = {
        notifications: [],
        reviewRequests: [],
        myPulls: [],
        error: error instanceof Error ? error.message : String(error),
        updatedAt,
      };
    }
  }
  await writeSnapshot(svc, "inbox", snapshot);
  await svc.queryClient.invalidateQueries({ queryKey: ["inbox"] });
  return snapshot;
}

/** Marks threads read (or done) on GitHub and drops them from the local inbox without refetching it. */
export async function clearNotifications(svc: Services, ids: string[] | "all", done = false) {
  const github = await svc.github();
  if (ids === "all") await github.markAllNotificationsRead();
  else await Promise.all(ids.map((id) => (done ? github.markNotificationDone(id) : github.markNotificationRead(id))));
  const inbox = await readInbox(svc);
  if (inbox) {
    const gone = ids === "all" ? undefined : new Set(ids);
    await writeSnapshot(svc, "inbox", {
      ...inbox,
      notifications: inbox.notifications.filter((n) => gone && !gone.has(n.id)),
    });
  }
  await svc.queryClient.invalidateQueries({ queryKey: ["inbox"] });
  await svc.queryClient.invalidateQueries({ queryKey: ["home"] });
}

export const readInbox = async (svc: Services) => (await readSnapshot<InboxSnapshot>(svc, "inbox"))?.data;

/** GitHub repos (`owner/repo`) of every project, once per repo however many packages it holds. */
export async function projectRepos(svc: Services): Promise<{ name: string; repo: string }[]> {
  return (await listRepos(svc)).flatMap((group) => (group.github ? [{ name: group.label, repo: group.github }] : []));
}

export interface CiEntry {
  name: string;
  repo: string;
  defaultBranch?: string;
  runs: WorkflowRun[];
  error?: string;
}

export interface CiSnapshot {
  entries: CiEntry[];
  updatedAt: string;
}

const fromFork = (run: WorkflowRun) =>
  Boolean(run.head_repository && run.repository && run.head_repository.full_name !== run.repository.full_name);

/**
 * Each workflow's latest run on the newest commit of the default branch and of branches with an open pull request.
 * Runs of older commits, and of merged or closed pull requests, are history, not status. `runs` is newest first.
 */
export function currentRuns(runs: WorkflowRun[], defaultBranch: string | undefined, openBranches: Set<string>) {
  const heads = new Map<string, string | null | undefined>();
  const seen = new Set<string>();
  return runs.filter((run) => {
    const branch = run.head_branch ?? "";
    if (branch !== defaultBranch && !openBranches.has(branch)) return false;
    // A pull request from a fork's `main` isn't this repo's `main`.
    if (branch === defaultBranch && fromFork(run)) return false;
    if (!heads.has(branch)) heads.set(branch, run.head_sha);
    if (heads.get(branch) !== run.head_sha) return false;
    // By id: Dependabot names every run of its one workflow differently.
    const key = `${run.workflow_id ?? run.name ?? ""}\u0000${branch}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** Refreshes CI for every repo, or only the `owner/repo`s in `only`, keeping the other repos' last entries. */
export async function refreshCi(svc: Services, only?: Set<string>): Promise<CiSnapshot> {
  const [github, targets, previous] = await Promise.all([
    svc.github(),
    projectRepos(svc),
    only ? readCi(svc) : undefined,
  ]);
  const kept = new Map((previous?.entries ?? []).map((entry) => [entry.repo, entry]));
  const entries = await Promise.all(
    targets.map(async (target): Promise<CiEntry> => {
      const last = kept.get(target.repo);
      if (only && !only.has(target.repo) && last) return last;
      try {
        const [owner = "", name = ""] = target.repo.split("/");
        const [repo, pulls, runs] = await Promise.all([
          github.repo(owner, name),
          github.openPullBranches(target.repo),
          github.workflowRuns(target.repo),
        ]);
        return {
          ...target,
          defaultBranch: repo.default_branch,
          runs: currentRuns(runs, repo.default_branch, new Set(pulls)),
        };
      } catch (error) {
        return { ...target, runs: [], error: error instanceof Error ? error.message : String(error) };
      }
    }),
  );
  const snapshot = { entries, updatedAt: new Date().toISOString() };
  await writeSnapshot(svc, "ci", snapshot);
  await svc.queryClient.invalidateQueries({ queryKey: ["ci"] });
  return snapshot;
}

export const readCi = async (svc: Services) => (await readSnapshot<CiSnapshot>(svc, "ci"))?.data;

export interface FailedJob {
  job: string;
  steps: { number: number; name: string; conclusion?: string | null }[];
  log: string;
}

/** The first failed job of a run: its steps and the failing step's log, styled like GitHub shows it. */
export async function failedLog(svc: Services, repo: string, runId: number): Promise<FailedJob | undefined> {
  const github = await svc.github();
  const jobs = await github.runJobs(repo, runId);
  const failed = jobs.find(runFailed) ?? jobs[0];
  if (!failed) return undefined;
  const steps = (failed.steps ?? []).map((s) => ({ number: s.number, name: s.name, conclusion: s.conclusion }));
  return { job: failed.name, steps, log: readableActionsLog(failingSection(await github.jobLog(repo, failed.id))) };
}

export interface BotPullsSnapshot {
  pulls: PullSummary[];
  error?: string;
  updatedAt: string;
}

export async function refreshBotPulls(svc: Services): Promise<BotPullsSnapshot> {
  const github = await svc.github();
  const updatedAt = new Date().toISOString();
  let snapshot: BotPullsSnapshot;
  try {
    const repos = (await projectRepos(svc)).map((r) => r.repo);
    snapshot = github.hasToken
      ? { pulls: (await github.botPulls(repos)).map(toSummary), updatedAt }
      : { pulls: [], error: "Add a GitHub token in Settings to see bot pull requests.", updatedAt };
  } catch (error) {
    snapshot = { pulls: [], error: error instanceof Error ? error.message : String(error), updatedAt };
  }
  await writeSnapshot(svc, "bot-pulls", snapshot);
  await svc.queryClient.invalidateQueries({ queryKey: ["bot-pulls"] });
  return snapshot;
}

export const readBotPulls = async (svc: Services) => (await readSnapshot<BotPullsSnapshot>(svc, "bot-pulls"))?.data;
