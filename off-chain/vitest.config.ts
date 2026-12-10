import { defineConfig } from "vitest/config";

// Test files run one at a time: the integration files share the devnet's
// faucet, which rejects a topup while another one is in flight.
export default defineConfig({
  test: { fileParallelism: false },
});
