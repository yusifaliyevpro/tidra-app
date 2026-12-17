import * as z from "@zod/mini";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SECRET_KEYS } from "@/core/secrets";
import { emptyConfig, parseNpmrc } from "@/engine/npmrc";
import { createServices } from "@/services/context";
import { jsonResponse, memoryIo, ok } from "../support/memory-io";
import { nodeSqliteDriver } from "../support/node-sqlite";

afterEach(() => vi.useRealTimers());

describe("createServices", () => {
  it("keeps one device id across restarts on the same database", async () => {
    const driver = nodeSqliteDriver();
    const first = await createServices({ io: memoryIo(), driver, preview: true });
    const id = await first.store.getLocal("deviceId", z.string(), "");
    const second = await createServices({ io: memoryIo(), driver, preview: true });
    const again = await second.store.getLocal("deviceId", z.string(), "");
    driver.close();
    expect(id).toMatch(/^[0-9a-z]{26}$/);
    expect(again).toBe(id);
  });

  it("starts its clock after every timestamp already on disk", async () => {
    const driver = nodeSqliteDriver();
    const first = await createServices({ io: memoryIo(), driver, preview: true });
    await first.store.addProject({ id: "p1", name: "a", remote: null, path: "/a" });
    const written = (await first.store.getProject("p1"))?.hlc ?? "";
    const second = await createServices({ io: memoryIo(), driver, preview: true });
    const next = second.clock.tick();
    driver.close();
    expect(next > written).toBe(true);
  });

  it("coalesces bursts of invalidations into one per key", async () => {
    vi.useFakeTimers();
    const driver = nodeSqliteDriver();
    const svc = await createServices({ io: memoryIo(), driver, preview: true });
    const spy = vi.spyOn(svc.queryClient, "invalidateQueries");
    svc.invalidate(["reports"], ["home"]);
    svc.invalidate(["reports"]);
    svc.invalidate(["report", "p1"]);
    expect(spy).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(250);
    driver.close();
    expect(spy.mock.calls.map(([filters]) => filters?.queryKey)).toEqual([["reports"], ["home"], ["report", "p1"]]);
  });

  it("reuses one registry client per npm configuration", async () => {
    const driver = nodeSqliteDriver();
    const svc = await createServices({ io: memoryIo(), driver, preview: true });
    const a = svc.registry(emptyConfig());
    const b = svc.registry(emptyConfig());
    const c = svc.registry(parseNpmrc("registry=https://r.acme.dev", {}));
    driver.close();
    expect(b).toBe(a);
    expect(c).not.toBe(a);
  });

  it("gives the GitHub client the stored token, and drops it when cleared", async () => {
    const driver = nodeSqliteDriver();
    const svc = await createServices({ io: memoryIo(), driver, preview: true });
    expect((await svc.github()).hasToken).toBe(false);
    await svc.setSecret(SECRET_KEYS.github, "ghp_x");
    expect((await svc.github()).hasToken).toBe(true);
    await svc.setSecret(SECRET_KEYS.github, "");
    expect((await svc.github()).hasToken).toBe(false);
    driver.close();
  });
});

/** A gh whose token `rotate` replaces, and a GitHub that only accepts the current one. */
async function withGh(stored: string, options: { signedIn?: boolean } = {}) {
  let current = "gho_1";
  const sent: (string | null)[] = [];
  const io = memoryIo(
    {},
    {
      run: () => (options.signedIn === false ? { code: 1, stdout: "", stderr: "not logged in" } : ok(`${current}\n`)),
      fetch: async (_url, init) => {
        const auth = new Headers(init?.headers).get("authorization");
        sent.push(auth);
        return auth === `Bearer ${current}`
          ? jsonResponse({ resources: { core: { limit: 5000, remaining: 4000 } } })
          : jsonResponse({ message: "Bad credentials" }, { status: 401 });
      },
    },
  );
  const driver = nodeSqliteDriver();
  const svc = await createServices({ io, driver, preview: true });
  await svc.setSecret(SECRET_KEYS.github, stored);
  return { svc, io, sent, rotate: (next: string) => (current = next), close: () => driver.close() };
}

describe("the GitHub client", () => {
  it("asks the keychain once, however many clients are made", async () => {
    const driver = nodeSqliteDriver();
    const svc = await createServices({ io: memoryIo(), driver, preview: true });
    const get = vi.spyOn(svc.secrets, "get");
    for (let i = 0; i < 5; i++) await svc.github();
    driver.close();
    expect(get).toHaveBeenCalledTimes(1);
  });

  it("takes the current token from gh when the saved one came from gh", async () => {
    const { svc, io, sent, close } = await withGh("gho_expired");
    await (await svc.github()).rateLimit();
    await (await svc.github()).rateLimit();
    close();
    expect(sent).toEqual(["Bearer gho_1", "Bearer gho_1"]);
    expect(io.runs).toHaveLength(1);
  });

  it("asks gh once more when GitHub rejects the token, however many requests fail", async () => {
    const { svc, io, rotate, close } = await withGh("gho_1");
    const github = await svc.github();
    await github.rateLimit();
    const other = await svc.github();
    rotate("gho_2");
    await Promise.all([github.rateLimit(), github.rateLimit(), other.rateLimit()]);
    await github.rateLimit();
    close();
    expect(io.runs).toHaveLength(2);
  });

  it("falls back to the saved token when gh can't give one", async () => {
    const { svc, sent, close } = await withGh("gho_1", { signedIn: false });
    await (await svc.github()).rateLimit();
    close();
    expect(sent).toEqual(["Bearer gho_1"]);
  });

  it("never replaces a token the user created with gh's", async () => {
    const { svc, io, sent, close } = await withGh("ghp_mine");
    await expect((await svc.github()).rateLimit()).rejects.toThrow("Bad credentials");
    close();
    expect(sent).toEqual(["Bearer ghp_mine"]);
    expect(io.runs).toHaveLength(0);
  });
});
