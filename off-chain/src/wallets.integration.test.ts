import { existsSync } from "node:fs";

import { config as loadDotenv } from "dotenv";
import { type UTxO } from "@meshsdk/core";
import { describe, expect, it } from "vitest";

import { paymentKeyHash, type SettingsDeployment } from "./settings.js";
import { createOrg, devnet, freshWallet } from "./testing/devnet.js";
import { mintSmartWallet, OrgWallet, type SmartWalletDeployment } from "./wallets.js";

// End-to-end integration test against a real local devnet (Yaci DevKit): create
// two organization Smart Wallets (Settings launch + wallet mint) and fund them
// through the library's Deposit. It runs ONLY when a devnet is available
// (INDEXER_URL, written to ../.env by `just -f devnet/Justfile dev` or exported
// by the devnet component's ephemeral `just test`). Unlike the gift-card test it
// does not need the on-chain blueprint: Smart Wallet and Settings ship
// precompiled in @contracts-library/meshjs. Test files run one at a time
// (../vitest.config.ts) because the integration files share the devnet's faucet.

for (const path of ["../.env", ".env.local", ".env"]) {
  if (existsSync(path)) loadDotenv({ path, override: false });
}

const indexerUrl = (process.env.INDEXER_URL ?? "").trim();
const adminUrl = (process.env.YACI_ADMIN_URL ?? "http://localhost:10000").trim();
const canRun = indexerUrl !== "";

// No blueprint gate, so CARDANO_INIT_REQUIRE_DEVNET needs no extra check here:
// the suite only skips when INDEXER_URL is blank, i.e. no devnet is live.

const lovelace = (utxo: UTxO): bigint =>
  BigInt(utxo.output.amount.find((a) => a.unit === "lovelace")?.quantity ?? "0");

(canRun ? describe : describe.skip)("Organization Smart Wallets on a Yaci devnet", () => {
  const net = devnet(indexerUrl, adminUrl);
  const { provider } = net;

  it("creates and funds the SPONSOR and COMMUNITY smart wallets", async () => {
    const sponsor = await createOrg(net, "SPONSOR", 50_000_000n);
    const community = await createOrg(net, "COMMUNITY", 20_000_000n);

    for (const { label, org, before, after, keyHash, fundLovelace } of [sponsor, community]) {
      const { policyId, nftName, address } = org.identity;
      expect(policyId, label).toMatch(/^[0-9a-f]{56}$/);
      expect(
        after.walletUtxo.output.amount.find((a) => a.unit === policyId + nftName)?.quantity,
        label,
      ).toBe("1");
      expect(lovelace(after.walletUtxo), label).toBe(lovelace(before.walletUtxo) + fundLovelace);
      expect(after.config, label).toEqual({ members: [keyHash], threshold: 1 });
      // No NFT-less outputs were left at the wallet address.
      expect(await provider.fetchAddressUTxOs(address), label).toHaveLength(1);
    }

    expect(sponsor.org.identity.policyId).not.toBe(community.org.identity.policyId);
    expect(sponsor.org.identity.address).not.toBe(community.org.identity.address);
  }, 600_000);

  it("refuses to mint on, or read, a wallet whose Settings was never launched", async () => {
    // No transactions: both checks fail before anything is built.
    const { wallet, address, network } = await freshWallet(net, false);
    const input = { provider, wallet, network };
    const keyHash = paymentKeyHash(address);
    const neverLaunched: SettingsDeployment = {
      seedUtxo: { txHash: "ab".repeat(32), outputIndex: 7 },
      authKeyHash: keyHash,
      applyDelay: 0,
    };

    await expect(mintSmartWallet({ ...input, settings: neverLaunched })).rejects.toThrow(
      /Settings UTxO not found/,
    );

    const madeUp: SmartWalletDeployment = {
      settings: neverLaunched,
      seedUtxo: { txHash: "cd".repeat(32), outputIndex: 3 },
      adminKeyHash: keyHash,
      walletTokenName: "57414c4c4554",
    };
    await expect(new OrgWallet({ ...input, deployment: madeUp }).fetch()).rejects.toThrow(
      /Expected exactly one wallet UTxO/,
    );
  }, 300_000);
});
