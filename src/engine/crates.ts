import * as z from "@zod/mini";
import semver from "semver";
import type { Io } from "./io";
import { createLimit } from "./limit";
import {
  fetchWithRetry,
  parsePackument,
  RegistryError,
  shared,
  type FetchRetryOptions,
  type HttpCache,
  type Packument,
  type RegistryClient,
} from "./registry";
import { prereleaseChannel, sortVersionsDesc } from "./versions";

const INDEX_URL = "https://index.crates.io/";

const IndexLine = z.compile(
  z.looseObject({
    name: z.string(),
    vers: z.string(),
    yanked: z.boolean(),
    rust_version: z.optional(z.nullable(z.string())),
    pubtime: z.optional(z.nullable(z.string())),
  }),
);

/** The sparse index's layout: `1/a`, `2/ab`, `3/a/abc`, then `se/rd/serde`. */
export function indexPath(crate: string): string {
  const name = crate.toLowerCase();
  if (name.length <= 2) return `${name.length}/${name}`;
  if (name.length === 3) return `3/${name[0]}/${name}`;
  return `${name.slice(0, 2)}/${name.slice(2, 4)}/${name}`;
}

/** The newest usable version, and the newest of each prerelease channel, as npm's dist-tags would name them. */
function distTags(versions: Packument["versions"]): Record<string, string> {
  const usable = sortVersionsDesc(Object.keys(versions).filter((v) => !versions[v]?.yanked));
  const tags: Record<string, string> = {};
  for (const version of usable) {
    const channel = prereleaseChannel(version);
    if (channel) tags[channel] ??= version;
  }
  const latest = usable.find((v) => !semver.prerelease(v)) ?? usable[0];
  if (latest) tags.latest = latest;
  return tags;
}

/** One JSON object per line and version, turned into the shape the update check already reads. */
export function parseIndex(name: string, body: string): Packument {
  const versions: Packument["versions"] = {};
  const time: Record<string, string> = {};
  for (const line of body.split("\n")) {
    if (!line.trim()) continue;
    const entry: unknown = JSON.parse(line);
    if (!z.validate(IndexLine, entry)) throw new RegistryError(`${name}: unexpected crates.io response`);
    versions[entry.vers] = {
      ...(entry.yanked ? { yanked: true, deprecated: "Yanked from crates.io" } : {}),
      ...(entry.rust_version ? { engines: { rust: entry.rust_version } } : {}),
    };
    if (entry.pubtime) time[entry.vers] = entry.pubtime;
  }
  return { name, "dist-tags": distTags(versions), versions, time };
}

/** crates.io behind the same interface as npm. One document has everything, so `full` is the same answer. */
export function createCratesClient(options: {
  io: Pick<Io, "fetch">;
  cache?: HttpCache;
  concurrency?: number;
  reuseMs?: number;
  retry?: FetchRetryOptions;
}): RegistryClient {
  const limit = createLimit(options.concurrency ?? 16);
  const documents = new Map<string, Promise<Packument | null>>();

  const request = async (name: string): Promise<Packument | null> => {
    const key = `crate:${name}`;
    const cached = await options.cache?.get(key);
    const headers: Record<string, string> = cached?.etag ? { "if-none-match": cached.etag } : {};
    const response = await fetchWithRetry(options.io.fetch, INDEX_URL + indexPath(name), { headers }, options.retry);
    if (response.status === 304 && cached) return parsePackument(name, cached.body);
    // The index answers 404, 410 or 451 for a crate that is not there.
    if ([404, 410, 451].includes(response.status)) return null;
    if (!response.ok) throw new RegistryError(`${name}: HTTP ${response.status}`, response.status);
    const data = parseIndex(name, await response.text());
    const etag = response.headers.get("etag");
    if (etag) await options.cache?.set(key, { etag, body: JSON.stringify(data) });
    return data;
  };

  const load = (name: string) => shared(documents, name, options.reuseMs ?? 60_000, () => limit(() => request(name)));
  return { abbreviated: load, full: load, distTags: async () => undefined };
}

function rustOf(meta: Packument["versions"][string] | undefined): string | undefined {
  const engines = meta?.engines;
  if (typeof engines !== "object" || engines === null || !("rust" in engines)) return undefined;
  return typeof engines.rust === "string" ? engines.rust : undefined;
}

/** Leaves out versions that need a newer Rust than the project declares, as cargo's own resolver does. */
export function forRustVersion(registry: RegistryClient, rustVersion: string | undefined): RegistryClient {
  const supported = semver.coerce(rustVersion);
  if (!supported) return registry;
  const only = async (load: Promise<Packument | null>) => {
    const packument = await load;
    if (!packument) return null;
    const versions = Object.fromEntries(
      Object.entries(packument.versions).filter(([, meta]) => {
        const needed = semver.coerce(rustOf(meta));
        return !needed || semver.lte(needed, supported);
      }),
    );
    return { ...packument, versions, "dist-tags": distTags(versions) };
  };
  return {
    abbreviated: (name) => only(registry.abbreviated(name)),
    full: (name) => only(registry.full(name)),
    distTags: async () => undefined,
  };
}

const CrateInfo = z.compile(
  z.looseObject({ crate: z.looseObject({ repository: z.optional(z.nullable(z.string())) }) }),
);

/** The index has no links, so a crate's repository comes from the crates.io API. */
export async function crateRepository(fetcher: typeof globalThis.fetch, name: string): Promise<string | undefined> {
  const response = await fetchWithRetry(fetcher, `https://crates.io/api/v1/crates/${encodeURIComponent(name)}`, {});
  if (response.status === 404) return undefined;
  const data: unknown = response.ok ? await response.json() : undefined;
  if (!z.validate(CrateInfo, data)) throw new RegistryError(`${name}: HTTP ${response.status}`, response.status);
  return data.crate.repository ?? undefined;
}
