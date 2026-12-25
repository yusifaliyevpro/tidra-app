import type { Manifest, PackageManager } from "./workspace";

export interface Command {
  program: string;
  args: string[];
}

export function display(command: Command): string {
  return [command.program, ...command.args.map((a) => (/[\s"]/.test(a) ? JSON.stringify(a) : a))].join(" ");
}

export function installCommand(pm: PackageManager): Command {
  // Brings Cargo.lock in line with the manifests and leaves every other crate where it is.
  if (pm.name === "cargo") return { program: "cargo", args: ["update", "--workspace"] };
  return { program: pm.name, args: ["install"] };
}

/** Pins one locked crate to an exact version, a newer or older one alike. */
export const pinCrateCommand = (name: string, version: string, locked?: string): Command => ({
  program: "cargo",
  args: ["update", locked ? `${name}@${locked}` : name, "--precise", version],
});

export type AddField = "dependencies" | "devDependencies" | "optionalDependencies";

/**
 * `pnpm add react@^19.3.1 --save-dev` and friends. Runs in the importer's folder; `inWorkspaceRoot` adds pnpm's `-w`
 * so it accepts the workspace root package. `exact` keeps exact pins exact for managers that would add a prefix.
 */
export function addCommand(
  pm: PackageManager,
  specs: string[],
  field: AddField,
  options: { exact: boolean; inWorkspaceRoot: boolean },
): Command {
  const flags: string[] = [];
  if (pm.name === "npm") {
    flags.push(
      field === "devDependencies" ? "--save-dev" : field === "optionalDependencies" ? "--save-optional" : "--save",
    );
    if (options.exact) flags.push("--save-exact");
    return { program: "npm", args: ["install", ...specs, ...flags] };
  }
  if (pm.name === "pnpm") {
    if (field === "devDependencies") flags.push("--save-dev");
    if (field === "optionalDependencies") flags.push("--save-optional");
    if (options.exact) flags.push("--save-exact");
    if (options.inWorkspaceRoot) flags.push("--workspace-root");
    return { program: "pnpm", args: ["add", ...specs, ...flags] };
  }
  if (field === "devDependencies") flags.push("--dev");
  if (field === "optionalDependencies") flags.push("--optional");
  if (options.exact) flags.push("--exact");
  // yarn 1 refuses to add to a workspace root without it.
  if (options.inWorkspaceRoot && pm.name === "yarn" && !pm.yarnBerry) flags.push("-W");
  return { program: pm.name, args: ["add", ...specs, ...flags] };
}

export function scriptCommand(pm: PackageManager, script: string): Command {
  if (pm.name === "cargo") return { program: "cargo", args: script.split(" ") };
  return { program: pm.name, args: ["run", script] };
}

export function auditCommand(pm: PackageManager, prodOnly: boolean): Command {
  const prod = (flags: string[]) => (prodOnly ? flags : []);
  if (pm.name === "pnpm") return { program: "pnpm", args: ["audit", "--json", ...prod(["--prod"])] };
  if (pm.name === "npm") return { program: "npm", args: ["audit", "--json", ...prod(["--omit=dev"])] };
  if (pm.name === "bun") return { program: "bun", args: ["audit", "--json"] };
  return pm.yarnBerry
    ? { program: "yarn", args: ["npm", "audit", "--json", ...prod(["--environment", "production"])] }
    : { program: "yarn", args: ["audit", "--json", ...prod(["--groups", "dependencies"])] };
}

/** Splits a user-entered command line into argv, honouring single and double quotes. */
export function parseCommandLine(line: string): Command | undefined {
  const tokens: string[] = [];
  let current = "";
  let quote: string | undefined;
  let started = false;
  for (const char of line.trim()) {
    if (quote) {
      if (char === quote) quote = undefined;
      else current += char;
    } else if (char === '"' || char === "'") {
      quote = char;
      started = true;
    } else if (/\s/.test(char)) {
      if (started) tokens.push(current);
      current = "";
      started = false;
    } else {
      current += char;
      started = true;
    }
  }
  if (started) tokens.push(current);
  const [program, ...args] = tokens;
  return program ? { program, args } : undefined;
}

export interface Check {
  label: string;
  command: Command;
}

const FALLBACK_SCRIPTS = ["typecheck", "type-check", "lint", "test"];

const CARGO_CHECKS = ["check --workspace --all-targets", "test --workspace"];

/** A `check` script wins (greenly-style projects); otherwise typecheck, lint and test scripts in that order. */
export function detectChecks(pm: PackageManager, manifest: Manifest): Check[] {
  if (pm.name === "cargo")
    return CARGO_CHECKS.map((args) => ({ label: args.split(" ")[0] ?? args, command: scriptCommand(pm, args) }));
  const scripts = manifest.scripts ?? {};
  if (scripts.check) return [{ label: "check", command: scriptCommand(pm, "check") }];
  return FALLBACK_SCRIPTS.filter((name) => scripts[name] && !/no test specified/.test(scripts[name] ?? "")).map(
    (name) => ({ label: name, command: scriptCommand(pm, name) }),
  );
}

export function checksFromLines(lines: string[]): Check[] {
  return lines.flatMap((line) => {
    const command = parseCommandLine(line);
    return command ? [{ label: line.trim(), command }] : [];
  });
}
