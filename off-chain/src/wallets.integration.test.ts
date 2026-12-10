import { existsSync } from "node:fs";

import { config as loadDotenv } from "dotenv";
import { type BuiltTx, MeshWallet, type UTxO, YaciProvider } from "@meshsdk/core";
import { describe, expect, it } from "vitest";

import { resolveNetwork, waitForTx } from "./node.js";
import { paymentKeyHash, type SettingsDeployment } from "./settings.js";
import {
  launchWalletSettings,
  mintSmartWallet,
  OrgWallet,
  type SmartWalletDeployment,
  walletIdentity,
} from "./wallets.js";

// End-to-end integration test against a real local devnet (Yaci DevKit): create
// two organization Smart Wallets (Settings launch + wallet mint) and fund them
// through the library's Deposit. It runs ONLY when a devnet is available
// (INDEXER_URL, written to ../.env by `just -f devnet/Justfile dev` or exported
// by the devnet component's ephemeral `just test`). Unlike the gift-card test it
// does not need the on-chain blueprint: Smart Wallet and Settings ship
// precompiled in @contracts-library/meshjs.

for (const path of ["../.env", ".env.local", ".env"]) {
  if (existsSync(path)) loadDotenv({ path, override: false });
}

const indexerUrl = (process.env.INDEXER_URL ?? "").trim();
const adminUrl = (process.env.YACI_ADMIN_URL ?? "http://localhost:10000").trim();
const canRun = indexerUrl !== "";

// No blueprint gate, so CARDANO_INIT_REQUIRE_DEVNET needs no extra check here:
// the suite only skips when INDEXER_URL is blank, i.e. no devnet is live.

const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Head start given to the other integration file's faucet topups. */
const FAUCET_HEAD_START_MS = 20_000;

/** Sign a built transaction with its payer and submit it. Returns the tx hash. */
async function signAndSubmit(built: BuiltTx): Promise<string> {
  await built.sign();
  await built.submit();
  return built.txHash;
}

/** Poll `fn` until `ok(result)` or we run out of tries. */
async function poll<T>(
  fn: () => Promise<T>,
  ok: (v: T) => boolean,
  tries = 60,
  ms = 1000,
): Promise<T> {
  let last!: T;
  for (let i = 0; i < tries; i++) {
    last = await fn();
    if (ok(last)) return last;
    await wait(ms);
  }
  throw new Error("timed out waiting for the devnet to reach the expected state");
}

const lovelace = (utxo: UTxO): bigint =>
  BigInt(utxo.output.amount.find((a) => a.unit === "lovelace")?.quantity ?? "0");

(canRun ? describe : describe.skip)("Organization Smart Wallets on a Yaci devnet", () => {
  const provider = new YaciProvider(indexerUrl, adminUrl);

  /**
   * Faucet topup, retried: vitest runs the integration files in parallel and
   * Yaci's faucet answers "Topup failed" while another topup is in flight.
   * The first call also waits `FAUCET_HEAD_START_MS`, so the gift-card test
   * (which does not retry) finishes its own topups before this file starts.
   */
  let faucetReady: Promise<void> | undefined;
  async function topup(address: string, ada: string, tries = 20): Promise<void> {
    await (faucetReady ??= wait(FAUCET_HEAD_START_MS));
    for (let i = 1; ; i++) {
      try {
        await provider.addressTopup(address, ada);
        return;
      } catch (error) {
        if (i >= tries) throw error;
        await wait(3000);
      }
    }
  }

  /** A fresh wallet (faucet-funded unless `fund` is false) and the devnet's network. */
  async function freshWallet(fund = true) {
    const brewed = MeshWallet.brew();
    const words = Array.isArray(brewed) ? brewed : String(brewed).split(" ");
    const wallet = new MeshWallet({
      networkId: 0,
      fetcher: provider,
      submitter: provider,
      key: { type: "mnemonic", words },
    });
    await wallet.init();
    const address = await wallet.getChangeAddress();

    if (fund) {
      // NOTE: Yaci's topup amount is in ADA, not lovelace.
      await topup(address, "10"); // collateral
      await topup(address, "1000");
      await topup(address, "1000");
      await poll(
        () => provider.fetchAddressUTxOs(address),
        (utxos) => utxos.length >= 3,
      );
    }

    const network = await resolveNetwork(
      {
        network: "preview",
        networkId: 0,
        provider: { kind: "yaci", url: indexerUrl, adminUrl },
        mnemonic: words,
      },
      provider,
    );
    return { wallet, address, network };
  }

  /** Launch the wallet Settings (1-of-1), mint the Smart Wallet, and fund it. */
  async function createOrg(label: string, fundLovelace: bigint) {
    const { wallet, address, network } = await freshWallet();
    const keyHash = paymentKeyHash(address);
    const input = { provider, wallet, network };

    const launch = await launchWalletSettings({
      ...input,
      config: { members: [keyHash], threshold: 1 },
    });
    await waitForTx(provider, await signAndSubmit(launch.built));

    const minted = await mintSmartWallet({ ...input, settings: launch.settings });
    await waitForTx(
      provider,
      await signAndSubmit(minted.built),
      walletIdentity(minted.deployment, 0).address,
    );

    const org = new OrgWallet({ ...input, deployment: minted.deployment });
    const before = await org.fetch();

    const fund = await org.fund([{ unit: "lovelace", quantity: fundLovelace.toString() }]);
    await waitForTx(provider, await signAndSubmit(fund), org.identity.address);
    const after = await org.fetch();

    return { label, org, before, after, keyHash, fundLovelace };
  }

  it("creates and funds the SPONSOR and COMMUNITY smart wallets", async () => {
    const sponsor = await createOrg("SPONSOR", 50_000_000n);
    const community = await createOrg("COMMUNITY", 20_000_000n);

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
    const { wallet, address, network } = await freshWallet(false);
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
    await expect(new OrgWallet({ ...input, deployment: madeUp }).fetch()).rejects.toThrow();
  }, 300_000);
});
