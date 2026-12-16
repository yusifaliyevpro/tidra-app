import { useMutation, useQueryClient } from "@tanstack/react-query";
import { createFileRoute, Link } from "@tanstack/react-router";
import { cn } from "cn";
import { RefreshCw } from "lucide-react";
import type { ReactNode } from "react";
import { useHome, useJobs } from "@/app/queries";
import { useServices } from "@/app/services";
import { GitHubLimit } from "@/modules/github-limit";
import { ActivityPanel, RunningPanel } from "@/modules/home/panels";
import type { HomeSummary } from "@/services/home";
import { Button } from "@/ui/button";
import { ErrorBoundary } from "@/ui/error-boundary";
import { Empty, Page } from "@/ui/layout";
import { SegmentBar, type Segment } from "@/ui/meter";
import { TimeAgo } from "@/ui/time";
import { toastError } from "@/ui/toast";

export const Route = createFileRoute("/")({ component: Home });

function Home() {
  const { data: home } = useHome();
  return (
    <Page
      title="Home"
      actions={
        <>
          <GitHubLimit className="mr-1 text-xs text-faint" />
          <LastChecked />
          <CheckAll />
        </>
      }
    >
      {home ? <Dashboard home={home} /> : <DashboardSkeleton />}
    </Page>
  );
}

function LastChecked() {
  const { data: jobs = [] } = useJobs();
  const last = Math.max(0, ...jobs.map((j) => j.lastRun ?? 0));
  if (last === 0) return null;
  return (
    <span className="mr-1 text-sm text-faint">
      Checked <TimeAgo value={last} />
    </span>
  );
}

function CheckAll() {
  const svc = useServices();
  const queryClient = useQueryClient();
  const { data: jobs = [] } = useJobs();
  const run = useMutation({
    mutationFn: async () => {
      await svc.scheduler.runAll();
      await queryClient.invalidateQueries();
    },
    onError: toastError,
  });
  const busy = run.isPending || jobs.some((j) => j.running);
  return (
    <Button size="sm" icon={<RefreshCw className="size-3.5" />} loading={busy} onClick={() => run.mutate()}>
      Check all
    </Button>
  );
}

function Dashboard({ home }: { home: HomeSummary }) {
  if (home.projects === 0) {
    return (
      <Empty
        title="No projects"
        action={
          <Link to="/projects" className="text-accent-text hover:underline">
            Add projects
          </Link>
        }
      />
    );
  }
  return (
    <div className="mx-auto flex max-w-[1080px] flex-col gap-8 px-7 py-6">
      <ErrorBoundary>
        <Summary home={home} />
      </ErrorBoundary>
      <div className="grid grid-cols-2 items-start gap-6">
        <ErrorBoundary>
          <ActivityPanel activity={home.activity} />
        </ErrorBoundary>
        <ErrorBoundary>
          <RunningPanel />
        </ErrorBoundary>
      </div>
    </div>
  );
}

function Figure({
  to,
  label,
  value,
  tone,
  children,
}: {
  to: "/projects" | "/security" | "/repos" | "/inbox";
  label: string;
  value: number;
  tone?: "bad";
  children?: ReactNode;
}) {
  return (
    <Link
      to={to}
      className="flex flex-col gap-1.5 border-l border-line px-4 py-3.5 transition-colors duration-[80ms] first:border-l-0 hover:bg-hover"
    >
      <span className="text-sm text-muted">{label}</span>
      <span
        className={cn(
          "text-xl font-medium tracking-[-0.01em] tabular",
          value === 0 ? "text-ghost" : tone === "bad" ? "text-bad" : "text-fg",
        )}
      >
        {value}
      </span>
      <span className="h-1">{value > 0 ? children : null}</span>
    </Link>
  );
}

function Summary({ home }: { home: HomeSummary }) {
  const { major, minor, patch } = home.updates;
  const s = home.security.bySeverity;
  const updates: Segment[] = [
    { value: major, color: "bg-bad", label: "major" },
    { value: minor, color: "bg-warn", label: "minor" },
    { value: patch, color: "bg-ok", label: "patch" },
  ];
  const advisories: Segment[] = [
    { value: s.critical + s.high, color: "bg-bad", label: "high or critical" },
    { value: s.moderate, color: "bg-warn", label: "moderate" },
    { value: s.low, color: "bg-ghost", label: "low" },
  ];
  return (
    <div className="grid grid-cols-4 overflow-hidden rounded-lg border border-line bg-surface">
      <Figure to="/projects" label="Outdated" value={major + minor + patch}>
        <SegmentBar segments={updates} />
      </Figure>
      <Figure
        to="/security"
        label="Advisories"
        value={home.security.total}
        tone={s.critical + s.high > 0 ? "bad" : undefined}
      >
        <SegmentBar segments={advisories} />
      </Figure>
      <Figure to="/repos" label="CI failing" value={home.ci.failing.length} tone="bad" />
      <Figure to="/inbox" label="Review requests" value={home.reviewRequests} />
    </div>
  );
}

function DashboardSkeleton() {
  return (
    <div className="mx-auto flex max-w-[1080px] appear-late flex-col gap-8 px-7 py-6">
      <div className="h-[92px] rounded-lg border border-line bg-surface" />
      <div className="grid grid-cols-2 gap-6">
        <div className="h-80 rounded-lg border border-line bg-surface" />
        <div className="h-80 rounded-lg border border-line bg-surface" />
      </div>
    </div>
  );
}
