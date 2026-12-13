import { createHash } from "node:crypto";

import { type Asset, deserializeAddress } from "@meshsdk/core";
import { beforeAll, describe, expect, it } from "vitest";

import type { ChainProvider } from "./chain";
import { checkedFetcher } from "./cofiChain";
import { isContention } from "./detailView";
import { signDepositRequest } from "./multisigDeposit";
import {
  mergeLink,
  type OpenReview,
  type OrderReview,
  type OrderSource,
  readLink,
  readOrder,
  reviewOrder,
  signOrder,
  submitOrder,
} from "./multisigReview";
import { type OwnTreasury, OwnTreasuryStore } from "./ownTreasuries";
import { plutusAddressFromBech32 } from "./protocol/agreements";
import { testBlueprint } from "./protocol/blueprint.fixture";
import { ADA, CofiContract, TX_TTL_MS } from "./protocol/cofi";
import { chainTime, findSettingsUtxo, settingsRefFor } from "./protocol/settings";
import { OrgWallet } from "./protocol/wallets";
import { signingUrl, viewOf } from "./routes";
import { devnet, freshWallet, launchCofiSettings, poll, signAndSubmit, waitForTx } from "./testing/devnet";
import { finishTreasury, fundTreasury, startTreasury, type TreasuryContext } from "./treasuryActions";
import { checkCoSigners } from "./treasuryMembers";

// End to end on a local Yaci devnet: people make treasuries of several members
// from the app, one starts a deposit and hands on the link, and the others
// review it, sign it and send it, until the agreement settles or is refunded.
// The ledger is the judge of what the offline tests cannot show: that it takes
// the larger Settings of a long rule, and the transaction with the merged
// signatures and its fee, and refuses it with one missing.
//
// Each stage runs in a `step`, whose name starts the message of a failure.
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

/** Run a stage of a flow; if it fails, say which one. */
async function step<T>(name: string, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (cause) {
    // Mesh's providers throw strings.
    const error = cause instanceof Error ? cause : new Error(String(cause));
    error.message = `[step: ${name}] ${error.message}`;
    throw error;
  }
}

const lovelaceOf = (amount: Asset[]) => BigInt(amount.find((a) => a.unit === "lovelace")?.quantity ?? "0");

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

  type Person = Awaited<ReturnType<typeof freshWallet>>;
  let ana: Person;
  let beto: Person;
  /** Signs and never pays: no funds. */
  let caro: Person;
  let settings: ReturnType<typeof settingsRefFor>;

  const contextOf = (who: Person): TreasuryContext => ({ provider, wallet: who.wallet, network: ana.network });
  const keyOf = (who: Person) => deserializeAddress(who.address).pubKeyHash;
  const contractOf = (who: Person) =>
    new CofiContract({ ...contextOf(who), settings, blueprint: testBlueprint, ttlMs: TX_TTL_MS });
  const orgOf = (who: Person, treasury: OwnTreasury) =>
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
    caro = await freshWallet(net, false);
  }, 600_000);

  /** A treasury made and funded with the screen's steps, with `others` given by their addresses. */
  async function makeTreasury(name: string, maker: Person, others: Person[], threshold: number, fund: bigint) {
    const store = memoryStore();
    const { signers } = checkCoSigners(others.map((p) => p.address), threshold, [keyOf(maker)]);
    if (others.length > 0 && signers === null) throw new Error("the form refuses the co-signers");
    const started = await startTreasury(
      contextOf(maker), name, store, () => {}, WAITING, others.length > 0 ? signers! : undefined,
    );
    const treasury = await finishTreasury(contextOf(maker), started, fund, store, () => {}, WAITING);
    const org = orgOf(maker, treasury);
    expect((await org.fetch()).config).toEqual({ members: [maker, ...others].map(keyOf), threshold });
    return { treasury, org };
  }
  type Made = Awaited<ReturnType<typeof makeTreasury>>;

  /** Ana opens an agreement of 80 and 20 ADA between two treasuries. */
  async function openAgreement(first: Made, second: Made, deadline: number, refundTo: string) {
    const contract = contractOf(ana);
    const supplier = (await freshWallet(net, false)).address;
    const opened = await contract.openAgreement({
      invoiceHash: createHash("sha256").update(`multisig e2e ${deadline}`).digest("hex"),
      supplier,
      currency: ADA,
      parties: [
        { wallet: first.org.identity, amount: 80n * ADA_1, refundTo },
        { wallet: second.org.identity, amount: 20n * ADA_1, refundTo: second.treasury.refundTo },
      ],
      deadline,
    });
    await waitForTx(provider, await signAndSubmit(opened.built), contract.script.address);
    return { agreementId: opened.agreementId, supplier, deposit: opened.datum.parties[0]!.amount + opened.datum.parties[0]!.fee };
  }

  /** Ana prepares and signs the first party's deposit: the link she sends. */
  async function prepareLink(made: Made, agreementId: string, coSigners: Person[]): Promise<string> {
    const { payload } = await signDepositRequest(
      {
        contract: contractOf(ana),
        wallet: made.org,
        api: ana.wallet,
        network: LINK_NETWORK,
        clock: ana.network,
        now: await chainTime(provider),
      },
      agreementId, 0, keyOf(ana), coSigners.map(keyOf), () => {},
    );
    return signingUrl({ origin: "https://confi.site", pathname: "/" }, payload);
  }

  /** What a co-signer's browser reads from a link. */
  function openLink(url: string) {
    const view = viewOf(new URL(url).hash);
    const link = view.kind === "sign" ? readLink(view.payload, LINK_NETWORK) : null;
    if (link === null || !link.ok) throw new Error("the link does not read");
    return link;
  }
  type Link = ReturnType<typeof openLink>;

  // A co-signer has the link and the chain, not the treasury's record. Yaci
  // Store speaks Blockfrost's API, as Demeter does.
  const source = (): OrderSource => ({
    network: LINK_NETWORK,
    clock: ana.network,
    cofi: contractOf(ana).script,
    fetcher: checkedFetcher(provider as unknown as ChainProvider, "demeter"),
    outputs: provider,
    submitter: provider,
    now: () => chainTime(provider),
  });
  const review = async (link: Link, who: Person): Promise<OrderReview> =>
    reviewOrder(ana.network, link.request, await readOrder(source(), link.request), [keyOf(who)]);
  async function openReview(link: Link, who: Person): Promise<OpenReview> {
    const result = await review(link, who);
    if (result.kind !== "open") {
      throw new Error(`the order is not open: ${JSON.stringify({ ...result, agreement: undefined })}`);
    }
    return result;
  }
  async function sign(link: Link, who: Person) {
    const result = await signOrder(source(), link.request, who.wallet, () => {});
    if (result.kind !== "signed") throw new Error(`signing was blocked: ${result.review.kind}`);
    return result;
  }

  it("2 of 2: refused with a signature missing, taken with both, and settled", async () => {
    const shared = await step("make the 2-of-2 treasury", () => makeTreasury("Compartida", ana, [beto], 2, 150n * ADA_1));
    const own = await step("make Beto's own treasury", () => makeTreasury("De Beto", beto, [], 1, 100n * ADA_1));
    const { agreementId, supplier, deposit } = await step("open the agreement", async () =>
      openAgreement(shared, own, (await chainTime(provider)) + 3_600_000, shared.treasury.refundTo),
    );
    const contract = contractOf(ana);
    const { address: cofiAddress } = contract.script;

    await step("a link goes stale when the other party reserves", async () => {
      const stale = openLink(await prepareLink(shared, agreementId, [beto]));
      expect(await openReview(stale, beto)).toMatchObject({ completes: true });
      const built = await contractOf(beto).deposit(agreementId, 1, { wallet: own.org, signers: [keyOf(beto)] });
      await waitForTx(provider, await signAndSubmit(built), cofiAddress);
      expect(await review(stale, beto)).toEqual({ kind: "stale", reason: "agreement-changed" });
    });

    const link = await step("make a new link", async () => openLink(await prepareLink(shared, agreementId, [beto])));
    const open = await step("review it as the co-signer", () => openReview(link, beto));
    expect(open).toMatchObject({ completes: true, access: { kind: "can-sign", signer: keyOf(beto) } });
    expect(open.treasury.admin).toEqual({ kind: "key", hash: keyOf(ana) });

    // That the signature is the reason shows below: the same body is accepted with Beto's.
    await step("the ledger refuses it with one signature", async () => {
      await expect(provider.submitTx(link.request.tx)).rejects.toBeDefined();
      expect((await contract.fetchAgreement(agreementId)).datum.parties[0]!.deposited).toBe(false);
    });

    const signed = await step("sign it as the co-signer", () => sign(link, beto));
    expect(signed.status).toMatchObject({ ready: true, txId: link.txId });
    // The fee Ana's app fixed covers the size with both signatures, and the
    // scripts on top: the node checks the exact sum when it takes it.
    const { minFeeA, minFeeB } = await provider.fetchProtocolParameters();
    expect(open.summary.networkFee).toBeGreaterThan(BigInt(Math.ceil(minFeeA * (signed.request.tx.length / 2) + minFeeB)));

    await step("send it, and the treasury loses exactly its share", async () => {
      const before = lovelaceOf((await shared.org.fetch()).walletUtxo.output.amount);
      expect(await submitOrder(source(), signed.request, () => {})).toEqual({ kind: "sent", txHash: link.txId });
      await waitForTx(provider, link.txId, cofiAddress);
      expect(await review(link, beto)).toMatchObject({ kind: "done", txHash: link.txId });
      expect(before - lovelaceOf((await shared.org.fetch()).walletUtxo.output.amount)).toBe(deposit);
    });

    await step("settle", async () => {
      const settled = await contractOf(beto).settle(agreementId);
      await waitForTx(provider, await signAndSubmit(settled), supplier);
      const paid = (await provider.fetchAddressUTxOs(supplier)).reduce((sum, u) => sum + lovelaceOf(u.output.amount), 0n);
      expect(paid).toBe(100n * ADA_1);
    });
  }, 900_000);

  it("2 of 3: the maker and the third member, after funding the treasury killed the first link; sent twice", async () => {
    const shared = await step("make the 2-of-3 treasury", () => makeTreasury("De tres", ana, [beto, caro], 2, 100n * ADA_1));
    await step("its Settings holds more than the library's default", async () => {
      const utxo = await findSettingsUtxo(provider, shared.org.settingsRef);
      expect(lovelaceOf(utxo!.output.amount)).toBeGreaterThan(1_500_000n);
    });
    const own = await step("make Beto's own treasury", () => makeTreasury("Otra de Beto", beto, [], 1, 50n * ADA_1));
    const { agreementId, deposit } = await step("open the agreement", async () =>
      openAgreement(shared, own, (await chainTime(provider)) + 3_600_000, shared.treasury.refundTo),
    );

    await step("funding the treasury kills the link", async () => {
      const link = openLink(await prepareLink(shared, agreementId, [caro]));
      expect((await openReview(link, caro)).access).toEqual({ kind: "can-sign", signer: keyOf(caro) });
      expect((await openReview(link, beto)).access).toEqual({ kind: "not-chosen" });
      // Anyone may fund it: Beto does.
      await fundTreasury(contextOf(beto), shared.treasury, 5n * ADA_1, () => {}, WAITING);
      await poll(() => review(link, caro), (r) => r.kind === "stale", 30, 2_000);
      expect(await review(link, caro)).toEqual({ kind: "stale", reason: "treasury-changed" });
      expect(await signOrder(source(), link.request, caro.wallet, () => {})).toMatchObject({ kind: "blocked" });
    });

    const link = await step("make the link again", async () => openLink(await prepareLink(shared, agreementId, [caro])));
    const signed = await step("sign it as the third member", () => sign(link, caro));
    expect(signed.status.ready).toBe(true);

    await step("send it twice: the second is no error for the person", async () => {
      expect(await submitOrder(source(), signed.request, () => {})).toEqual({ kind: "sent", txHash: link.txId });
      // At once, before the block: the node refuses it or takes it as the same.
      // A refusal must read as a race, which the screen waits out.
      const second = await submitOrder(source(), signed.request, () => {}).catch((error: unknown) => ({ error }));
      if ("error" in second) expect(isContention(second.error), `the node said: ${String(second.error)}`).toBe(true);
      await waitForTx(provider, link.txId, contractOf(ana).script.address);
      expect(await submitOrder(source(), signed.request, () => {})).toMatchObject({
        kind: "blocked",
        review: { kind: "done", txHash: link.txId },
      });
    });
    const { datum } = await contractOf(ana).fetchAgreement(agreementId);
    expect(datum.parties[0]).toMatchObject({ deposited: true, amount: 80n * ADA_1 });
    expect(datum.parties[0]!.amount + datum.parties[0]!.fee).toBe(deposit);
  }, 900_000);

  it("3 of 3: two sign the same link at once, merged and sent, then refunded in full after the deadline", async () => {
    const shared = await step("make the 3-of-3 treasury", () => makeTreasury("Todos", ana, [beto, caro], 3, 100n * ADA_1));
    const own = await step("make Beto's own treasury", () => makeTreasury("Tercera de Beto", beto, [], 1, 5n * ADA_1));
    // An address nothing else pays: its balance is the refund.
    const refundTo = (await freshWallet(net, false)).address;
    const { agreementId, deposit } = await step("open an agreement that expires soon", async () =>
      openAgreement(shared, own, (await chainTime(provider)) + 120_000, refundTo),
    );

    const merged = await step("sign in parallel and merge", async () => {
      const url = await prepareLink(shared, agreementId, [beto, caro]);
      const [byBeto, byCaro] = await Promise.all([sign(openLink(url), beto), sign(openLink(url), caro)]);
      expect([byBeto.status.ready, byCaro.status.ready]).toEqual([false, false]);
      const payers = (await openReview(openLink(url), beto)).summary.payerKeyHashes;
      const result = await mergeLink(
        byBeto.request,
        signingUrl({ origin: "https://confi.site", pathname: "/" }, byCaro.payload),
        payers,
      );
      if (result.kind !== "merged") throw new Error(`not merged: ${JSON.stringify(result)}`);
      return result;
    });
    await step("send the merged order", async () => {
      const sent = await submitOrder(source(), merged.request, () => {});
      if (sent.kind !== "sent") throw new Error(`blocked: ${sent.review.kind}`);
      await waitForTx(provider, sent.txHash, contractOf(ana).script.address);
    });

    await step("refund after the deadline: share and fee, to refundTo", async () => {
      const { datum } = await contractOf(ana).fetchAgreement(agreementId);
      expect(datum.parties.map((p) => p.deposited)).toEqual([true, false]);
      await poll(() => chainTime(provider), (now) => now >= datum.deadline, 180, 1_000);
      const refund = await contractOf(beto).refund(agreementId);
      await waitForTx(provider, await signAndSubmit(refund), refundTo);
      const back = (await provider.fetchAddressUTxOs(refundTo)).reduce((sum, u) => sum + lovelaceOf(u.output.amount), 0n);
      expect(back).toBe(deposit);
    });
  }, 900_000);
});
