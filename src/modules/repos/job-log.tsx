import { useQuery } from "@tanstack/react-query";
import { cn } from "cn";
import { ChevronRight, CircleCheck, CircleSlash, CircleX, ExternalLink } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useServices } from "@/app/services";
import type { StepLog } from "@/integrations/actions-log";
import { runFailed, type WorkflowRun } from "@/integrations/github";
import { failedJob } from "@/services/github-feed";
import { Button } from "@/ui/button";
import { Dialog } from "@/ui/dialog";
import { openExternal } from "@/ui/external";
import { Empty, ErrorNote } from "@/ui/layout";
import { Log } from "@/ui/log";
import { Spinner } from "@/ui/spinner";

export function JobLogDialog({ repo, run, onClose }: { repo: string; run?: WorkflowRun; onClose: () => void }) {
  const svc = useServices();
  const job = useQuery({
    queryKey: ["ci-log", repo, run?.id],
    enabled: Boolean(run),
    queryFn: async () => (run ? ((await failedJob(svc, repo, run.id)) ?? null) : null),
  });
  return (
    <Dialog
      open={Boolean(run)}
      onClose={onClose}
      title={job.data ? `Failed job: ${job.data.name}` : "Failed job"}
      className="w-[960px]"
      footer={
        run ? (
          <Button icon={<ExternalLink className="size-4" />} onClick={() => openExternal(run.html_url)}>
            Open on GitHub
          </Button>
        ) : null
      }
    >
      <div className="h-[66vh]">
        {job.isPending ? (
          <div className="flex justify-center p-8">
            <Spinner />
          </div>
        ) : job.error ? (
          <ErrorNote>{job.error.message}</ErrorNote>
        ) : job.data?.steps.length ? (
          <JobSteps key={run?.id} steps={job.data.steps} />
        ) : (
          <Empty title="No steps ran" />
        )}
      </div>
    </Dialog>
  );
}

/** Every step, folded; the first failed one starts open and scrolled to, like on GitHub. */
export function JobSteps({ steps }: { steps: StepLog[] }) {
  // A job that ran out of time has a cancelled step and no failed one.
  const failed = steps.find(runFailed) ?? steps.find((s) => s.conclusion === "cancelled");
  const [open, setOpen] = useState<ReadonlySet<number>>(() => new Set(failed ? [failed.number] : []));
  const failedRow = useRef<HTMLLIElement>(null);
  useEffect(() => {
    failedRow.current?.scrollIntoView({ block: "start" });
  }, []);
  return (
    <ol className="flex flex-col pb-4">
      {steps.map((step) => (
        <li key={step.number} className="scroll-mt-1" ref={step === failed ? failedRow : undefined}>
          <Step
            step={step}
            open={open.has(step.number)}
            onToggle={() =>
              setOpen((previous) => {
                const next = new Set(previous);
                if (!next.delete(step.number)) next.add(step.number);
                return next;
              })
            }
          />
        </li>
      ))}
    </ol>
  );
}

function duration(seconds: number) {
  const minutes = Math.floor(seconds / 60);
  return minutes > 0 ? `${minutes}m ${seconds % 60}s` : `${seconds}s`;
}

function Step({ step, open, onToggle }: { step: StepLog; open: boolean; onToggle: () => void }) {
  const failed = runFailed(step);
  return (
    <>
      <button
        type="button"
        aria-expanded={open}
        disabled={!step.log}
        onClick={onToggle}
        className={cn(
          // Opaque and sticky, so a long output can be folded from anywhere inside it.
          "sticky top-0 z-10 flex h-9 w-full items-center gap-2 rounded-md bg-raised px-2 text-left",
          step.log ? "hover:text-fg" : "text-faint",
          failed || open ? "text-fg" : "text-muted",
        )}
      >
        <ChevronRight
          className={cn(
            "size-3.5 shrink-0 text-faint transition-transform",
            open && "rotate-90",
            !step.log && "invisible",
          )}
        />
        <StepIcon conclusion={step.conclusion} />
        <span className={cn("truncate", failed && "font-medium")}>{step.name}</span>
        {step.seconds === undefined ? null : (
          <span className="ml-auto shrink-0 text-sm text-faint tabular">{duration(step.seconds)}</span>
        )}
      </button>
      {open ? (
        <div className="flex flex-col gap-1.5 pb-2 pl-[30px]">
          {step.mixedWith.length > 0 ? (
            <p className="text-sm text-faint">Ran in parallel, mixed with output of {step.mixedWith.join(", ")}</p>
          ) : null}
          <Log text={step.log} />
        </div>
      ) : null}
    </>
  );
}

function StepIcon({ conclusion }: { conclusion?: string | null }) {
  if (conclusion === "success") return <CircleCheck aria-label="Passed" className="size-3.5 shrink-0 text-ok" />;
  if (runFailed({ conclusion })) return <CircleX aria-label="Failed" className="size-3.5 shrink-0 text-bad" />;
  return <CircleSlash aria-label={conclusion ?? "Did not run"} className="size-3.5 shrink-0 text-ghost" />;
}
