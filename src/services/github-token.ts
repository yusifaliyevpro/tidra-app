import { SECRET_KEYS, type SecretStore } from "@/core/secrets";
import type { Io } from "@/engine/io";

/** The GitHub CLI's current token; gh refreshes one that is about to expire before printing it. */
export async function ghCliToken(io: Io): Promise<string | undefined> {
  // Never abort this: stopping gh mid-refresh can sign the user out.
  const result = await io.run("gh", ["auth", "token", "--hostname", "github.com"]);
  return result.code === 0 ? result.stdout.trim() || undefined : undefined;
}

/** The GitHub token to use now. gh's own tokens (`gho_`) expire within hours, so the saved copy is only a fallback. */
export async function readGitHubToken(io: Io, secrets: SecretStore): Promise<string | undefined> {
  const saved = await secrets.get(SECRET_KEYS.github);
  return saved?.startsWith("gho_") ? ((await ghCliToken(io)) ?? saved) : saved;
}
