import * as z from "@zod/mini";
import type { Release } from "@/engine/changelog";
import { fetchWithRetry, type HttpCache } from "@/engine/registry";

export class GitHubError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly rateLimited = false,
  ) {
    super(message);
    this.name = "GitHubError";
  }
}

const ReleaseSchema = z.looseObject({
  tag_name: z.string(),
  name: z.nullish(z.string()),
  body: z.nullish(z.string()),
  draft: z.boolean(),
  prerelease: z.boolean(),
  published_at: z.nullish(z.string()),
  html_url: z.string(),
});
const Releases = z.compile(z.array(ReleaseSchema));

const ErrorBody = z.compile(
  z.looseObject({
    message: z.string(),
    errors: z.optional(
      z.array(
        z.looseObject({ message: z.optional(z.string()), field: z.optional(z.string()), code: z.optional(z.string()) }),
      ),
    ),
  }),
);

/** GitHub's message plus the reasons a 422 lists, which "Validation Failed" alone leaves out. */
function errorText(text: string): string | undefined {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (!z.validate(ErrorBody, data)) return undefined;
  const reasons = (data.errors ?? [])
    .map((e) => e.message ?? [e.field, e.code].filter(Boolean).join(" "))
    .filter(Boolean);
  return reasons.length ? `${data.message} (${reasons.join("; ")})` : data.message;
}

const RateLimitBody = z.compile(
  z.looseObject({
    resources: z.looseObject({
      core: z.looseObject({ limit: z.number(), remaining: z.number() }),
    }),
  }),
);

const NotificationSchema = z.looseObject({
  id: z.string(),
  reason: z.string(),
  unread: z.boolean(),
  updated_at: z.string(),
  subject: z.looseObject({ title: z.string(), type: z.string(), url: z.nullish(z.string()) }),
  repository: z.looseObject({ full_name: z.string(), html_url: z.string() }),
});
const Notifications = z.compile(z.array(NotificationSchema));
export type GitHubNotification = z.infer<typeof NotificationSchema>;

const RunSchema = z.looseObject({
  id: z.number(),
  name: z.nullish(z.string()),
  display_title: z.nullish(z.string()),
  status: z.nullish(z.string()),
  conclusion: z.nullish(z.string()),
  head_branch: z.nullish(z.string()),
  head_sha: z.nullish(z.string()),
  workflow_id: z.nullish(z.number()),
  repository: z.nullish(z.looseObject({ full_name: z.string() })),
  head_repository: z.nullish(z.looseObject({ full_name: z.string() })),
  event: z.string(),
  html_url: z.string(),
  created_at: z.string(),
  run_number: z.number(),
});
const OpenPulls = z.compile(z.array(z.looseObject({ head: z.looseObject({ ref: z.string() }) })));
const Runs = z.compile(z.looseObject({ workflow_runs: z.array(RunSchema) }));
export type WorkflowRun = z.infer<typeof RunSchema>;

const JobSchema = z.looseObject({
  id: z.number(),
  name: z.string(),
  conclusion: z.nullish(z.string()),
  steps: z.optional(
    z.array(
      z.looseObject({
        name: z.string(),
        conclusion: z.nullish(z.string()),
        number: z.number(),
        started_at: z.nullish(z.string()),
        completed_at: z.nullish(z.string()),
      }),
    ),
  ),
});
const Jobs = z.compile(z.looseObject({ jobs: z.array(JobSchema) }));
export type WorkflowJob = z.infer<typeof JobSchema>;

const RepoSchema = z.compile(
  z.looseObject({
    full_name: z.string(),
    default_branch: z.string(),
    stargazers_count: z.number(),
    open_issues_count: z.number(),
    html_url: z.string(),
    parent: z.optional(z.looseObject({ full_name: z.string() })),
  }),
);
export type RepoInfo = z.infer<typeof RepoSchema>;

const PullSchema = z.looseObject({
  number: z.number(),
  title: z.string(),
  url: z.string(),
  isDraft: z.boolean(),
  updatedAt: z.string(),
  repository: z.looseObject({ nameWithOwner: z.string() }),
  author: z.nullish(z.looseObject({ login: z.string() })),
  mergeable: z.optional(z.string()),
  commits: z.optional(
    z.looseObject({
      nodes: z.array(
        z.looseObject({
          commit: z.looseObject({ statusCheckRollup: z.nullish(z.looseObject({ state: z.string() })) }),
        }),
      ),
    }),
  ),
});
export type PullRequest = z.infer<typeof PullSchema>;

const GraphQlBody = z.compile(
  z.looseObject({
    data: z.nullish(z.record(z.string(), z.unknown())),
    errors: z.optional(z.array(z.looseObject({ message: z.string() }))),
  }),
);
const TagName = z.compile(z.looseObject({ tag_name: z.string() }));
const CommitSha = z.compile(z.looseObject({ sha: z.string() }));
const CreatedPull = z.compile(z.looseObject({ html_url: z.string() }));
const BranchPulls = z.compile(
  z.array(
    z.looseObject({
      number: z.number(),
      html_url: z.string(),
      state: z.string(),
      title: z.string(),
      body: z.nullish(z.string()),
      merged_at: z.nullish(z.string()),
    }),
  ),
);
const PullSearch = z.compile(z.looseObject({ nodes: z.array(z.union([PullSchema, z.looseObject({})])) }));

export const RELEASES_PER_PAGE = 50;

const FAILED_CONCLUSIONS = new Set(["failure", "timed_out", "startup_failure"]);

/** Cancelled, skipped and neutral runs aren't failures; a run that timed out or couldn't start is. */
export const runFailed = (run: { conclusion?: string | null }) => FAILED_CONCLUSIONS.has(run.conclusion ?? "");

export type CheckState = "success" | "failure" | "pending" | "none";

export function checkState(pull: PullRequest): CheckState {
  const state = pull.commits?.nodes[0]?.commit.statusCheckRollup?.state;
  if (!state) return "none";
  if (state === "SUCCESS") return "success";
  if (state === "FAILURE" || state === "ERROR") return "failure";
  return "pending";
}

export function toRelease(raw: z.infer<typeof ReleaseSchema>): Release {
  return {
    tag: raw.tag_name,
    name: raw.name ?? raw.tag_name,
    body: raw.body ?? "",
    draft: raw.draft,
    prerelease: raw.prerelease,
    publishedAt: raw.published_at ?? undefined,
    url: raw.html_url,
  };
}

const PULL_FIELDS = `... on PullRequest {
  number title url isDraft updatedAt mergeable
  repository { nameWithOwner }
  author { login }
  commits(last: 1) { nodes { commit { statusCheckRollup { state } } } }
}`;

const MatchingRefs = z.array(z.looseObject({ ref: z.string(), object: z.looseObject({ sha: z.string() }) }));

export interface RateLimit {
  limit: number;
  remaining: number;
}

export function createGitHub(options: {
  fetch: typeof globalThis.fetch;
  token?: string;
  /** Called when GitHub answers 401; a different token is tried once. */
  renewToken?: (rejected: string) => Promise<string | undefined>;
  /** ETag cache for GETs: a 304 answer does not count against the rate limit. */
  cache?: HttpCache;
}) {
  const API = "https://api.github.com";
  let token = options.token;
  const headers = (extra: HeadersInit | undefined) => {
    const merged = new Headers(extra);
    merged.set("accept", "application/vnd.github+json");
    merged.set("x-github-api-version", "2022-11-28");
    if (token) merged.set("authorization", `Bearer ${token}`);
    return merged;
  };

  async function request(path: string, init: RequestInit = {}): Promise<Response> {
    const send = () =>
      fetchWithRetry(options.fetch, path.startsWith("http") ? path : `${API}${path}`, {
        ...init,
        headers: headers(init.headers),
      });
    const sentToken = token;
    let response = await send();
    if (response.status === 401 && sentToken && options.renewToken) {
      const renewed = await options.renewToken(sentToken);
      if (renewed && renewed !== sentToken) {
        token = renewed;
        response = await send();
      }
    }
    if (response.status === 304) return response;
    if (!response.ok) {
      const limited = response.status === 403 && response.headers.get("x-ratelimit-remaining") === "0";
      const text = await response.text().catch(() => "");
      const message = limited
        ? "GitHub rate limit reached. Add a token in Settings to raise it."
        : `GitHub ${response.status}: ${errorText(text) ?? response.statusText}`;
      throw new GitHubError(message, response.status, limited);
    }
    return response;
  }

  async function cachedText(path: string): Promise<string> {
    const key = `github:${path}`;
    const cached = await options.cache?.get(key);
    const response = await request(path, cached?.etag ? { headers: { "if-none-match": cached.etag } } : {});
    if (response.status === 304 && cached) return cached.body;
    const body = await response.text();
    const etag = response.headers.get("etag");
    if (etag) await options.cache?.set(key, { etag, body });
    return body;
  }

  async function json<S extends z.ZodMiniType>(path: string, schema: S, init?: RequestInit): Promise<z.input<S>> {
    const data: unknown =
      !init?.method || init.method === "GET"
        ? JSON.parse(await cachedText(path))
        : await (await request(path, init)).json();
    if (!z.validate(schema, data)) throw new GitHubError(`Unexpected response from ${path}`, 200);
    return data;
  }

  async function graphql(query: string, variables: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    if (!token) throw new GitHubError("A GitHub token is required for this view.", 401);
    const body = await json("/graphql", GraphQlBody, { method: "POST", body: JSON.stringify({ query, variables }) });
    if (body.errors?.length && !body.data) throw new GitHubError(body.errors[0]?.message ?? "GraphQL error", 200);
    return body.data ?? {};
  }

  async function searchPulls(query: string, first = 50): Promise<PullRequest[]> {
    const data = await graphql(
      `query($q: String!, $first: Int!) { search(query: $q, type: ISSUE, first: $first) { nodes { ${PULL_FIELDS} } } }`,
      { q: query, first },
    );
    const search = data.search;
    if (!z.validate(PullSearch, search)) return [];
    return search.nodes.filter((node): node is PullRequest => "number" in node);
  }

  return {
    hasToken: Boolean(options.token),
    request,
    graphql,

    releases: async (owner: string, repo: string, page = 1) =>
      (
        await json(
          `/repos/${owner}/${repo}/releases?per_page=${RELEASES_PER_PAGE}${page > 1 ? `&page=${page}` : ""}`,
          Releases,
        )
      ).map(toRelease),

    /** Latest release tag and the commit it points at, for SHA-pinned workflow actions. */
    async latestRelease(owner: string, repo: string): Promise<{ tag: string; sha?: string } | undefined> {
      const release = await json(`/repos/${owner}/${repo}/releases/latest`, TagName).catch((error: unknown) => {
        if (error instanceof GitHubError && error.status === 404) return undefined;
        throw error;
      });
      if (!release) return undefined;
      const commit = await json(`/repos/${owner}/${repo}/commits/${encodeURIComponent(release.tag_name)}`, CommitSha);
      return { tag: release.tag_name, sha: commit.sha };
    },

    repo: (owner: string, repo: string) => json(`/repos/${owner}/${repo}`, RepoSchema),

    /** Every branch head as `name → sha`; undefined past one page, where the list could be incomplete. */
    async branchHeads(repo: string): Promise<Map<string, string> | undefined> {
      const refs = await json(`/repos/${repo}/git/matching-refs/heads?per_page=100`, MatchingRefs);
      if (refs.length >= 100) return undefined;
      return new Map(refs.map((r) => [r.ref.replace(/^refs\/heads\//, ""), r.object.sha]));
    },

    /** REST budget straight from GitHub, like `gh api rate_limit`; free, so it never spends what it reports. */
    async rateLimit(): Promise<RateLimit> {
      const data: unknown = await (await request("/rate_limit")).json();
      if (!z.validate(RateLimitBody, data)) throw new GitHubError("Unexpected response from /rate_limit", 200);
      const { limit, remaining } = data.resources.core;
      return { limit, remaining };
    },

    notifications: () => json("/notifications?per_page=50", Notifications),
    markNotificationRead: (id: string) => request(`/notifications/threads/${id}`, { method: "PATCH" }),
    markNotificationDone: (id: string) => request(`/notifications/threads/${id}`, { method: "DELETE" }),
    markAllNotificationsRead: () => request("/notifications", { method: "PUT", body: JSON.stringify({}) }),

    reviewRequests: () => searchPulls("is:pr is:open archived:false review-requested:@me"),
    myPulls: () => searchPulls("is:pr is:open archived:false author:@me"),
    botPulls: (repos: string[]) =>
      repos.length === 0
        ? Promise.resolve([])
        : searchPulls(
            `is:pr is:open archived:false author:app/dependabot author:app/renovate ${repos.map((r) => `repo:${r}`).join(" ")}`,
            100,
          ),
    createPull: (
      repo: string,
      input: { title: string; head: string; head_repo?: string; base: string; body: string },
    ) => json(`/repos/${repo}/pulls`, CreatedPull, { method: "POST", body: JSON.stringify(input) }),
    updatePull: (repo: string, number: number, input: { title?: string; body: string }) =>
      json(`/repos/${repo}/pulls/${number}`, CreatedPull, { method: "PATCH", body: JSON.stringify(input) }),

    /** Pull requests whose head is `owner:branch`, newest first, open or not. */
    pullsForBranch: (repo: string, head: string) =>
      json(`/repos/${repo}/pulls?state=all&per_page=5&head=${encodeURIComponent(head)}`, BranchPulls),

    openPullBranches: async (repo: string) =>
      (await json(`/repos/${repo}/pulls?state=open&per_page=100`, OpenPulls)).map((pull) => pull.head.ref),

    workflowRuns: async (repo: string, branch?: string) =>
      (
        await json(
          `/repos/${repo}/actions/runs?per_page=40${branch ? `&branch=${encodeURIComponent(branch)}` : ""}`,
          Runs,
        )
      ).workflow_runs,
    runJobs: async (repo: string, runId: number) =>
      (await json(`/repos/${repo}/actions/runs/${runId}/jobs`, Jobs)).jobs,
    jobLog: async (repo: string, jobId: number) => (await request(`/repos/${repo}/actions/jobs/${jobId}/logs`)).text(),
    rerunFailed: (repo: string, runId: number) =>
      request(`/repos/${repo}/actions/runs/${runId}/rerun-failed-jobs`, { method: "POST" }),
  };
}

export type GitHub = ReturnType<typeof createGitHub>;

const sgr = (codes: string, text: string) => `\x1b[${codes}m${text}\x1b[0m`;
const COMMAND_STYLE: Record<string, (text: string) => string> = {
  error: (text) => sgr("1;31", `Error: ${text}`),
  warning: (text) => sgr("33", `Warning: ${text}`),
  notice: (text) => sgr("36", `Notice: ${text}`),
  command: (text) => sgr("36", text),
  debug: (text) => sgr("2", text),
  section: (text) => sgr("1", text),
};

/** Turns Actions' `##[group]`/`##[error]` markers into styled lines, the way GitHub shows a step's log. */
export function readableActionsLog(log: string): string {
  let inGroup = false;
  const out: string[] = [];
  for (const line of log.split("\n")) {
    // An action's inner steps: their names head the output, their ids and timings are noise.
    if (line.startsWith("##[end-action ")) continue;
    const inner = /^##\[start-action display=(.*);id=[^;]*\]$/.exec(line)?.[1];
    if (inner !== undefined) {
      out.push("", sgr("1", inner));
      continue;
    }
    const [, command = "", text = ""] = /^##\[(\w+)\](.*)$/.exec(line) ?? [];
    const style = COMMAND_STYLE[command];
    if (command === "group") {
      inGroup = true;
      if (out.length > 0) out.push("");
      out.push(sgr("1", text));
    } else if (command === "endgroup") inGroup = false;
    else if (style) out.push(style(text));
    // A step's inputs and env sit inside its group: dimmed, like GitHub's folded step header.
    else out.push(inGroup ? sgr("2", line) : line);
  }
  return out.join("\n");
}
