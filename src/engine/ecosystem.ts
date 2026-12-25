import type { PackageManager } from "./workspace";

export type Ecosystem = "npm" | "crates";

export const ecosystemOf = (pm: PackageManager): Ecosystem => (pm.name === "cargo" ? "crates" : "npm");

const CRATE = "crate:";

/** One string for a package anywhere projects mix: npm and crates.io both have a `uuid`, so crates get a prefix. */
export const packageId = (ecosystem: Ecosystem, name: string) => (ecosystem === "crates" ? CRATE + name : name);

export function parsePackageId(id: string): { ecosystem: Ecosystem; name: string } {
  return id.startsWith(CRATE) ? { ecosystem: "crates", name: id.slice(CRATE.length) } : { ecosystem: "npm", name: id };
}
