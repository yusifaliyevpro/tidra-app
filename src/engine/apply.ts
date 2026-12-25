import { bumpSubject } from "./bump-subject";
import type { CratePick } from "./cargo";
import { createGit, GitError } from "./git";
import type { Io, OutputStream } from "./io";
import { editCatalogs, editManifest, type CatalogEdit, type ManifestEdit } from "./manifest";
import type { OutdatedEntry } from "./outdated";
import { join, relative } from "./path";
import { addCommand, display, installCommand, pinCrateCommand, type AddField, type Check, type Command } from "./pm";
import { formatSpec, rangeStyle } from "./spec";
import { loadWorkspace, type Workspace } from "./workspace";

export interface Selection {
  entry: OutdatedEntry;
  version: string;
}

export interface FileChange {
  path: string;
  before: string;
  after: string;
}

/**
 * The package.json key for a dependency: its own name, or an alias whose `npm:` spec points at it. Matching on the
 * spec alone would confuse packages that share a version, like a family of `@tiptap/*` packages all at 3.32.0.
 */
export function manifestKey(deps: Record<string, string> | undefined, name: string, spec: string): string | undefined {
  if (!deps) return undefined;
  if (deps[name] === spec) return name;
  return Object.entries(deps).find(([, value]) => value === spec && value.startsWith(`npm:${name}@`))?.[0];
}

/** Computes every file rewrite for the selection. Peer ranges are left alone; they describe consumers, not this project. */
export function planFileChanges(workspace: Workspace, selections: Selection[]): FileChange[] {
  const manifestEdits = new Map<string, ManifestEdit[]>();
  const importers = new Map(workspace.importers.map((i) => [i.path, i]));
  const catalogEdits: CatalogEdit[] = [];

  for (const { entry, version } of selections) {
    if (entry.catalog) {
      catalogEdits.push({
        catalog: entry.catalog,
        name: entry.name,
        value: formatSpec(entry.range, version, workspace.saveExact),
      });
      continue;
    }
    for (const usage of entry.usages) {
      if (usage.field === "peerDependencies") continue;
      const importer = importers.get(usage.importer);
      if (!importer) continue;
      const key = manifestKey(importer.manifest[usage.field], entry.name, usage.spec);
      if (!key) continue;
      const edits = manifestEdits.get(importer.manifestPath) ?? [];
      edits.push({ field: usage.field, name: key, value: formatSpec(usage.spec, version, workspace.saveExact) });
      manifestEdits.set(importer.manifestPath, edits);
    }
  }

  const changes: FileChange[] = [];
  for (const importer of workspace.importers) {
    const edits = manifestEdits.get(importer.manifestPath);
    if (!edits) continue;
    const after = editManifest(importer.manifestText, edits);
    if (after !== importer.manifestText)
      changes.push({ path: importer.manifestPath, before: importer.manifestText, after });
  }
  if (catalogEdits.length > 0 && workspace.workspaceYaml) {
    const { path, text } = workspace.workspaceYaml;
    const after = editCatalogs(text, catalogEdits);
    if (after !== text) changes.push({ path, before: text, after });
  }
  return changes;
}

export interface AddStep {
  /** Importer folder relative to the workspace root, "." for the root. */
  importer: string;
  command: Command;
}

/**
 * The package-manager commands that apply the selection: one `add` per importer, dependency field and pin style, so
 * the manager writes package.json and the lockfile itself. Catalog entries are not covered; they live in the catalog.
 */
export function planAddCommands(workspace: Workspace, selections: Selection[]): AddStep[] {
  const groups = new Map<string, { importer: string; field: AddField; exact: boolean; specs: string[] }>();
  const importers = new Map(workspace.importers.map((i) => [i.path, i]));
  for (const { entry, version } of selections) {
    if (entry.catalog) continue;
    for (const usage of entry.usages) {
      if (usage.field === "peerDependencies") continue;
      const importer = importers.get(usage.importer);
      const key = manifestKey(importer?.manifest[usage.field], entry.name, usage.spec);
      if (!key) continue;
      const spec = formatSpec(usage.spec, version, workspace.saveExact);
      const exact = rangeStyle(spec) === "exact";
      const id = `${usage.importer}\u0000${usage.field}\u0000${exact}`;
      const group = groups.get(id) ?? { importer: usage.importer, field: usage.field, exact, specs: [] };
      group.specs.push(`${key}@${spec}`);
      groups.set(id, group);
    }
  }
  return [...groups.values()].map(({ importer, field, exact, specs }) => ({
    importer,
    command: addCommand(workspace.pm, specs, field, {
      exact,
      inWorkspaceRoot: importer === "." && workspace.importers.length > 1,
    }),
  }));
}

const cratePicks = (selections: Selection[]): CratePick[] =>
  selections.map(({ entry, version }) => ({ name: entry.name, range: entry.range, catalog: entry.catalog, version }));

/** Tidra edits Cargo.toml itself: `cargo add` can't reach `[workspace.dependencies]` and rewrites loose requirements. */
async function planChanges(workspace: Workspace, selections: Selection[]): Promise<FileChange[]> {
  if (!workspace.cargo) return planFileChanges(workspace, selections);
  const { planCargoEdits } = await import("./cargo");
  return planCargoEdits(workspace, cratePicks(selections));
}

/** Moves Cargo.lock to exactly the picked versions; cargo alone would take the newest each requirement allows. */
async function lockCrates(
  io: Io,
  workspace: Workspace,
  selections: Selection[],
  manifestsChanged: boolean,
  exec: (command: Command) => Promise<void>,
) {
  if (manifestsChanged || !workspace.pm.lockfile) await exec(installCommand(workspace.pm));
  const { cargoRange, declarationsOf, formatCargoReq } = await import("./cargo");
  for (const pick of cratePicks(selections)) {
    // Read again every time: pinning one crate can move another.
    // react-doctor-disable-next-line react-doctor/async-await-in-loop
    const fresh = await loadWorkspace(io, workspace.root);
    const locked = declarationsOf(workspace, pick).map(({ importer, req }) =>
      fresh.lockfile.installed(importer, pick.name, cargoRange(formatCargoReq(req, pick.version))),
    );
    for (const installed of new Set(locked)) {
      // react-doctor-disable-next-line react-doctor/async-await-in-loop -- both rewrite Cargo.lock
      if (installed && installed !== pick.version) await exec(pinCrateCommand(pick.name, pick.version, installed));
    }
  }
}

/** Runs a command from the project root against `importer`'s folder, with the package manager's own flag. */
function inImporter(command: Command, importer: string): Command {
  if (importer === ".") return command;
  if (command.program === "pnpm") return { ...command, args: ["-C", importer, ...command.args] };
  if (command.program === "npm") return { ...command, args: [...command.args, "--prefix", importer] };
  return { ...command, args: ["--cwd", importer, ...command.args] };
}

/** The update as commands to paste into a terminal at the project root, to run it somewhere else. */
export async function updateScript(workspace: Workspace, selections: Selection[]): Promise<string> {
  if (workspace.cargo) return cargoUpdateScript(workspace, selections);
  const catalog = selections.filter((s) => s.entry.catalog);
  const adds = planAddCommands(workspace, selections).map(({ importer, command }) =>
    display(inImporter(command, importer)),
  );
  return [
    ...catalog.map(({ entry, version }) => `# Set ${entry.name} to ${version} in the pnpm-workspace.yaml catalog`),
    ...adds,
    // An add installs anyway; catalog edits alone need their own install.
    ...(catalog.length > 0 && adds.length === 0 ? [display(installCommand(workspace.pm))] : []),
  ].join("\n");
}

async function cargoUpdateScript(workspace: Workspace, selections: Selection[]): Promise<string> {
  const { declarationsOf, formatCargoReq } = await import("./cargo");
  const edits = cratePicks(selections).flatMap((pick) =>
    declarationsOf(workspace, pick).flatMap(({ req, manifestPath }) => {
      const next = formatCargoReq(req, pick.version);
      return next === req ? [] : [`# Set ${pick.name} to "${next}" in ${relative(workspace.root, manifestPath)}`];
    }),
  );
  return [
    ...new Set(edits),
    ...(edits.length > 0 ? [display(installCommand(workspace.pm))] : []),
    // A changed requirement has already moved the crate off the version it was locked at.
    ...selections.map(({ entry, version }) =>
      display(pinCrateCommand(entry.name, version, edits.length > 0 ? undefined : entry.current)),
    ),
  ].join("\n");
}

/** `chore(deps): bump react 19.2.0 → 19.3.1` for one package; a summary line plus a list for several. */
export function commitMessage(selections: Selection[]): string {
  const from = ({ entry }: Selection) => entry.current ?? entry.range;
  const line = (s: Selection) => `${s.entry.name} ${from(s)} → ${s.version}`;
  if (selections.length === 1 && selections[0]) return `chore(deps): bump ${line(selections[0])}`;
  const bumps = selections.map((s) => ({ name: s.entry.name, from: from(s), to: s.version }));
  return [bumpSubject(bumps), "", ...selections.map((s) => `- ${line(s)}`)].join("\n");
}

/** Stops after the checks: committing is always the user's click. */
export const UPDATE_STEPS = ["preflight", "write", "install", "checks"] as const;
export type UpdateStep = (typeof UPDATE_STEPS)[number];
export type StepState = "running" | "done" | "skipped" | "failed";

export interface UpdateOptions {
  checks: Check[];
  onStep?: (step: UpdateStep, state: StepState, detail?: string) => void;
  onOutput?: (chunk: string, stream: OutputStream) => void;
  signal?: AbortSignal;
}

export interface UpdateResult {
  ok: boolean;
  failedStep?: UpdateStep;
  error?: string;
  previousBranch?: string;
  createdBranch?: string;
  /** The message Commit uses for this update's changes. */
  message?: string;
  changes: FileChange[];
  /** Files the update touched, relative to the project root, for revert. */
  touched: string[];
  /** Touched files that already had uncommitted edits: revert writes these back instead of restoring HEAD. */
  restore?: { path: string; text: string }[];
  /** Tracked files with uncommitted edits before the update that it didn't touch: left out of its commit. */
  otherWork?: string[];
}

/** Files an install may rewrite; their uncommitted edits are saved before the update so revert can keep them. */
const PACKAGE_FILES = new Set(["package.json", "pnpm-workspace.yaml", ".npmrc", ".yarnrc.yml"]);
const CARGO_LOCK = "Cargo.lock";
const lockfileNames = (workspace: Workspace) => (workspace.cargo ? [CARGO_LOCK] : LOCKFILE_NAMES);
const isPackageFile = (workspace: Workspace, path: string) => {
  const name = path.slice(path.lastIndexOf("/") + 1);
  if (lockfileNames(workspace).includes(name)) return true;
  return workspace.cargo ? name === "Cargo.toml" : PACKAGE_FILES.has(name);
};

const LOCKFILE_NAMES = [
  "pnpm-lock.yaml",
  "package-lock.json",
  "yarn.lock",
  "bun.lock",
  "bun.lockb",
  "npm-shrinkwrap.json",
];

export async function runUpdate(
  io: Io,
  workspace: Workspace,
  selections: Selection[],
  options: UpdateOptions,
): Promise<UpdateResult> {
  const git = createGit(io, workspace.root);
  const changes = await planChanges(workspace, selections);
  const result: UpdateResult = { ok: false, changes, touched: [], message: commitMessage(selections) };
  let step: UpdateStep = "preflight";

  const exec = async (command: Command, cwd = workspace.root) => {
    options.onOutput?.(
      `$ ${display(command)}
`,
      "stdout",
    );
    const run = await io.run(command.program, command.args, {
      cwd,
      env: { FORCE_COLOR: "1" },
      onOutput: options.onOutput,
      signal: options.signal,
    });
    if (run.code !== 0) throw new Error(`${display(command)} exited with ${run.code ?? "a signal"}`);
  };
  const begin = (next: UpdateStep, detail?: string) => {
    step = next;
    options.onStep?.(next, "running", detail);
  };
  const skip = (next: UpdateStep) => options.onStep?.(next, "skipped");
  const done = () => options.onStep?.(step, "done");
  // Rust manifests and catalogs are Tidra's to write; everything else goes through the package manager's `add`.
  const written = workspace.cargo ? changes : changes.filter((c) => c.path === workspace.workspaceYaml?.path);
  const adds = workspace.cargo ? [] : planAddCommands(workspace, selections);

  try {
    begin("preflight");
    // A Rust update inside its requirement only moves Cargo.lock.
    if (changes.length === 0 && !(workspace.cargo && selections.length > 0))
      throw new Error("Nothing to update: the selected versions are already written.");
    const status = await git.status();
    result.previousBranch = status.branch;
    // Other uncommitted work is fine; it stays out of what revert undoes.
    const dirtyBefore = new Set(status.changed > 0 ? await git.changedPaths().catch((): string[] => []) : []);
    const packageFiles = [...dirtyBefore].filter((path) => isPackageFile(workspace, path));
    // Libraries often leave Cargo.lock out of git, which then can't put it back.
    if (workspace.cargo && (await git.raw(["check-ignore", "--quiet", CARGO_LOCK])).code === 0)
      packageFiles.push(CARGO_LOCK);
    const texts = await Promise.all(packageFiles.map((path) => io.readText(join(workspace.root, path))));
    const restore = packageFiles.flatMap((path, i) => {
      const text = texts[i];
      return typeof text === "string" ? [{ path, text }] : [];
    });
    if (restore.length > 0) result.restore = restore;
    const other = [...dirtyBefore].filter((path) => !isPackageFile(workspace, path));
    if (other.length > 0) result.otherWork = other;
    done();

    result.touched = changes.map((c) => relative(workspace.root, c.path));
    if (written.length > 0) {
      begin("write");
      await Promise.all(written.map((change) => io.writeText(change.path, change.after)));
      done();
    } else skip("write");

    begin("install");
    try {
      for (const add of adds) {
        // One at a time: every add rewrites the same lockfile.
        // react-doctor-disable-next-line react-doctor/async-await-in-loop
        await exec(add.command, join(workspace.root, add.importer));
      }
      if (workspace.cargo) await lockCrates(io, workspace, selections, changes.length > 0, exec);
      else if (written.length > 0) await exec(installCommand(workspace.pm));
    } finally {
      // Also when an install fails: an earlier one may already have rewritten the lockfile, and Revert must restore it.
      const lockfiles = [...new Set([".", ...adds.map((a) => a.importer)])].flatMap((dir) =>
        lockfileNames(workspace).map((name) => (dir === "." ? name : `${dir}/${name}`)),
      );
      const planned = new Set(result.touched);
      const present = await Promise.all(lockfiles.map((path) => io.exists(join(workspace.root, path))));
      result.touched.push(...lockfiles.filter((path, i) => present[i] && !planned.has(path)));
      // The package manager may rewrite more than Tidra planned (pnpm prunes minimumReleaseAgeExclude in
      // pnpm-workspace.yaml); a tracked change that wasn't there before belongs to this update.
      const known = new Set(result.touched);
      const saved = new Set(result.restore?.map((r) => r.path));
      for (const path of await git.changedPaths().catch((): string[] => [])) {
        if (known.has(path) || (dirtyBefore.has(path) && !saved.has(path))) continue;
        known.add(path);
        result.touched.push(path);
      }
    }
    done();

    if (options.checks.length > 0) {
      begin("checks");
      for (const check of options.checks) {
        // In order, stopping at the first failure, like the project's own CI.
        // react-doctor-disable-next-line react-doctor/async-await-in-loop
        await exec(check.command);
      }
      done();
    } else skip("checks");

    result.ok = true;
  } catch (error) {
    result.failedStep = step;
    result.error = error instanceof GitError || error instanceof Error ? error.message : String(error);
    options.onStep?.(step, "failed", result.error);
  }
  return result;
}

/** Undoes an update that has not been committed: restores files as they were before it, leaves the created branch, reinstalls. */
export async function revertUpdate(
  io: Io,
  workspace: Workspace,
  result: UpdateResult,
  onOutput?: UpdateOptions["onOutput"],
) {
  const git = createGit(io, workspace.root);
  const saved = new Map(result.restore?.map((r) => [r.path, r.text]));
  const touched = new Set(result.touched);
  const fromHead = result.touched.filter((path) => !saved.has(path));
  if (fromHead.length > 0) await git.restore(fromHead);
  await Promise.all(
    [...saved]
      .filter(([path]) => touched.has(path))
      .map(([path, text]) => io.writeText(join(workspace.root, path), text)),
  );
  if (result.createdBranch && result.previousBranch) {
    await git.switchTo(result.previousBranch);
    await git.deleteBranch(result.createdBranch);
  }
  const command = installCommand(workspace.pm);
  await io.run(command.program, command.args, { cwd: workspace.root, onOutput });
}
