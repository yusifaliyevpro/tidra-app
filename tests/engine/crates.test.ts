import { describe, expect, it, vi } from "vitest";
import { createCratesClient, crateRepository, forRustVersion, indexPath, parseIndex } from "@/engine/crates";
import type { CachedResponse } from "@/engine/registry";
import { crateIndex, indexFetch } from "../support/cargo";
import { headersOf, jsonResponse } from "../support/memory-io";

describe("indexPath", () => {
  it.each([
    ["a", "1/a"],
    ["cc", "2/cc"],
    ["syn", "3/s/syn"],
    ["serde", "se/rd/serde"],
    ["Inflector", "in/fl/inflector"],
  ])("puts %s at %s", (name, path) => expect(indexPath(name)).toBe(path));
});

describe("parseIndex", () => {
  it("reads versions, publish times, Rust versions and yanks", () => {
    const doc = parseIndex(
      "a",
      crateIndex("a", [
        { vers: "1.0.0", pubtime: "2026-01-01T00:00:00Z", rust_version: "1.80" },
        { vers: "1.1.0", yanked: true },
        { vers: "2.0.0-rc.1" },
        { vers: "2.0.0-rc.2" },
      ]),
    );
    expect(doc["dist-tags"]).toEqual({ latest: "1.0.0", rc: "2.0.0-rc.2" });
    expect(doc.time).toEqual({ "1.0.0": "2026-01-01T00:00:00Z" });
    expect(doc.versions["1.0.0"]).toEqual({ engines: { rust: "1.80" } });
    expect(doc.versions["1.1.0"]).toEqual({ yanked: true, deprecated: "Yanked from crates.io" });
  });

  it("falls back to a prerelease when a crate has nothing else", () => {
    expect(parseIndex("a", crateIndex("a", [{ vers: "0.1.0-alpha.1" }]))["dist-tags"].latest).toBe("0.1.0-alpha.1");
  });

  it("rejects an answer that isn't the index", () => {
    expect(() => parseIndex("a", '{"message":"hello"}')).toThrow("unexpected crates.io response");
  });
});

describe("createCratesClient", () => {
  it("answers null for a crate that doesn't exist", async () => {
    expect(await createCratesClient({ io: { fetch: indexFetch({}) } }).full("nope")).toBeNull();
  });

  it("asks once per crate and revalidates with its ETag", async () => {
    const store = new Map<string, CachedResponse>();
    const cache = {
      get: async (key: string) => store.get(key),
      set: async (key: string, value: CachedResponse) => void store.set(key, value),
    };
    const fetch = vi.fn<typeof globalThis.fetch>(async (_url, init) =>
      new Headers(init?.headers).has("if-none-match")
        ? new Response(null, { status: 304 })
        : new Response(crateIndex("serde", [{ vers: "1.0.0" }]), { headers: { etag: '"e1"' } }),
    );
    const first = createCratesClient({ io: { fetch }, cache });
    await Promise.all([first.abbreviated("serde"), first.full("serde")]);
    expect(fetch).toHaveBeenCalledTimes(1);
    const again = await createCratesClient({ io: { fetch }, cache }).full("serde");
    expect(headersOf(fetch.mock.calls[1]).get("if-none-match")).toBe('"e1"');
    expect(again?.["dist-tags"].latest).toBe("1.0.0");
  });
});

describe("forRustVersion", () => {
  const client = createCratesClient({
    io: {
      fetch: indexFetch({
        abcd: [
          { vers: "1.0.0", rust_version: "1.89" },
          { vers: "2.0.0", rust_version: "1.95.1" },
        ],
      }),
    },
  });

  it("drops versions that need a newer Rust, and retags latest", async () => {
    const doc = await forRustVersion(client, "1.89").full("abcd");
    expect(Object.keys(doc?.versions ?? {})).toEqual(["1.0.0"]);
    expect(doc?.["dist-tags"].latest).toBe("1.0.0");
  });

  it("offers everything to a project that declares none", async () => {
    expect((await forRustVersion(client, undefined).full("abcd"))?.["dist-tags"].latest).toBe("2.0.0");
  });
});

const answer =
  (body: unknown, status = 200) =>
  async () =>
    jsonResponse(body, { status });

describe("crateRepository", () => {
  it("reads the link from crates.io", async () => {
    expect(await crateRepository(answer({ crate: { repository: "https://github.com/a/b" } }), "b")).toBe(
      "https://github.com/a/b",
    );
    expect(await crateRepository(answer({ crate: { repository: null } }), "b")).toBeUndefined();
    expect(await crateRepository(answer({}, 404), "b")).toBeUndefined();
    await expect(crateRepository(answer({}, 403), "b")).rejects.toThrow("HTTP 403");
  });
});
