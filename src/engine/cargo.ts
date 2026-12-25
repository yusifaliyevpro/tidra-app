import semver from "semver";
import { parse as parseToml } from "smol-toml";
import { fingerprint, sha256 } from "./fingerprint";
import type { Io } from "./io";
import { EMPTY_LOCKFILE, isRec, rec, type LockedPackage, type Lockfile, type Rec } from "./lockfile";
import { emptyConfig } from "./npmrc";
import { dirname, join, normalize, relative } from "./path";
import { expandWorkspaceGlobs, lazyLockfile, type Importer, type Workspace } from "./workspace";

const MANIFEST = "Cargo.toml";

/** Shown where npm projects show a catalog: the requirement lives in the root manifest, not in the member. */
export const WORKSPACE_TABLE = "workspace.dependencies";

export interface CargoDependency {
  /** Crate name on crates.io, also when the manifest renames it with `package`. */
  name: string;
  /** The requirement as written, e.g. `1` or `=0.4.2`. */
  req: string;
  /** The same requirement as a semver range: cargo's bare `1.2` means `^1.2`. */
  range: string;
  importer: string;
  field: "dependencies" | "devDependencies";
  catalog?: string;
  manifestPath: string;
  /** Where the requirement sits in the manifest, e.g. `["target", "cfg(windows)", "dependencies", "ureq", "version"]`. */
  valuePath: string[];
}

export interface CargoInfo {
  dependencies: CargoDependency[];
  /** Lowest `rust-version` any member declares; newer releases may need a newer compiler than that. */
  rustVersion?: string;
}

const text = (value: unknown) => (typeof value === "string" ? value : undefined);
const strings = (value: unknown) => (Array.isArray(value) ? value.filter((v) => typeof v === "string") : []);

/** Cargo's requirement syntax as a semver range; undefined when it isn't one. */
export function cargoRange(req: string): string | undefined {
  const range = req
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean)
    .map((part) => (/^[=<>~^]/.test(part) || part.includes("*") ? part : `^${part}`))
    .join(" ");
  return range && semver.validRange(range) !== null ? range : undefined;
}

/**
 * Writes `version` as precisely as `previous` was written: `1` → `2`, `0.4.1` → `0.5.0`. A requirement that already
 * covers the version in a looser form stays as it is, and only Cargo.lock moves.
 */
export function formatCargoReq(previous: string, version: string): string {
  const target = semver.parse(version);
  if (!target) return previous;
  const simple = /^([=^~]?)\s*\d+(\.\d+)?(\.\d+)?(?:[-+][\w.+-]+)?$/.exec(previous.trim());
  if (!simple) {
    const range = cargoRange(previous);
    return range && semver.satisfies(target, range) ? previous : target.version;
  }
  const [, operator = "", minor, patch] = simple;
  if (patch !== undefined || target.prerelease.length > 0) return operator + target.version;
  return operator + (minor === undefined ? `${target.major}` : `${target.major}.${target.minor}`);
}

const parseDoc = (source: string): Rec => parseToml(source.replace(/^\uFEFF/, ""));

function readToml(source: string, path: string): Rec {
  try {
    return parseDoc(source);
  } catch (error) {
    const reason = error instanceof Error ? error.message.split("\n")[0] : String(error);
    throw new Error(`Could not read ${path}: ${reason}`, { cause: error });
  }
}

interface Declared {
  key: string;
  value: unknown;
  field: CargoDependency["field"];
  path: string[];
}

const TABLES: [string, CargoDependency["field"]][] = [
  ["dependencies", "dependencies"],
  ["build-dependencies", "dependencies"],
  ["dev-dependencies", "devDependencies"],
];

/** Every dependency entry of a manifest, `[target.'cfg(…)']` tables included. */
function declaredIn(doc: Rec): Declared[] {
  const scopes: { table: Rec; path: string[] }[] = [
    { table: doc, path: [] },
    ...Object.entries(rec(doc.target)).map(([target, value]) => ({ table: rec(value), path: ["target", target] })),
  ];
  return scopes.flatMap(({ table, path }) =>
    TABLES.flatMap(([name, field]) =>
      Object.entries(rec(table[name])).map(([key, value]) => ({ key, value, field, path: [...path, name, key] })),
    ),
  );
}

/** A crates.io requirement; path, git and other-registry dependencies have nothing to look up there. */
function registryReq(key: string, value: unknown, path: string[]) {
  if (typeof value === "string") return { name: key, req: value, valuePath: path };
  const table = rec(value);
  const req = text(table.version);
  if (!req || ["path", "git", "registry", "registry-index"].some((source) => source in table)) return undefined;
  return { name: text(table.package) ?? key, req, valuePath: [...path, "version"] };
}

interface Member {
  path: string;
  manifestPath: string;
  source: string;
  doc: Rec;
}

/** The root, what `members` matches, and path dependencies inside the folder, which cargo adds by itself. */
async function findMembers(io: Io, root: string, rootSource: string): Promise<Member[]> {
  const manifestPath = join(root, MANIFEST);
  const rootDoc = readToml(rootSource, manifestPath);
  const found = new Map<string, Member>([[".", { path: ".", manifestPath, source: rootSource, doc: rootDoc }]]);
  if (!isRec(rootDoc.workspace)) return [...found.values()];

  const excluded = strings(rootDoc.workspace.exclude).map(normalize);
  const queue = await expandWorkspaceGlobs(io, root, strings(rootDoc.workspace.members), MANIFEST);
  const pathsOf = (member: Member) =>
    declaredIn(member.doc).flatMap(({ value }) => {
      const target = isRec(value) ? text(value.path) : undefined;
      return target ? [relative(root, join(root, member.path, target))] : [];
    });
  queue.push(...pathsOf({ path: ".", manifestPath, source: rootSource, doc: rootDoc }));
  while (queue.length > 0) {
    const batch = [...new Set(queue.splice(0))].filter(
      (path) =>
        !found.has(path) &&
        !path.startsWith("..") &&
        !excluded.some((folder) => path === folder || path.startsWith(`${folder}/`)),
    );
    // react-doctor-disable-next-line react-doctor/async-await-in-loop -- each round finds the next one's folders
    const sources = await Promise.all(batch.map((path) => io.readText(join(root, path, MANIFEST))));
    for (const [index, path] of batch.entries()) {
      const source = sources[index];
      if (typeof source !== "string") continue;
      const memberManifest = join(root, path, MANIFEST);
      const member = { path, manifestPath: memberManifest, source, doc: readToml(source, memberManifest) };
      found.set(path, member);
      queue.push(...pathsOf(member));
    }
  }
  return [...found.values()].toSorted((a, b) =>
    a.path === "." ? -1 : b.path === "." ? 1 : a.path.localeCompare(b.path),
  );
}

/** Root of the workspace that `root` is a member of, when it isn't one itself: its lockfile and versions live there. */
async function parentWorkspace(io: Io, root: string): Promise<string | undefined> {
  for (let dir = dirname(root); dirname(dir) !== dir; dir = dirname(dir)) {
    // react-doctor-disable-next-line react-doctor/async-await-in-loop -- the nearest folder wins
    const source = await io.readText(join(dir, MANIFEST));
    if (source === null) continue;
    const members = await findMembers(io, dir, source).catch(() => []);
    if (members.some((member) => join(dir, member.path) === root)) return dir;
  }
  return undefined;
}

function collectDependencies(members: Member[]): CargoDependency[] {
  const [root] = members;
  const shared = rec(rec(root?.doc.workspace).dependencies);
  return members.flatMap((member) =>
    declaredIn(member.doc).flatMap(({ key, value, field, path }): CargoDependency[] => {
      const inherits = isRec(value) && value.workspace === true;
      const found = inherits
        ? registryReq(key, shared[key], ["workspace", "dependencies", key])
        : registryReq(key, value, path);
      const range = found ? cargoRange(found.req) : undefined;
      if (!found || !range) return [];
      return [
        {
          ...found,
          range,
          importer: member.path,
          field,
          catalog: inherits ? WORKSPACE_TABLE : undefined,
          manifestPath: inherits && root ? root.manifestPath : member.manifestPath,
        },
      ];
    }),
  );
}

const crateName = (member: Member | undefined) => text(rec(member?.doc.package).name);

function lowestRustVersion(members: Member[]): string | undefined {
  const inherited = text(rec(rec(members[0]?.doc.workspace).package)["rust-version"]);
  const declared = members.flatMap((member) => {
    const value = rec(member.doc.package)["rust-version"];
    return (isRec(value) ? inherited : text(value)) ?? [];
  });
  return declared
    .filter((version) => semver.coerce(version))
    .toSorted((a, b) => semver.compare(semver.coerce(a) ?? a, semver.coerce(b) ?? b))[0];
}

const CRATES_IO = /^(registry\+https:\/\/github\.com\/rust-lang\/crates\.io-index|sparse\+https:\/\/index\.crates\.io)/;

/** Cargo.lock doesn't say what is dev-only, so that follows from which declared dependencies lead to a crate. */
export function parseCargoLock(
  source: string,
  members: { path: string; name?: string }[],
  dependencies: CargoDependency[],
): Lockfile {
  interface Entry extends LockedPackage {
    published: boolean;
    needs: string[];
  }
  const doc = rec(parseToml(source));
  const entries = (Array.isArray(doc.package) ? doc.package : []).flatMap((value): Entry[] => {
    const entry = rec(value);
    const [name, version, origin] = [text(entry.name), text(entry.version), text(entry.source)];
    if (!name || !version) return [];
    return [{ name, version, dev: true, published: CRATES_IO.test(origin ?? ""), needs: strings(entry.dependencies) }];
  });
  const byName = Map.groupBy(entries, (entry) => entry.name);

  /** `name`, or `name version` when the lockfile holds several versions, sometimes with the source after it. */
  const resolve = (need: string): Entry[] => {
    const [name = "", version] = need.split(" ");
    return (byName.get(name) ?? []).filter((entry) => !version || entry.version === version);
  };
  const needsOf = new Map(
    members.map((member) => {
      const own = (byName.get(member.name ?? "") ?? []).find((entry) => !entry.published);
      return [member.path, own?.needs.flatMap(resolve) ?? []] as const;
    }),
  );
  const lockedFor = (importer: string, name: string, range: string | undefined) => {
    const candidates = (needsOf.get(importer) ?? []).filter((entry) => entry.name === name);
    return (
      candidates.find((entry) => range && semver.satisfies(entry.version, range, { includePrerelease: true })) ??
      candidates[0]
    );
  };

  const stack = dependencies
    .filter((d) => d.field === "dependencies")
    .flatMap((d) => lockedFor(d.importer, d.name, d.range) ?? []);
  const seen = new Set<Entry>();
  for (let entry = stack.pop(); entry; entry = stack.pop()) {
    if (seen.has(entry)) continue;
    seen.add(entry);
    entry.dev = false;
    stack.push(...entry.needs.flatMap(resolve));
  }

  return {
    installed: (importer, name, range) => lockedFor(importer, name, range)?.version,
    packages: entries.filter((e) => e.published).map(({ name, version, dev }) => ({ name, version, dev })),
  };
}

const AGE_UNITS: Record<string, number> = {
  second: 1 / 60,
  minute: 1,
  hour: 60,
  day: 1440,
  week: 7 * 1440,
  month: 30 * 1440,
};

export function publishAgeMinutes(value: unknown): number | undefined {
  if (value === "0") return 0;
  const match = /^(\d+)\s*(second|minute|hour|day|week|month)s?$/.exec(text(value)?.trim() ?? "");
  return match ? Number(match[1]) * (AGE_UNITS[match[2] ?? ""] ?? 0) : undefined;
}

/** `min-publish-age` from cargo's config files, the nearest folder first and the home folder last. */
async function minPublishAge(io: Io, root: string): Promise<number> {
  const folders: string[] = [];
  for (let dir = root; ; dir = dirname(dir)) {
    folders.push(join(dir, ".cargo"));
    if (dirname(dir) === dir) break;
  }
  folders.push(io.env.CARGO_HOME ?? join(io.homeDir, ".cargo"));
  const sources = await Promise.all(folders.map((folder) => io.readText(join(folder, "config.toml"))));
  const configs = sources.flatMap((source) => {
    try {
      return source === null ? [] : [rec(parseToml(source))];
    } catch {
      return [];
    }
  });
  const nearest = <T>(read: (config: Rec) => T | undefined) => configs.map(read).find((v) => v !== undefined);
  if (nearest((c) => text(rec(c.resolver)["incompatible-publish-age"])) === "allow") return 0;
  return (
    nearest((c) => publishAgeMinutes(rec(rec(c.registries)["crates-io"])["min-publish-age"])) ??
    nearest((c) => publishAgeMinutes(rec(c.registry)["global-min-publish-age"])) ??
    0
  );
}

/** What people run in a Rust project, keyed by the arguments after `cargo`. */
async function cargoScripts(io: Io, root: string, doc: Rec): Promise<Record<string, string>> {
  const runs = Array.isArray(doc.bin) || (await io.exists(join(root, "src/main.rs")));
  const names = [...(runs ? ["run"] : []), "build", "build --release", "test", "clippy --all-targets", "fmt"];
  return Object.fromEntries(names.map((name) => [name, `cargo ${name}`]));
}

export async function loadCargoWorkspace(io: Io, root: string): Promise<Workspace> {
  const rootSource = await io.readText(join(root, MANIFEST));
  if (rootSource === null) throw new Error(`No readable Cargo.toml in ${root}`);
  const members = await findMembers(io, root, rootSource);
  const rootDoc = members[0]?.doc ?? {};
  if (!isRec(rootDoc.workspace)) {
    const parent = await parentWorkspace(io, root);
    if (parent) throw new Error(`This crate belongs to the Cargo workspace in ${parent}. Add that folder instead.`);
  }

  const lockPath = join(root, "Cargo.lock");
  const [lockSource, scripts, minimumReleaseAgeMinutes] = await Promise.all([
    io.readText(lockPath),
    cargoScripts(io, root, rootDoc),
    minPublishAge(io, root),
  ]);
  const importers = members.map((member): Importer => ({
    path: member.path,
    manifestPath: member.manifestPath,
    manifestText: member.source,
    manifest: {
      name: crateName(member),
      version: text(rec(member.doc.package).version),
      scripts: member.path === "." ? scripts : undefined,
    },
  }));
  const dependencies = collectDependencies(members);
  const locked = members.map((member) => ({ path: member.path, name: crateName(member) }));

  return {
    root,
    pm: { name: "cargo", yarnBerry: false, lockfile: lockSource === null ? undefined : lockPath },
    importers,
    catalogs: {},
    minimumReleaseAgeMinutes,
    minimumReleaseAgeExclude: [],
    saveExact: false,
    npm: emptyConfig(),
    lockfile: lazyLockfile(() => {
      try {
        return lockSource === null ? EMPTY_LOCKFILE : parseCargoLock(lockSource, locked, dependencies);
      } catch {
        return EMPTY_LOCKFILE;
      }
    }),
    fingerprint: await fingerprint([
      ...importers.flatMap((i) => [i.path, i.manifestText]),
      String(minimumReleaseAgeMinutes),
      lockSource,
    ]),
    lockfileHash: lockSource === null ? "" : await sha256(lockSource),
    cargo: { dependencies, rustVersion: lowestRustVersion(members) },
  };
}

const valueAt = (doc: Rec, path: string[]) => path.reduce<unknown>((value, key) => rec(value)[key], doc);

function withValue(doc: Rec, [key = "", ...rest]: string[], value: string): Rec {
  return { ...doc, [key]: rest.length > 0 ? withValue(rec(doc[key]), rest, value) : value };
}

/**
 * Changes one string and nothing else, so comments and layout stay. TOML can spell the same entry many ways, so every
 * place the old text appears is tried until the parsed file differs exactly where it should.
 */
export function editCargoToml(source: string, path: string[], value: string): string {
  const doc = parseDoc(source);
  const previous = text(valueAt(doc, path));
  if (previous === value) return source;
  const expected = JSON.stringify(withValue(doc, path, value));
  for (const quote of ['"', "'"]) {
    const written = quote + previous + quote;
    for (let at = source.indexOf(written); at >= 0; at = source.indexOf(written, at + 1)) {
      const edited = source.slice(0, at) + quote + value + quote + source.slice(at + written.length);
      try {
        if (JSON.stringify(parseDoc(edited)) === expected) return edited;
      } catch {
        // Not a value: the same text inside a longer string, say.
      }
    }
  }
  throw new Error(`Could not change ${path.join(".")} in Cargo.toml. Edit it by hand.`);
}

export interface CratePick {
  name: string;
  range: string;
  catalog?: string;
  version: string;
}

export const declarationsOf = (workspace: Workspace, pick: CratePick) =>
  (workspace.cargo?.dependencies ?? []).filter(
    (d) => d.name === pick.name && d.range === pick.range && d.catalog === pick.catalog,
  );

/** The manifests rewritten for the picks; empty when every requirement already allows its new version. */
export function planCargoEdits(workspace: Workspace, picks: CratePick[]) {
  const sources = new Map(workspace.importers.map((i) => [i.manifestPath, i.manifestText]));
  const edited = new Map(sources);
  for (const pick of picks) {
    for (const { manifestPath, valuePath, req } of declarationsOf(workspace, pick)) {
      const source = edited.get(manifestPath);
      if (source !== undefined)
        edited.set(manifestPath, editCargoToml(source, valuePath, formatCargoReq(req, pick.version)));
    }
  }
  return [...edited].flatMap(([path, after]) => {
    const before = sources.get(path) ?? "";
    return after === before ? [] : [{ path, before, after }];
  });
}
