import type { WorkflowJob } from "./github";

type ApiStep = NonNullable<WorkflowJob["steps"]>[number];

export interface StepLog {
  number: number;
  name: string;
  conclusion?: string | null;
  seconds?: number;
  log: string;
  /** Steps that ran at the same time: GitHub mixes their output without saying which line is whose. */
  mixedWith: string[];
}

interface Line {
  at: number;
  text: string;
}

const MAX_LINES = 2000;
const SECOND = 1000;
/** The row GitHub adds after the steps of a `parallel:` block, spanning all of them. */
const PARALLEL_GROUP = "Parallel group";

function parseLines(log: string): Line[] {
  let at = 0;
  return log
    .replace(/^﻿/, "")
    .trimEnd()
    .split(/\r?\n/)
    .map((raw) => {
      const match = /^(\d{4}-\d{2}-\d{2}T[\d:.]+Z) ?/.exec(raw);
      if (match?.[1]) at = Date.parse(match[1]);
      return { at, text: match ? raw.slice(match[0].length) : raw };
    });
}

/** Lines that can begin a step. An action's own inner steps sit between start-action and end-action. */
function stepStarts(lines: Line[]): Set<number> {
  const starts = new Set<number>();
  let depth = 0;
  for (const [index, { text }] of lines.entries()) {
    if (text.startsWith("##[start-action ")) depth++;
    else if (text.startsWith("##[end-action ")) depth--;
    else if (depth <= 0 && /^(##\[group\]Run |Post job cleanup\.|Cleaning up orphan processes)/.test(text))
      starts.add(index);
  }
  return starts;
}

const startOf = (step: ApiStep) => Date.parse(step.started_at ?? "");
const endOf = (step: ApiStep) => Date.parse(step.completed_at ?? "");

/** Steps that ran one after another, each parallel block folded into one unit. */
function sequentialUnits(steps: ApiStep[]): ApiStep[][] {
  const units: ApiStep[][] = [];
  for (const step of steps) {
    if (step.name !== PARALLEL_GROUP) {
      units.push([step]);
      continue;
    }
    const members: ApiStep[] = [];
    while (units.at(-1)?.every((s) => startOf(s) >= startOf(step) && endOf(s) <= endOf(step)))
      members.unshift(...(units.pop() ?? []));
    units.push(members.length > 0 ? members : [step]);
  }
  return units;
}

/**
 * Parallel steps print their command headers first, in step order. With exactly one per step they can be told apart;
 * returns whose header each line is in.
 */
function headerOwners(lines: Line[], steps: number): Map<Line, number> {
  const owners = new Map<Line, number>();
  const starts = [...stepStarts(lines)];
  if (starts.length !== steps) return owners;
  for (const [owner, start] of starts.entries()) {
    const end = lines.findIndex((l, i) => i >= start && l.text === "##[endgroup]");
    for (const line of lines.slice(start, end + 1)) owners.set(line, owner);
  }
  return owners;
}

function capped(lines: Line[]): string {
  const hidden = lines.length - MAX_LINES;
  const shown = hidden > 0 ? lines.slice(hidden) : lines;
  return [...(hidden > 0 ? [`… ${hidden} earlier lines, on GitHub`] : []), ...shown.map((l) => l.text)].join("\n");
}

/**
 * Splits a job's log into its steps. GitHub only serves one log per job, and step times are whole seconds, so a step
 * begins at the first line in its second that looks like a step's first line.
 */
export function splitJobLog(log: string, steps: ApiStep[]): StepLog[] {
  const lines = parseLines(log);
  const starts = stepStarts(lines);
  // Skipped steps print nothing and their times say nothing.
  const units = sequentialUnits(steps.filter((s) => s.conclusion !== "skipped" && !Number.isNaN(startOf(s))));
  const begins: number[] = [];
  for (const unit of units) {
    const [first] = unit;
    const previous = begins.at(-1);
    if (previous === undefined || !first) {
      begins.push(0);
      continue;
    }
    const from = lines.findIndex((l, i) => i > previous && l.at >= startOf(first));
    const limit = Math.max(...unit.map(endOf)) + SECOND;
    const marker = lines.findIndex((l, i) => from >= 0 && i >= from && l.at < limit && starts.has(i));
    begins.push(marker >= 0 ? marker : from >= 0 ? from : lines.length);
  }
  const logs = new Map<number, Pick<StepLog, "log" | "mixedWith">>();
  for (const [index, unit] of units.entries()) {
    const own = lines.slice(begins[index], begins[index + 1]);
    const owners = unit.length > 1 ? headerOwners(own, unit.length) : undefined;
    for (const [position, step] of unit.entries()) {
      const during = owners
        ? own.filter(
            (l) => l.at >= startOf(step) && l.at < endOf(step) + SECOND && (owners.get(l) ?? position) === position,
          )
        : own;
      logs.set(step.number, {
        log: capped(during),
        mixedWith: unit
          .filter((s) => s !== step && startOf(s) <= endOf(step) && endOf(s) >= startOf(step))
          .map((s) => s.name),
      });
    }
  }
  const shown = new Set(units.flat());
  return steps
    .filter((s) => s.name !== PARALLEL_GROUP || shown.has(s))
    .map((step) => ({
      number: step.number,
      name: step.name,
      conclusion: step.conclusion,
      seconds: logs.has(step.number) ? Math.max(0, (endOf(step) - startOf(step)) / SECOND) || 0 : undefined,
      ...(logs.get(step.number) ?? { log: "", mixedWith: [] }),
    }));
}
