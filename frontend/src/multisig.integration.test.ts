import { createHash } from "node:crypto";

import { deserializeAddress, networkConfig } from "@meshsdk/core";
import { beforeAll, describe, expect, it } from "vitest";

import type { ChainProvider } from "./chain";
import { checkedFetcher } from "./cofiChain";
import { signDepositRequest } from "./multisigDeposit";
import { type OrderSource, readLink, readOrder, reviewOrder, signOrder, submitOrder } from "./multisigReview";
import { type OwnTreasury, OwnTreasuryStore } from "./ownTreasuries";
import { plutusAddressFromBech32 } from "./protocol/agreements";
import { testBlueprint } from "./protocol/blueprint.fixture";
import { ADA, CofiContract, TX_TTL_MS } from "./protocol/cofi";
import { chainTime, settingsRefFor } from "./protocol/settings";
import { OrgWallet } from "./protocol/wallets";
import { signingUrl, viewOf } from "./routes";
import { devnet, freshWallet, launchCofiSettings, signAndSubmit, waitForTx } from "./testing/devnet";
import { finishTreasury, startTreasury, type TreasuryContext } from "./treasuryActions";
import { checkCoSigners } from "./treasuryMembers";

// End to end on a local Yaci devnet: two people make a 2-of-2 treasury from
// the app, one starts its deposit and hands on the link, the other reviews,
// signs and sends it, and the agreement settles. The ledger is the judge of
// what the offline tests cannot show: that it takes the transaction with the
// merged signatures and its fee, and refuses it with one missing.
//
// A deposit here is valid for 3 minutes and not the app's 12 hours: a devnet
// refuses a bound past its short horizon (./protocol/cofi.ts `TX_TTL_MS`).
//
// It runs ONLY when a devnet is live (INDEXER_URL, exported by the devnet
// component's `just test`) and blueprint/plutus.json exists; under
// CARDANO_INIT_REQUIRE_DEVNET, ./protocol/cofi.integration.test.ts fails a
// missing blueprint.

const indexerUrl = (process.env.INDEXER_URL ?? "").trim();
const adminUrl = (process.env.YACI_ADMIN_URL ?? "http://localhost:10000").trim();
const canRun = indexerUrl !== "" && testBlueprint !== null;

/** The name the link carries: a devnet has none of its own, and any test network's does. */
const LINK_NETWORK = "preview";
const ADA_1 = 1_000_000n;
const WAITING = { timeoutMs: 180_000, everyMs: 2_000 };

function memoryStore() {
  const items = new Map<string, string>();
  return new OwnTreasuryStore(
    { getItem: (k) => items.get(k) ?? null, setItem: (k, v) => void items.set(k, v) },
    "devnet",
  );
}

(canRun ? describe : describe.skip)("a deposit signed by two people, on a Yaci devnet", () => {
  const net = devnet(indexerUrl, adminUrl);
  const { provider } = net;

  let ana: Awaited<ReturnType<typeof freshWallet>>;
  let beto: Awaited<ReturnType<typeof freshWallet>>;
  let settings: ReturnType<typeof settingsRefFor>;

  const contextOf = (who: typeof ana): TreasuryContext => ({ provider, wallet: who.wallet, network: ana.network });
  const keyOf = (who: typeof ana) => deserializeAddress(who.address).pubKeyHash;
  const contractOf = (who: typeof ana) =>
    new CofiContract({ ...contextOf(who), settings, blueprint: testBlueprint, ttlMs: TX_TTL_MS });
  const orgOf = (who: typeof ana, treasury: OwnTreasury) =>
    new OrgWallet({ ...contextOf(who), deployment: treasury.wallet! });

  beforeAll(async () => {
    const admin = await freshWallet(net);
    const launch = await launchCofiSettings({
      provider,
      wallet: admin.wallet,
      network: admin.network,
      params: {
        feeBps: 25,
        feeAddress: plutusAddressFromBech32((await freshWallet(net, false)).address),
        maxDuration: 90 * 24 * 3_600_000,
        currencies: [{ currency: ADA, feeMin: 2n * ADA_1 }],
      },
    });
    await waitForTx(provider, await signAndSubmit(launch.built));
    settings = settingsRefFor(launch.deployment, 0);
    ana = await freshWallet(net);
    beto = await freshWallet(net);
  }, 600_000);

  it("goes from a 2-of-2 treasury to a settled agreement through the signing link", async () => {
    expect(networkConfig(ana.network).networkId).toBe(0);

    // Ana makes the shared treasury with Beto's address; Beto one of his own.
    const { signers } = checkCoSigners([beto.address], 2, [keyOf(ana)]);
    const shared = memoryStore();
    const startedShared = await startTreasury(contextOf(ana), "Compartida", shared, () => {}, WAITING, signers!);
    const sharedTreasury = await finishTreasury(contextOf(ana), startedShared, 150n * ADA_1, shared, () => {}, WAITING);
    const own = memoryStore();
    const startedOwn = await startTreasury(contextOf(beto), "De Beto", own, () => {}, WAITING);
    const ownTreasury = await finishTreasury(contextOf(beto), startedOwn, 100n * ADA_1, own, () => {}, WAITING);
    const sharedOrg = orgOf(ana, sharedTreasury);
    expect((await sharedOrg.fetch()).config).toEqual({ members: [keyOf(ana), keyOf(beto)], threshold: 2 });

    const contract = contractOf(ana);
    const { address: cofiAddress } = contract.script;
    const supplier = (await freshWallet(net, false)).address;
    const opened = await contract.openAgreement({
      invoiceHash: createHash("sha256").update("multisig e2e").digest("hex"),
      supplier,
      currency: ADA,
      parties: [
        { wallet: sharedOrg.identity, amount: 80n * ADA_1, refundTo: sharedTreasury.refundTo },
        { wallet: orgOf(beto, ownTreasury).identity, amount: 20n * ADA_1, refundTo: ownTreasury.refundTo },
      ],
      deadline: (await chainTime(provider)) + 3_600_000,
    });
    await waitForTx(provider, await signAndSubmit(opened.built), cofiAddress);

    /** Ana prepares and signs the shared treasury's deposit: the link she sends. */
    const prepare = async () => {
      const { payload } = await signDepositRequest(
        {
          contract: contractOf(ana),
          wallet: sharedOrg,
          api: ana.wallet,
          network: LINK_NETWORK,
          clock: ana.network,
          now: await chainTime(provider),
        },
        opened.agreementId, 0, keyOf(ana), signers!.members, () => {},
      );
      return signingUrl({ origin: "https://confi.site", pathname: "/" }, payload);
    };
    /** What Beto's browser reads from a link. */
    const openLink = (url: string) => {
      const view = viewOf(new URL(url).hash);
      const link = view.kind === "sign" ? readLink(view.payload, LINK_NETWORK) : null;
      if (link === null || !link.ok) throw new Error("the link does not read");
      return link;
    };
    // Beto has the link and the chain, not the treasury's record. Yaci Store
    // speaks Blockfrost's API, as Demeter does.
    const source: OrderSource = {
      network: LINK_NETWORK,
      clock: ana.network,
      cofi: contract.script,
      fetcher: checkedFetcher(provider as unknown as ChainProvider, "demeter"),
      outputs: provider,
      submitter: provider,
      now: () => chainTime(provider),
    };
    const review = async (link: ReturnType<typeof openLink>) =>
      reviewOrder(ana.network, link.request, await readOrder(source, link.request), [keyOf(beto)]);

    // A link goes stale when another party reserves: Beto's own treasury does.
    const stale = openLink(await prepare());
    expect(await review(stale)).toMatchObject({ kind: "open", completes: true });
    const otherDeposit = await contractOf(beto).deposit(opened.agreementId, 1, {
      wallet: orgOf(beto, ownTreasury),
      signers: [keyOf(beto)],
    });
    await waitForTx(provider, await signAndSubmit(otherDeposit), cofiAddress);
    expect(await review(stale)).toEqual({ kind: "stale", reason: "agreement-changed" });

    // A new one, on the agreement as it is now.
    const link = openLink(await prepare());
    const open = await review(link);
    expect(open).toMatchObject({ kind: "open", completes: true, access: { kind: "can-sign", signer: keyOf(beto) } });
    if (open.kind !== "open") return;

    // With Ana's signature alone the ledger refuses it. That the signature is
    // the reason shows below: the same body is accepted with Beto's.
    await expect(provider.submitTx(link.request.tx)).rejects.toBeDefined();
    expect((await contract.fetchAgreement(opened.agreementId)).datum.parties[0]!.deposited).toBe(false);

    const signed = await signOrder(source, link.request, beto.wallet, () => {});
    if (signed.kind !== "signed") throw new Error(`blocked: ${JSON.stringify(signed.review.kind)}`);
    expect(signed.status).toMatchObject({ ready: true, txId: link.txId });

    // The fee Ana's app fixed covers the size with both signatures, and the
    // scripts on top: the node checks the exact sum when it takes it.
    const { minFeeA, minFeeB } = await provider.fetchProtocolParameters();
    expect(open.summary.networkFee).toBeGreaterThan(BigInt(Math.ceil(minFeeA * (signed.request.tx.length / 2) + minFeeB)));

    const before = (await sharedOrg.fetch()).walletUtxo.output.amount;
    expect(await submitOrder(source, signed.request, () => {})).toEqual({ kind: "sent", txHash: link.txId });
    await waitForTx(provider, link.txId, cofiAddress);
    expect(await review(link)).toMatchObject({ kind: "done", txHash: link.txId });
    const reserved = await contract.fetchAgreement(opened.agreementId);
    expect(reserved.datum.parties.map((p) => p.deposited)).toEqual([true, true]);
    const lovelaceOf = (amount: typeof before) => BigInt(amount.find((a) => a.unit === "lovelace")!.quantity);
    expect(lovelaceOf(before) - lovelaceOf((await sharedOrg.fetch()).walletUtxo.output.amount)).toBe(open.summary.deposit);

    const settled = await contractOf(beto).settle(opened.agreementId);
    await waitForTx(provider, await signAndSubmit(settled), supplier);
    const paid = (await provider.fetchAddressUTxOs(supplier)).reduce((sum, u) => sum + lovelaceOf(u.output.amount), 0n);
    expect(paid).toBe(100n * ADA_1);
  }, 900_000);
});
