import { Link } from "@tanstack/react-router";
import { CircleCheck, CircleDot, CircleMinus, CircleX, Square } from "lucide-react";
import { lazy, Suspense, useState, type ReactNode } from "react";
import { useProcessList } from "@/app/queries";
import { useApp } from "@/app/services";
import { display } from "@/engine/pm";
import type { Activity } from "@/services/home-panels";
import type { ManagedProcess } from "@/services/processes";
import { IconButton } from "@/ui/button";
import { openExternal } from "@/ui/external";
import { Card } from "@/ui/layout";
import { TimeAgo } from "@/ui/time";

const ProcessDialog = lazy(() => import("@/modules/process-dialog").then((m) => ({ default: m.ProcessDialog })));

const ROW = "group flex h-9 items-center gap-2.5 border-b border-line pr-2 pl-3 last:border-b-0 hover:bg-hover";

function Panel({
  title,
  to,
  empty,
  children,
}: {
  title: string;
  to: "/repos" | "/scripts";
  /** Shown instead of rows when there are none. */
  empty?: string;
  children: ReactNode;
}) {
  return (
    <section aria-label={title} className="flex min-w-0 flex-col gap-2">
      <h2 className="text-sm font-medium text-muted">
        <Link to={to} className="hover:text-fg">
          {title}
        </Link>
      </h2>
      <Card className="overflow-hidden">
        {empty ? <p className="flex h-9 items-center px-3 text-faint">{empty}</p> : children}
      </Card>
    </section>
  );
}

function Age({ value }: { value: string | number }) {
  return (
    <span className="w-20 shrink-0 text-right text-sm">
      <TimeAgo value={value} />
    </span>
  );
}

const STATE_ICON = {
  ok: { Icon: CircleCheck, color: "text-ok" },
  bad: { Icon: CircleX, color: "text-bad" },
  running: { Icon: CircleDot, color: "text-info" },
  neutral: { Icon: CircleMinus, color: "text-muted" },
};

function ActivityRow({ item }: { item: Activity }) {
  const { Icon, color } = STATE_ICON[item.state];
  const url = item.url;
  const what = `${item.kind === "ci" ? "CI" : "Deploy"} ${item.label === "deployed" ? "ready" : item.label}`;
  const content = (
    <>
      <Icon className={`size-3.5 shrink-0 ${color}`} aria-hidden="true" />
      <span className="max-w-[45%] shrink-0 truncate font-medium">{item.name}</span>
      <span className="min-w-0 flex-1 truncate text-sm text-faint">{item.detail}</span>
      <span className={`shrink-0 text-sm ${item.state === "bad" ? "text-bad" : "text-muted"}`}>{what}</span>
      <Age value={item.at} />
    </>
  );
  if (!url) return <div className={ROW}>{content}</div>;
  return (
    <button type="button" className={`${ROW} w-full text-left`} onClick={() => openExternal(url)}>
      {content}
    </button>
  );
}

export function ActivityPanel({ activity }: { activity: Activity[] }) {
  return (
    <Panel title="CI and deploys" to="/repos" empty={activity.length === 0 ? "No runs yet" : undefined}>
      {activity.map((item) => (
        <ActivityRow key={item.key} item={item} />
      ))}
    </Panel>
  );
}

function RunningRow({ proc, onOpen }: { proc: ManagedProcess; onOpen: () => void }) {
  const { processes } = useApp();
  return (
    <div className={ROW}>
      <span className="size-2 shrink-0 rounded-full bg-ok" />
      <button type="button" onClick={onOpen} className="flex min-w-0 flex-1 items-baseline gap-2 text-left">
        <span className="max-w-[70%] shrink-0 truncate font-medium">{proc.label}</span>
        <span className="truncate font-mono text-xs text-faint">{display(proc.command)}</span>
      </button>
      <Age value={proc.startedAt} />
      <IconButton
        size="sm"
        label={`Stop ${proc.label}`}
        icon={<Square className="size-3" />}
        onClick={() => processes.stop(proc.id)}
      />
    </div>
  );
}

export function RunningPanel() {
  const running = useProcessList().filter((p) => p.running);
  const [shown, setShown] = useState<string>();
  return (
    <>
      <Panel title="Running now" to="/scripts" empty={running.length === 0 ? "Nothing running" : undefined}>
        {running.map((proc) => (
          <RunningRow key={proc.id} proc={proc} onOpen={() => setShown(proc.id)} />
        ))}
      </Panel>
      {shown ? (
        <Suspense fallback={null}>
          <ProcessDialog processId={shown} onClose={() => setShown(undefined)} onRestarted={setShown} />
        </Suspense>
      ) : null}
    </>
  );
}
