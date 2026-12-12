import { createHash } from "node:crypto";

import type { BuiltTx } from "@meshsdk/core";
import { beforeAll, describe, expect, it } from "vitest";

import { receiptOf, reserveAccess } from "./detailView";
import { ownTreasuryEntry, OwnTreasuryStore } from "./ownTreasuries";
import { agreementHistory, blockfrostAssetTxs, plutusAddressFromBech32 } from "./protocol/agreements";
import { testBlueprint } from "./protocol/blueprint.fixture";
import { ADA, CofiContract } from "./protocol/cofi";
import { chainTime, paymentKeyHash, settingsRefFor } from "./protocol/settings";
import { OrgWallet } from "./protocol/wallets";
import { devnet, freshWallet, launchCofiSettings, waitForTx } from "./testing/devnet";
import { finishTreasury, startTreasury, type TreasuryContext } from "./treasuryActions";

// End to end on a local Yaci devnet, the way a person with nothing but a test
// wallet runs a whole agreement from the app: make two treasuries with the
// treasury screen's steps (./treasuryActions.ts), open an agreement between
// them, reserve both shares from the same wallet and settle.
//
// It runs ONLY when a devnet is live (INDEXER_URL, exported by the devnet
// component's `just test`) and blueprint/plutus.json exists; under
// CARDANO_INIT_REQUIRE_DEVNET, ./protocol/cofi.integration.test.ts fails a
// missing blueprint.

const indexerUrl = (process.env.INDEXER_URL ?? "").trim();
const adminUrl = (process.env.YACI_ADMIN_URL ?? "http://localhost:10000").trim();
const canRun = indexerUrl !== "" && testBlueprint !== null;

const ADA_1 = 1_000_000n;
const WAITING = { timeoutMs: 180_000, everyMs: 2_000 };

/** In memory, as localStorage keeps it in the app. */
function memoryStorage() {
  const items = new Map<string, string>();
  return { getItem: (k: string) => items.get(k) ?? null, setItem: (k: string, v: string) => void items.set(k, v) };
}

(canRun ? describe : describe.skip)("treasuries made from the app, on a Yaci devnet", () => {
  const net = devnet(indexerUrl, adminUrl);
  const { provider } = net;

  let person: Awaited<ReturnType<typeof freshWallet>>;
  let ctx: TreasuryContext;
  let settings: ReturnType<typeof settingsRefFor>;

  async function submit(built: BuiltTx, address?: string) {
    await built.sign();
    await built.submit();
    await waitForTx(provider, built.txHash, address);
    return built.txHash;
  }

  beforeAll(async () => {
    const admin = await freshWallet(net);
    const feeAddress = (await freshWallet(net, false)).address;
    const launch = await launchCofiSettings({
      provider,
      wallet: admin.wallet,
      network: admin.network,
      params: {
        feeBps: 25,
        feeAddress: plutusAddressFromBech32(feeAddress),
        maxDuration: 90 * 24 * 3_600_000,
        currencies: [{ currency: ADA, feeMin: 2n * ADA_1 }],
      },
    });
    await submit(launch.built);
    settings = settingsRefFor(launch.deployment, 0);

    person = await freshWallet(net);
    ctx = { provider, wallet: person.wallet, network: person.network };
  }, 600_000);

  it("makes two treasuries, one of them resumed after a reload, then funds a whole agreement from them", async () => {
    const storage = memoryStorage();
    const store = new OwnTreasuryStore(storage, "devnet");
    const steps: string[] = [];
    const onProgress = ({ step, phase }: { step: string; phase: string }) => {
      if (steps.at(-1) !== `${step}:${phase}`) steps.push(`${step}:${phase}`);
    };

    // A: every step in one go, as the screen's form does.
    const startedA = await startTreasury(ctx, "Tesorería A", store, onProgress, WAITING);
    const a = await finishTreasury(ctx, startedA, 300n * ADA_1, store, onProgress, WAITING);
    // Each step waits for its own block before the next one is built.
    expect(steps).toEqual([
      "settings:building",
      "settings:signing",
      "settings:sending",
      "settings:confirming",
      "wallet:building",
      "wallet:signing",
      "wallet:sending",
      "wallet:confirming",
      "deposit:building",
      "deposit:signing",
      "deposit:sending",
      "deposit:confirming",
    ]);

    // B: the Settings is sent, then the tab closes; a new store on the same
    // storage (a reload) finishes it from the record.
    await startTreasury(ctx, "Tesorería B", store, () => {}, WAITING);
    const reloaded = new OwnTreasuryStore(storage, "devnet");
    const pendingB = reloaded.getSnapshot().find((t) => t.name === "Tesorería B")!;
    expect(pendingB.wallet).toBeUndefined();
    const b = await finishTreasury(ctx, pendingB, 150n * ADA_1, reloaded, () => {}, WAITING);
    expect(reloaded.getSnapshot().map((t) => [t.name, t.wallet !== undefined])).toEqual([
      ["Tesorería A", true],
      ["Tesorería B", true],
    ]);

    // Each treasury has the person as its only member and holds its deposit.
    const member = paymentKeyHash(person.address);
    const entries = [a, b].map((t) => ownTreasuryEntry(t, 0)!);
    const orgs = entries.map((e) => new OrgWallet({ ...ctx, deployment: e.wallet! }));
    orgs.forEach((org, i) => expect(org.identity.policyId).toBe(entries[i]!.policyId));
    const fetched = await Promise.all(orgs.map((o) => o.fetch()));
    expect(fetched.map((f) => f.config)).toEqual([
      { members: [member], threshold: 1 },
      { members: [member], threshold: 1 },
    ]);
    const lovelaceOf = (i: number) =>
      BigInt(fetched[i]!.walletUtxo.output.amount.find((x) => x.unit === "lovelace")!.quantity);
    expect(lovelaceOf(0)).toBeGreaterThanOrEqual(300n * ADA_1);
    expect(lovelaceOf(1)).toBeGreaterThanOrEqual(150n * ADA_1);

    // An agreement between them, opened and paid by the same wallet.
    const contract = new CofiContract({ ...ctx, settings, blueprint: testBlueprint });
    const supplier = (await freshWallet(net, false)).address;
    const opened = await contract.openAgreement({
      invoiceHash: createHash("sha256").update("own treasuries e2e").digest("hex"),
      supplier,
      currency: ADA,
      parties: [
        { wallet: orgs[0]!.identity, amount: 200n * ADA_1, refundTo: a.refundTo },
        { wallet: orgs[1]!.identity, amount: 50n * ADA_1, refundTo: b.refundTo },
      ],
      deadline: (await chainTime(provider)) + 3_600_000,
    });
    await submit(opened.built, contract.script.address);

    for (const [ix, org] of orgs.entries()) {
      // The detail screen lets this wallet reserve for both.
      const access = reserveAccess({ treasury: entries[ix] }, fetched[ix]!.config, [member]);
      expect(access.ok ? access.signer : access.reason).toBe(member);
      const built = await contract.deposit(opened.agreementId, ix, { wallet: org, signers: [member] });
      await submit(built, contract.script.address);
    }

    const settled = await contract.settle(opened.agreementId);
    await submit(settled, supplier);
    const history = await agreementHistory(
      { fetchUTxOs: (hash) => provider.fetchUTxOs(hash), assetTxs: blockfrostAssetTxs(provider) },
      contract.script.policyId,
      opened.agreementId,
    );
    const receipt = receiptOf(history, 0);
    expect(receipt?.kind).toBe("paid");
    expect(receipt?.verified).toBe(true);
    expect(receipt?.lines[0]?.quantity).toBe(250n * ADA_1);
  }, 900_000);
});
