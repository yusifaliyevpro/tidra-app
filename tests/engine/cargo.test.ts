import { describe, expect, it } from "vitest";
import { runUpdate, updateScript, revertUpdate, type Selection } from "@/engine/apply";
import { cargoRange, editCargoToml, formatCargoReq, publishAgeMinutes } from "@/engine/cargo";
import { createCratesClient, forRustVersion } from "@/engine/crates";
import { computeOutdated } from "@/engine/outdated";
import { detectChecks, display, scriptCommand } from "@/engine/pm";
import { directDependencies, loadWorkspace } from "@/engine/workspace";
import { cargoLock, indexFetch, type IndexVersion } from "../support/cargo";
import { memoryIo, ok } from "../support/memory-io";

const RIPEN = `[package]
name = "ripencli"
version = "2.1.2"
edition = "2024"
rust-version = "1.89"

[dependencies]
indexmap = { version = "2", features = ["serde"] }
serde = "1" # version = "1"
renamed = { package = "real-name", version = "0.4.1" }
local = { path = "../local", version = "1" }
forked = { git = "https://github.com/a/b" }
private = { version = "1", registry = "work" }

[build-dependencies]
cc = "1.2"

[dev-dependencies]
vt100 = "0.15"

# Linux doesn't have one that is always there.
[target.'cfg(windows)'.dependencies]
ureq = { version = "2", features = ["native-tls"] }

[target.'cfg(not(windows))'.dependencies.ureq]
version = "2"
features = ["rustls"]
`;

const LOCK = cargoLock([
  {
    name: "ripencli",
    version: "2.1.2",
    local: true,
    needs: ["cc", "indexmap 2.0.0", "real-name", "serde", "ureq", "vt100"],
  },
  { name: "cc", version: "1.2.5" },
  { name: "indexmap", version: "1.9.3" },
  { name: "indexmap", version: "2.0.0", needs: ["hashbrown"] },
  { name: "hashbrown", version: "0.14.0" },
  { name: "real-name", version: "0.4.1" },
  { name: "serde", version: "1.0.200" },
  { name: "ureq", version: "2.8.0" },
  { name: "vt100", version: "0.15.2", needs: ["vte"] },
  { name: "vte", version: "0.11.0", needs: ["indexmap 1.9.3"] },
]);

const ripen = (extra: Record<string, string> = {}, options: Parameters<typeof memoryIo>[1] = {}) =>
  memoryIo({ "/r/Cargo.toml": RIPEN, "/r/Cargo.lock": LOCK, "/r/src/main.rs": "", ...extra }, options);

describe("cargoRange", () => {
  it.each([
    ["1", "^1"],
    ["1.2.3", "^1.2.3"],
    ["~1.2", "~1.2"],
    ["=1.2.3", "=1.2.3"],
    [">=1.2, <1.5", ">=1.2 <1.5"],
    ["1.*", "1.*"],
    ["not a version", undefined],
  ])("reads %s as %s", (req, range) => expect(cargoRange(req)).toBe(range));
});

describe("formatCargoReq", () => {
  it.each([
    ["1", "2.5.0", "2"],
    ["2", "2.15.0", "2"],
    ["0.4", "1.0.10", "1.0"],
    ["0.4.1", "0.5.0", "0.5.0"],
    ["^1.2", "2.3.4", "^2.3"],
    ["~1.2.3", "1.4.0", "~1.4.0"],
    ["=1.2.3", "1.4.0", "=1.4.0"],
    ["1", "2.0.0-rc.1", "2.0.0-rc.1"],
    ["2.0.15+zstd.1.5.6", "2.0.16+zstd.1.5.7", "2.0.16"],
    [">=1.2, <3", "2.1.0", ">=1.2, <3"],
    [">=1.2, <3", "3.1.0", "3.1.0"],
    ["1.*", "1.9.0", "1.*"],
  ])("moves %s to %s as %s", (previous, version, next) => expect(formatCargoReq(previous, version)).toBe(next));
});

describe("editCargoToml", () => {
  it("changes only the requirement, whichever way the entry is written", () => {
    const edits: [string[], string, string][] = [
      [["dependencies", "serde"], 'serde = "1" #', 'serde = "2" #'],
      [["dependencies", "indexmap", "version"], 'indexmap = { version = "2"', 'indexmap = { version = "3"'],
      [
        ["target", "cfg(windows)", "dependencies", "ureq", "version"],
        'ureq = { version = "2"',
        'ureq = { version = "3"',
      ],
      [
        ["target", "cfg(not(windows))", "dependencies", "ureq", "version"],
        '.ureq]\nversion = "2"',
        '.ureq]\nversion = "3"',
      ],
    ];
    for (const [path, before, after] of edits) {
      const value = /"([\d.]+)"/.exec(after)?.[1] ?? "";
      expect(editCargoToml(RIPEN, path, value)).toBe(RIPEN.replace(before, after));
    }
  });

  it("keeps Windows line endings, a byte-order mark and single quotes", () => {
    const source = "\uFEFF[dependencies]\r\na.version = '1'\r\nb = '1'\r\n";
    expect(editCargoToml(source, ["dependencies", "b"], "2")).toBe(source.replace("b = '1'", "b = '2'"));
  });

  it("says so when the entry can't be changed", () => {
    expect(() => editCargoToml('[dependencies]\na = "\\u0031"\n', ["dependencies", "a"], "2")).toThrow(
      "Could not change dependencies.a in Cargo.toml",
    );
  });
});

describe("loading a Rust project", () => {
  it("reads crates.io dependencies with their locked versions and leaves path, git and private ones out", async () => {
    const ws = await loadWorkspace(ripen(), "/r");
    expect(ws).toMatchObject({ pm: { name: "cargo", lockfile: "/r/Cargo.lock" }, cargo: { rustVersion: "1.89" } });
    expect(
      ws.cargo?.dependencies.map((d) => [d.name, d.range, d.field, ws.lockfile.installed(d.importer, d.name, d.range)]),
    ).toEqual([
      ["indexmap", "^2", "dependencies", "2.0.0"],
      ["serde", "^1", "dependencies", "1.0.200"],
      ["real-name", "^0.4.1", "dependencies", "0.4.1"],
      ["cc", "^1.2", "dependencies", "1.2.5"],
      ["vt100", "^0.15", "devDependencies", "0.15.2"],
      ["ureq", "^2", "dependencies", "2.8.0"],
      ["ureq", "^2", "dependencies", "2.8.0"],
    ]);
    expect(directDependencies(ws)).toContainEqual({ name: "serde", spec: "1", importer: ".", field: "dependencies" });
  });

  it("marks crates only dev-dependencies lead to as dev, and leaves the project itself out", async () => {
    const { packages } = (await loadWorkspace(ripen(), "/r")).lockfile;
    expect(packages.filter((p) => p.dev).map((p) => `${p.name}@${p.version}`)).toEqual([
      "indexmap@1.9.3",
      "vt100@0.15.2",
      "vte@0.11.0",
    ]);
    expect(packages.some((p) => p.name === "ripencli")).toBe(false);
  });

  it("finds workspace members by glob and by path, skips excluded ones and follows inherited requirements", async () => {
    const io = memoryIo({
      "/w/Cargo.toml": `[workspace]
members = ["crates/*"]
exclude = ["crates/old"]
[workspace.package]
rust-version = "1.89"
[workspace.dependencies]
tokio = { version = "1.50", features = ["time"] }
[dependencies]
helper = { path = "helper" }`,
      "/w/crates/app/Cargo.toml": `[package]
name = "app"
version.workspace = true
rust-version.workspace = true
[dependencies]
tokio = { workspace = true, features = ["rt"] }`,
      "/w/crates/old/Cargo.toml": '[package]\nname = "old"',
      "/w/crates/notes/README.md": "",
      "/w/helper/Cargo.toml": '[package]\nname = "helper"\nrust-version = "1.95"',
    });
    const ws = await loadWorkspace(io, "/w");
    expect(ws.importers.map((i) => i.path)).toEqual([".", "crates/app", "helper"]);
    expect(ws.cargo).toMatchObject({
      rustVersion: "1.89",
      dependencies: [
        {
          name: "tokio",
          req: "1.50",
          importer: "crates/app",
          catalog: "workspace.dependencies",
          manifestPath: "/w/Cargo.toml",
        },
      ],
    });
    await expect(loadWorkspace(io, "/w/crates/app")).rejects.toThrow("belongs to the Cargo workspace in /w");
    await expect(loadWorkspace(io, "/w/crates/old")).resolves.toMatchObject({ root: "/w/crates/old" });
  });

  it("treats a folder with both manifests as an npm project", async () => {
    const ws = await loadWorkspace(ripen({ "/r/package.json": '{"name":"native"}' }), "/r");
    expect(ws.pm.name).toBe("npm");
    expect(ws.cargo).toBeUndefined();
  });

  it("names the file when Cargo.toml doesn't parse", async () => {
    await expect(loadWorkspace(memoryIo({ "/r/Cargo.toml": "[package\n" }), "/r")).rejects.toThrow(
      "Could not read /r/Cargo.toml",
    );
  });

  it("changes its fingerprint with the manifest and the lockfile", async () => {
    const prints = await Promise.all(
      [ripen(), ripen({ "/r/Cargo.lock": `${LOCK}\n` }), ripen({ "/r/Cargo.toml": `${RIPEN}\n` })].map(
        async (io) => (await loadWorkspace(io, "/r")).fingerprint,
      ),
    );
    expect(new Set(prints).size).toBe(3);
  });

  it("offers cargo's own commands as scripts and checks", async () => {
    const ws = await loadWorkspace(ripen(), "/r");
    expect(Object.keys(ws.importers[0]?.manifest.scripts ?? {})).toContain("run");
    expect(display(scriptCommand(ws.pm, "build --release"))).toBe("cargo build --release");
    expect(detectChecks(ws.pm, {}).map((c) => display(c.command))).toEqual([
      "cargo check --workspace --all-targets",
      "cargo test --workspace",
    ]);
    const library = await loadWorkspace(memoryIo({ "/l/Cargo.toml": '[package]\nname = "l"' }), "/l");
    expect(library.importers[0]?.manifest.scripts).not.toHaveProperty("run");
  });
});

const age = async (files: Record<string, string>) => (await loadWorkspace(ripen(files), "/r")).minimumReleaseAgeMinutes;

describe("min-publish-age", () => {
  it.each([
    ["7 days", 10_080],
    ["1 week", 10_080],
    ["0", 0],
    ["soon", undefined],
    [7, undefined],
  ])("reads %s", (value, minutes) => expect(publishAgeMinutes(value)).toBe(minutes));

  it("takes the nearest config, prefers the crates.io setting and obeys allow", async () => {
    const home = { "/home/test/.cargo/config.toml": '[registry]\nglobal-min-publish-age = "3 days"' };
    expect(await age({})).toBe(0);
    expect(await age(home)).toBe(3 * 1440);
    expect(await age({ ...home, "/r/.cargo/config.toml": '[registry]\nglobal-min-publish-age = "1 day"' })).toBe(1440);
    expect(await age({ ...home, "/r/.cargo/config.toml": '[registries.crates-io]\nmin-publish-age = "2 hours"' })).toBe(
      120,
    );
    expect(await age({ ...home, "/r/.cargo/config.toml": '[resolver]\nincompatible-publish-age = "allow"' })).toBe(0);
  });
});

const INDEX: Record<string, IndexVersion[]> = {
  indexmap: [
    { vers: "1.9.3" },
    { vers: "2.0.0" },
    { vers: "2.1.0", pubtime: "2026-01-01T00:00:00Z" },
    { vers: "2.2.0", yanked: true },
  ],
  serde: [{ vers: "1.0.200" }],
  "real-name": [{ vers: "0.4.1" }, { vers: "0.5.0", rust_version: "1.95" }],
  cc: [{ vers: "1.2.5" }],
  vt100: [{ vers: "0.15.2" }, { vers: "0.18.1-beta.1" }],
  ureq: [{ vers: "2.8.0" }, { vers: "2.12.1" }, { vers: "3.6.0" }],
};

/** Moves the memory Cargo.lock the way cargo would, so a run reads back what it wrote. */
function fakeCargo(newest: Record<string, string>) {
  const io = ripen(
    {},
    {
      fetch: indexFetch(INDEX),
      run: (program, args) => {
        if (program === "git") return args[0] === "check-ignore" ? { code: 1, stdout: "", stderr: "" } : ok();
        let lock = io.files.get("/r/Cargo.lock") ?? "";
        const move = (name: string, from: string, to: string) => {
          lock = lock
            .replace(`name = "${name}"\nversion = "${from}"`, `name = "${name}"\nversion = "${to}"`)
            .replace(`"${name} ${from}"`, `"${name} ${to}"`);
        };
        if (args[1] === "--workspace") for (const [spec, to] of Object.entries(newest)) move(...split(spec), to);
        else move(...split(args[1] ?? ""), args[3] ?? "");
        io.files.set("/r/Cargo.lock", lock);
        return ok();
      },
    },
  );
  return io;
}
const split = (spec: string): [string, string] => [spec.split("@")[0] ?? "", spec.split("@")[1] ?? ""];

const outdatedOf = async (io: ReturnType<typeof memoryIo>) => {
  const ws = await loadWorkspace(io, "/r");
  return { ws, ...(await computeOutdated(ws, forRustVersion(createCratesClient({ io }), ws.cargo?.rustVersion))) };
};

describe("updating a Rust project", () => {
  it("lists what is outdated without yanked, prerelease or too-new-for-Rust versions", async () => {
    const { entries, errors } = await outdatedOf(ripen({}, { fetch: indexFetch(INDEX) }));
    expect(errors).toEqual([]);
    expect(entries.map((e) => [e.name, e.current, e.latest, e.bump, e.wanted, e.usages.length])).toEqual([
      ["indexmap", "2.0.0", "2.1.0", "minor", "2.1.0", 1],
      ["ureq", "2.8.0", "3.6.0", "major", "2.12.1", 1],
    ]);
  });

  it("holds versions back that are younger than min-publish-age", async () => {
    const files = { "/r/.cargo/config.toml": '[registry]\nglobal-min-publish-age = "7 days"' };
    const io = ripen(files, {
      fetch: indexFetch({ indexmap: [{ vers: "2.0.0" }, { vers: "2.1.0", pubtime: new Date().toISOString() }] }),
    });
    const { entries, waiting } = await outdatedOf(io);
    expect(entries).toEqual([]);
    expect(waiting.map((e) => [e.name, e.latest])).toEqual([["indexmap", "2.1.0"]]);
  });

  it("edits every declaration, then pins Cargo.lock to the picked version", async () => {
    const io = fakeCargo({ "ureq@2.8.0": "3.9.9" });
    const { ws, entries } = await outdatedOf(io);
    const selections: Selection[] = entries.map((entry) => ({ entry, version: entry.latest }));
    const result = await runUpdate(io, ws, selections, { checks: [] });
    expect(result).toMatchObject({ ok: true, touched: ["Cargo.toml", "Cargo.lock"] });
    expect(io.runs.filter((r) => r.program === "cargo").map((r) => r.args.join(" "))).toEqual([
      "update --workspace",
      "update indexmap@2.0.0 --precise 2.1.0",
      "update ureq@3.9.9 --precise 3.6.0",
    ]);
    const after = io.files.get("/r/Cargo.toml") ?? "";
    expect(after).toBe(
      RIPEN.replace('ureq = { version = "2"', 'ureq = { version = "3"').replace(
        '.ureq]\nversion = "2"',
        '.ureq]\nversion = "3"',
      ),
    );
  });

  it("only moves Cargo.lock when the requirement already allows the version", async () => {
    const io = fakeCargo({});
    const { ws, entries } = await outdatedOf(io);
    const entry = entries.find((e) => e.name === "indexmap");
    if (!entry) throw new Error("indexmap should be outdated");
    expect(await updateScript(ws, [{ entry, version: "2.1.0" }])).toBe("cargo update indexmap@2.0.0 --precise 2.1.0");
    const result = await runUpdate(io, ws, [{ entry, version: "2.1.0" }], { checks: [] });
    expect(result).toMatchObject({ ok: true, touched: ["Cargo.lock"] });
    expect(io.files.get("/r/Cargo.toml")).toBe(RIPEN);
    expect(io.runs.filter((r) => r.program === "cargo")).toHaveLength(1);
  });

  it("puts a Cargo.lock that git ignores back on revert", async () => {
    const io = ripen({}, { fetch: indexFetch(INDEX) });
    const { ws, entries } = await outdatedOf(io);
    // The memory io answers every command with success, so `git check-ignore` says it is ignored.
    const result = await runUpdate(io, ws, [{ entry: entries[0]!, version: "2.1.0" }], { checks: [] });
    io.files.set("/r/Cargo.lock", "changed");
    await revertUpdate(io, ws, result);
    expect(io.files.get("/r/Cargo.lock")).toBe(LOCK);
  });

  it("writes the manual steps out for a terminal", async () => {
    const { ws, entries } = await outdatedOf(ripen({}, { fetch: indexFetch(INDEX) }));
    const ureq = entries.filter((e) => e.name === "ureq").map((entry) => ({ entry, version: entry.latest }));
    expect(await updateScript(ws, ureq)).toBe(
      ['# Set ureq to "3" in Cargo.toml', "cargo update --workspace", "cargo update ureq --precise 3.6.0"].join("\n"),
    );
  });
});
