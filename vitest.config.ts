import { defineConfig } from "vitest/config";

// eslint-disable-next-line import/no-default-export
export default defineConfig({
  test: {
    coverage: {
      // Always on, so `pnpm run test` enforces the thresholds below rather than needing a `--coverage` flag.
      enabled: true,
      exclude: ["src/**/*.test.ts"],
      include: ["src/**/*.ts"],
      provider: "v8",
      // Exempt code from these thresholds with a `/* v8 ignore */` comment in its own file, not by excluding it here.
      thresholds: { branches: 100, functions: 100, lines: 100, statements: 100 },
    },
    expect: { requireAssertions: true },
    include: ["src/**/*.test.ts"],
    restoreMocks: true,
    testTimeout: 30_000,
    unstubEnvs: true,
  },
});
