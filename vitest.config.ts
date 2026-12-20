import { fileURLToPath } from "node:url";
import babel from "@rolldown/plugin-babel";
import react, { reactCompilerPreset } from "@vitejs/plugin-react";
import { defineConfig } from "vitest/config";

// Some CI shells set this to "", and @ai-sdk/anthropic then throws on import.
delete process.env.ANTHROPIC_BASE_URL;

export default defineConfig({
  plugins: [react(), babel({ presets: [reactCompilerPreset()] })],
  resolve: {
    alias: { "@": fileURLToPath(new URL("./src", import.meta.url)) },
  },
  test: {
    fsModuleCache: true,
    // More workers are no faster locally and leave no CPU for anything else; CI uses Vitest's default.
    maxWorkers: process.env.CI ? undefined : 8,
    setupFiles: ["./tests/setup.ts"],
    mockReset: true,
    restoreMocks: true,
    unstubGlobals: true,
    unstubEnvs: true,
    env: { TZ: "UTC" },
    coverage: { provider: "v8", include: ["src/**/*.{ts,tsx}"] },
    projects: [
      {
        extends: true,
        test: { name: "engine", environment: "node", include: ["tests/**/*.test.ts"] },
      },
      {
        extends: true,
        test: {
          name: "ui",
          environment: "jsdom",
          include: ["tests/**/*.test.tsx"],
          setupFiles: ["./tests/setup-dom.ts"],
        },
      },
    ],
  },
});
