import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";
import { playwright } from "@vitest/browser-playwright";
import { mouse } from "./e2e/commands";

// Operations on a real map in a real browser (Chromium through Playwright): real WebGL, real MapLibre handlers and
// trusted mouse and key input. Kept apart from `npm test` because it needs a downloaded browser
// (`npx playwright install chromium`); run with `npm run test:e2e`
export default defineConfig({
  resolve: {
    alias: { "@kazamap/draw": fileURLToPath(new URL("./src/index.ts", import.meta.url)) },
  },
  // maplibre-gl 6 loads its worker from a file next to it, which Vite's pre-bundling does not copy.
  // The rest is pre-bundled up front: found while a test runs, it would reload the page under the test
  optimizeDeps: {
    exclude: ["maplibre-gl"],
    include: ["flatbush", "@turf/*"],
  },
  test: {
    name: "e2e",
    include: ["e2e/**/*.test.ts"],
    browser: {
      enabled: true,
      provider: playwright(),
      headless: true,
      instances: [{ browser: "chromium" }],
      viewport: { width: 800, height: 600 },
      commands: { mouse },
    },
  },
});
