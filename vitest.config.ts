import { defineConfig } from "vitest/config";

// The golden tests of the pure operations, the draw on a fake map, and the public API report
// (scripts/api-report.test.ts). The operations on a real map in a browser are apart: npm run test:e2e
// (vitest.e2e.config.ts)
export default defineConfig({
  test: {
    include: ["src/**/*.test.ts", "scripts/*.test.ts"],
  },
});
