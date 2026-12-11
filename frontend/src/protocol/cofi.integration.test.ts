import { createHash } from "node:crypto";

import type { Asset, BuiltTx, MeshWallet } from "@meshsdk/core";
import { beforeAll, describe, expect, it } from "vitest";

import { checkDraft, emptyParty, toDateTimeLocal } from "../agreementForm";
import { ADA_INFO } from "../amounts";
import { receiptOf, reserveAccess } from "../detailView";
import { testBlueprint } from "./blueprint.fixture";
import {
  addressToBech32,
  agreementHistory,
  agreementStatus,
  blockfrostAssetTxs,
  plutusAddressFromBech32,
} from "./agreements";
import { ADA, CofiContract } from "./cofi";
import { chainTime, settingsRefFor } from "./settings";
import {
  createOrg,
  devnet,
  freshWallet,
  launchCofiSettings,
  waitForTx,
} from "../testing/devnet";

// End to end on a local Yaci devnet, with the web app's own transaction layer
// (./cofi.ts, ./wallets.ts, ./settings.ts): open a 1,000 ADA invoice between
// two Smart Wallets, deposit both shares, settle, and check every balance.
// The Settings and the Smart Wallets are set up by ../testing/devnet.ts, as
// the off-chain deploy would on preprod.
//
// It runs ONLY when a devnet is live (INDEXER_URL, exported by the devnet
// component's `just test`) and blueprint/plutus.json exists.

const indexerUrl = (process.env.INDEXER_URL ?? "").trim();
const adminUrl = (process.env.YACI_ADMIN_URL ?? "http://localhost:10000").trim();
const canRun = indexerUrl !== "" && testBlueprint !== null;

// When set (by `just test`), a skip is a failure once a devnet is live.
const requireDevnet = (process.env.CARDANO_INIT_REQUIRE_DEVNET ?? "").trim() !== "";
if (requireDevnet && indexerUrl !== "" && testBlueprint === null) {
  describe("frontend cofi on a Yaci devnet", () => {
    it("must run under CARDANO_INIT_REQUIRE_DEVNET (devnet is live)", () => {
      throw new Error("Devnet is live but blueprint/plutus.json is missing: build on-chain first.");
    });
  });
}

const ADA_1 = 1_000_000n;
const FEE_MIN = 2n * ADA_1;
// 1,000 ADA at 25 bps is a fee of 2.5 ADA, split 800/200 → 2 / 0.5.
// Hardcoded, so the fee code is not checked against itself.
const PARTIES = [
  { amount: 800n * ADA_1, fee: 2_000_000n },
  { amount: 200n * ADA_1, fee: 500_000n },
];

const quantityOf = (amount: Asset[], unit: string): bigint =>
  BigInt(amount.find((a) => a.unit === unit)?.quantity ?? "0");

(canRun ? describe : describe.skip)("frontend cofi on a Yaci devnet", () => {
  const net = devnet(indexerUrl, adminUrl);
  const { provider } = net;

  let admin: Awaited<ReturnType<typeof freshWallet>>;
  let ops: Awaited<ReturnType<typeof freshWallet>>;
  let feeAddress: string;
  let orgs: Awaited<ReturnType<typeof createOrg>>[];
  let opener: CofiContract;
  let operational: CofiContract;

  async function submit(built: BuiltTx, signers: MeshWallet[] = [], address?: string) {
    await built.sign(signers.length > 0 ? { signers } : undefined);
    await built.submit();
    await waitForTx(provider, built.txHash, address);
    return built.txHash;
  }

  const balanceAt = async (address: string, unit: string) =>
    (await provider.fetchAddressUTxOs(address)).reduce(
      (sum, u) => sum + quantityOf(u.output.amount, unit),
      0n,
    );

  beforeAll(async () => {
    admin = await freshWallet(net);
    ops = await freshWallet(net);
    feeAddress = (await freshWallet(net, false)).address;

    const launch = await launchCofiSettings({
      provider,
      wallet: admin.wallet,
      network: admin.network,
      params: {
        feeBps: 25,
        feeAddress: plutusAddressFromBech32(feeAddress),
        maxDuration: 90 * 24 * 3_600_000,
        currencies: [{ currency: ADA, feeMin: FEE_MIN }],
      },
    });
    await submit(launch.built);
    const settings = settingsRefFor(launch.deployment, 0);
    const common = { provider, network: admin.network, settings, blueprint: testBlueprint };
    opener = new CofiContract({ ...common, wallet: admin.wallet });
    operational = new CofiContract({ ...common, wallet: ops.wallet });

    orgs = [await createOrg(net, 850n * ADA_1), await createOrg(net, 250n * ADA_1)];
  }, 900_000);

  it("open → deposit A → deposit B → settle", async () => {
    const supplier = (await freshWallet(net, false)).address;
    const opened = await opener.openAgreement({
      invoiceHash: createHash("sha256").update("frontend e2e invoice").digest("hex"),
      supplier,
      currency: ADA,
      parties: PARTIES.map((p, i) => ({
        wallet: orgs[i]!.org.identity,
        amount: p.amount,
        refundTo: orgs[i]!.address,
      })),
      deadline: (await chainTime(provider)) + 3_600_000,
    });
    await submit(opened.built, [], opener.script.address);
    expect(opened.datum.parties.map((p) => p.fee)).toEqual(PARTIES.map((p) => p.fee));

    // Each Smart Wallet loses exactly amount + fee_i.
    for (const [ix, { amount, fee }] of PARTIES.entries()) {
      const org = orgs[ix]!;
      const { walletUtxo, config } = await org.org.fetch();
      const before = walletUtxo.output.amount;
      // The detail screen's check, against the treasury's rule on chain.
      const access = reserveAccess({ treasury: { role: `org${ix}`, ...org.org.identity, wallet: {} as never } }, config, [org.keyHash]);
      expect(access.ok ? access.signer : access.reason).toBe(org.keyHash);
      const built = await operational.deposit(opened.agreementId, ix, {
        wallet: org.org,
        signers: [org.keyHash],
      });
      await submit(built, [ops.wallet, org.wallet], opener.script.address);
      const after = (await org.org.fetch()).walletUtxo.output.amount;
      expect(quantityOf(before, "lovelace") - quantityOf(after, "lovelace"), `party ${ix}`).toBe(
        amount + fee,
      );
    }
    const ready = await opener.fetchAgreement(opened.agreementId);
    expect(agreementStatus(ready.datum, await chainTime(provider)).state).toBe("ready");

    const settled = await opener.settle(opened.agreementId);
    await submit(settled, [], supplier);
    expect(await balanceAt(supplier, "lovelace"), "supplier").toBe(1_000n * ADA_1);
    expect(await balanceAt(feeAddress, "lovelace"), "fee address").toBe(2_500_000n);
    await expect(opener.fetchAgreement(opened.agreementId)).rejects.toThrow(/is not live/);
    expect(await opener.listAgreements()).toEqual([]);

    // The detail screen's receipt, from the agreement's history on chain.
    const history = await agreementHistory(
      { fetchUTxOs: (hash) => provider.fetchUTxOs(hash), assetTxs: blockfrostAssetTxs(provider) },
      opener.script.policyId,
      opened.agreementId,
    );
    const receipt = receiptOf(history, 0);
    expect(receipt?.verified).toBe(true);
    expect(receipt?.kind).toBe("paid");
    expect(receipt?.txHash).toBe(settled.txHash);
    expect(receipt?.lines.map((l) => [addressToBech32(l.address, 0), l.quantity])).toEqual([
      [supplier, 1_000n * ADA_1],
      [feeAddress, 2_500_000n],
    ]);
  }, 600_000);

  // The create screen's path: the form's draft, checked against the terms read
  // from the chain, opens an agreement whose deposits are the ones it previewed.
  it("create screen: draft → open → listed with the previewed deposits", async () => {
    const { params } = await opener.fetchParams();
    const now = await chainTime(provider);
    const supplier = (await freshWallet(net, false)).address;
    const result = checkDraft(
      {
        supplier,
        currency: "lovelace",
        parties: orgs.map((o, i) => ({
          ...emptyParty(`org${i}`),
          amount: i === 0 ? "300,5" : "99",
          refundTo: o.address,
        })),
        deadline: toDateTimeLocal(now + 2 * 3_600_000),
        invoice: { name: "factura.pdf", size: 1, sha256: createHash("sha256").update("screen").digest("hex") },
      },
      {
        params,
        currencies: [ADA_INFO],
        treasuries: orgs.map((o, i) => ({ role: `org${i}`, ...o.org.identity })),
        now,
        networkId: 0,
      },
    );
    if (!result.ok) throw new Error(JSON.stringify(result.errors));

    const opened = await opener.openAgreement(result.terms, now);
    await submit(opened.built, [], opener.script.address);
    const listed = (await opener.listAgreements()).find((a) => a.datum.agreementId === opened.agreementId);
    expect(listed?.datum.parties.map((p) => p.amount + p.fee)).toEqual(result.preview.parties.map((p) => p.deposit));
    expect(listed?.datum.invoiceHash).toBe(result.terms.invoiceHash);
    expect(agreementStatus(listed!.datum, now).state).toBe("open");
  }, 600_000);
});
