import { defineConfig } from "vitest/config";

// Unit tests cover the pure modules (configuration, chain answers) in Node,
// without the browser polyfills of ./vite.config.ts.
export default defineConfig({
  test: { environment: "node", include: ["src/**/*.test.ts"] },
});
