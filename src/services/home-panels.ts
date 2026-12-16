import type { DeployState } from "@/integrations/deploy";
import type { Tone } from "@/ui/tone";
import { defaultBranchRun, runTone } from "./ci-status";
import type { DeploysSnapshot } from "./deploys";
import type { CiSnapshot } from "./github-feed";

const PANEL_ROWS = 8;

export interface Activity {
  key: string;
  kind: "ci" | "deploy";
  name: string;
  detail?: string;
  state: "ok" | "bad" | "running" | "neutral";
  /** What the icon means, in a word: "passed", "failed". */
  label: string;
  url?: string;
  at: string;
}

const DEPLOY_STATE: Record<DeployState, Pick<Activity, "state" | "label">> = {
  ready: { state: "ok", label: "deployed" },
  building: { state: "running", label: "building" },
  queued: { state: "running", label: "queued" },
  error: { state: "bad", label: "failed" },
  canceled: { state: "neutral", label: "canceled" },
};
const RUN_STATE: Record<Tone, Activity["state"]> = {
  accent: "neutral",
  ok: "ok",
  bad: "bad",
  warn: "running",
  info: "running",
  neutral: "neutral",
};

/** Each repo's default-branch CI run and each site's latest deploy: failures first, so newer passes never hide one. */
export function recentActivity(ci: CiSnapshot | undefined, deploys: DeploysSnapshot | undefined): Activity[] {
  const runs = (ci?.entries ?? []).flatMap((entry): Activity[] => {
    const run = defaultBranchRun(entry);
    if (!run) return [];
    const { tone, label } = runTone(run);
    return [
      {
        key: `ci:${entry.repo}`,
        kind: "ci",
        name: entry.name,
        detail: run.display_title ?? run.name ?? undefined,
        state: RUN_STATE[tone],
        label: label.replaceAll("_", " "),
        url: run.html_url,
        at: run.created_at,
      },
    ];
  });
  const sites = new Map<string, Activity>();
  // Snapshots list deployments newest first, so a site's first one is its latest.
  for (const deploy of deploys?.deployments ?? []) {
    const key = `deploy:${deploy.provider}:${deploy.project}`;
    if (sites.has(key)) continue;
    sites.set(key, {
      key,
      kind: "deploy",
      name: deploy.project,
      detail: deploy.message,
      ...DEPLOY_STATE[deploy.state],
      url: deploy.url,
      at: deploy.createdAt,
    });
  }
  return [...runs, ...sites.values()]
    .toSorted((a, b) => Number(b.state === "bad") - Number(a.state === "bad") || Date.parse(b.at) - Date.parse(a.at))
    .slice(0, PANEL_ROWS);
}
