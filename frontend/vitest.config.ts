import { defineConfig } from "vitest/config";

// Unit tests cover the pure modules (configuration, chain answers) in Node,
// without the browser polyfills of ./vite.config.ts. Test files run one at a
// time, as in off-chain: the integration files share the devnet's faucet,
// which rejects a topup while another one is in flight.
export default defineConfig({
  test: { environment: "node", include: ["src/**/*.test.ts"], fileParallelism: false },
});
