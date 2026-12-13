import {
  type Asset,
  deserializeAddress,
  MeshWallet,
  pubKeyAddress,
  serializeAddressObj,
  serializeData,
} from "@meshsdk/core";
import { deserializeTx, Serialization, TransactionOutput, Value, withKeyWitnesses, hexToBytes } from "@meshsdk/core-cst";
import { settingsDatumToData, walletConfigToData, walletDatumToData } from "@contracts-library/meshjs";
import { beforeAll, describe, expect, it, vi } from "vitest";

import { describeTxError } from "./cofiChain";
import { isContention } from "./detailView";
import { decodeRequest, encodeRequest, MAX_PAYLOAD_LENGTH, MultisigError, type SigningRequest, signatureStatus, txIdOf } from "./multisig";
import { MULTISIG_TTL_MS, signDepositRequest } from "./multisigDeposit";
import {
  mergeLink,
  type OpenReview,
  type OrderSource,
  readLink,
  readOrder,
  reviewOrder,
  signOrder,
  submitOrder,
} from "./multisigReview";
import type { TreasuryRule } from "./organizations";
import { smartWalletOf } from "./partyTreasury";
import { dropOrder, keepOrder, loadPending, PENDING_KEY, recoverOrder, savePending } from "./pendingSignatures";
import { plutusAddressFromBech32 } from "./protocol/agreements";
import { testBlueprint } from "./protocol/blueprint.fixture";
import { ADA, CofiContract, type CofiParams, cofiParamsToData } from "./protocol/cofi";
import { settingsRefFor } from "./protocol/settings";
import {
  DEFAULT_WALLET_TOKEN_NAME,
  OrgWallet,
  type SmartWalletDeployment,
  smartWalletScriptFor,
  walletIdentity,
  walletSettingsRef,
} from "./protocol/wallets";
import { MemoryChain } from "./testing/memory-chain";
import type { WalletApi } from "./wallet";

// A co-signer's side of a deposit, from the link the initiator's code makes to
// the bytes submitted, against an in-memory chain: the real scripts run when
// the deposit is built, and MeshWallets from fresh mnemonics stand in for the
// members' CIP-30 wallets. The co-signer is given nothing but the link and the
// chain. Nothing leaves the process. They skip without blueprint/plutus.json.

const NETWORK = "preview";
const HOUR = 3_600_000;
const NOW = Date.UTC(2026, 0, 1);
const DEADLINE = NOW + 48 * HOUR;
const ADA_1 = 1_000_000n;

const addr = (keyHash: string) => serializeAddressObj(pubKeyAddress(keyHash), 0);
const lovelace = (amount: bigint): Asset => ({ unit: "lovelace", quantity: amount.toString() });
const OPENER = addr("01".repeat(28));
const OTHER_KEY = "0b".repeat(28);
const OTHER_PAYER = addr(OTHER_KEY);
const SETTINGS_REF = settingsRefFor(
  { seedUtxo: { txHash: "ee".repeat(32), outputIndex: 0 }, authKeyHash: "0e".repeat(28), applyDelay: 0 },
  0,
);
const PARAMS: CofiParams = {
  feeBps: 25,
  feeAddress: plutusAddressFromBech32(addr("03".repeat(28))),
  maxDuration: 30 * 24 * HOUR,
  currencies: [{ currency: ADA, feeMin: ADA_1 }],
};

type Signer = { wallet: MeshWallet; keyHash: string; address: string };

async function signer(): Promise<Signer> {
  const brewed = MeshWallet.brew();
  const words = Array.isArray(brewed) ? brewed : String(brewed).split(" ");
  const wallet = new MeshWallet({ networkId: 0, key: { type: "mnemonic", words } });
  await wallet.init();
  const address = await wallet.getChangeAddress();
  return { wallet, address, keyHash: deserializeAddress(address).pubKeyHash };
}

/** The signer's wallet as the app connects to it. */
function apiOf(s: Signer, signTx?: WalletApi["signTx"]): WalletApi {
  return {
    getNetworkId: async () => 0,
    getChangeAddress: async () => s.address,
    getUsedAddresses: async () => [s.address],
    getUnusedAddresses: async () => [],
    getLovelace: async () => "0",
    getUtxos: async () => [],
    signTx: signTx ?? ((tx, partial, full) => s.wallet.signTx(tx, partial, full)),
  };
}

let ana: Signer;
let beto: Signer;
let caro: Signer;
let outsider: Signer;

beforeAll(async () => {
  [ana, beto, caro, outsider] = await Promise.all([signer(), signer(), signer(), signer()]);
});

const settingsDatum = (rule: TreasuryRule) =>
  serializeData(settingsDatumToData({ current: walletConfigToData(rule), next: null, nextApply: null }));

function putTreasury(chain: MemoryChain, tag: string, rule: TreasuryRule) {
  const deployment: SmartWalletDeployment = {
    settings: { seedUtxo: { txHash: tag.repeat(32), outputIndex: 0 }, authKeyHash: rule.members[0]!, applyDelay: 0 },
    seedUtxo: { txHash: tag.repeat(32), outputIndex: 1 },
    adminKeyHash: rule.members[0]!,
    walletTokenName: DEFAULT_WALLET_TOKEN_NAME,
  };
  const identity = walletIdentity(deployment, 0);
  const settings = walletSettingsRef(deployment.settings, 0);
  const settingsUtxo = chain.put(
    settings.address,
    [lovelace(2n * ADA_1), { unit: settings.policyId + settings.tokenName, quantity: "1" }],
    settingsDatum(rule),
  );
  const walletUtxo = chain.put(
    identity.address,
    [lovelace(200n * ADA_1), { unit: identity.policyId + identity.nftName, quantity: "1" }],
    serializeData(walletDatumToData({ spenders: [], depositors: [] })),
  );
  return {
    deployment,
    identity,
    settings,
    settingsUtxo,
    walletUtxo,
    wallet: new OrgWallet({ provider: chain, wallet: undefined as never, network: NETWORK, deployment }),
  };
}

/** Ana starts the deposit of party A, from a `threshold`-of-`members` treasury, for `coSigners`. */
async function start(threshold: number, members: Signer[], coSigners: Signer[]) {
  const chain = new MemoryChain();
  chain.put(
    SETTINGS_REF.address,
    [lovelace(2n * ADA_1), { unit: SETTINGS_REF.policyId + SETTINGS_REF.tokenName, quantity: "1" }],
    serializeData(settingsDatumToData({ current: cofiParamsToData(PARAMS), next: null, nextApply: null })),
  );
  for (const address of [OPENER, OTHER_PAYER, ana.address, beto.address]) {
    chain.put(address, [lovelace(100n * ADA_1)]);
    chain.put(address, [lovelace(10n * ADA_1)]);
  }
  const rule = { members: members.map((m) => m.keyHash), threshold };
  const treasury = putTreasury(chain, "a1", rule);
  const other = putTreasury(chain, "b2", { members: [OTHER_KEY], threshold: 1 });
  const contract = (wallet: string, ttlMs?: number) =>
    new CofiContract({ provider: chain, network: NETWORK, wallet, settings: SETTINGS_REF, blueprint: testBlueprint, ttlMs });
  const opened = await contract(OPENER).openAgreement(
    {
      invoiceHash: "ab".repeat(32),
      supplier: addr("02".repeat(28)),
      currency: ADA,
      parties: [
        { wallet: treasury.identity, amount: 80n * ADA_1, refundTo: OPENER },
        { wallet: other.identity, amount: 20n * ADA_1, refundTo: OPENER },
      ],
      deadline: DEADLINE,
    },
    NOW,
  );
  chain.apply(opened.built);

  const clock = { now: NOW + HOUR };
  const { request, payload } = await signDepositRequest(
    { contract: contract(ana.address, MULTISIG_TTL_MS), wallet: treasury.wallet, api: ana.wallet, network: NETWORK, now: clock.now },
    opened.agreementId,
    0,
    ana.keyHash,
    coSigners.map((s) => s.keyHash),
    () => {},
  );

  // The network: it takes the bytes and applies them, as a block would.
  const submitTx = vi.fn(async (tx: string) => {
    chain.applyTx(tx);
    return txIdOf(tx);
  });
  const source: OrderSource = {
    network: NETWORK,
    cofi: contract(OPENER).script,
    fetcher: chain,
    // Like the app's providers, it still answers an output once it is spent.
    outputs: { fetchUTxOs: async (hash) => chain.outputsOf(hash) },
    submitter: { submitTx },
    now: async () => clock.now,
  };
  const review = async (of: SigningRequest, who: Signer | null) =>
    reviewOrder(NETWORK, of, await readOrder(source, of), who === null ? null : [who.keyHash]);
  const open = async (of: SigningRequest, who: Signer | null): Promise<OpenReview> => {
    const result = await review(of, who);
    if (result.kind !== "open") throw new Error(JSON.stringify(result, (_, v) => (typeof v === "bigint" ? `${v}` : v)));
    return result;
  };
  const sign = async (of: SigningRequest, who: Signer) => {
    const result = await signOrder(source, of, apiOf(who), () => {});
    if (result.kind !== "signed") throw new Error(`blocked: ${result.review.kind}`);
    return result;
  };
  /** Party B reserves: the agreement moves on. */
  const otherReserves = async () =>
    chain.apply(
      await contract(OTHER_PAYER).deposit(opened.agreementId, 1, { wallet: other.wallet, signers: [OTHER_KEY] }, clock.now),
    );
  return { chain, rule, treasury, contract, opened, clock, request, payload, source, submitTx, review, open, sign, otherReserves };
}

/** The same request with another body under the same witnesses, as anyone could edit a link. */
function tampered(request: SigningRequest, edit: (body: Serialization.TransactionBody) => void): SigningRequest {
  const tx = deserializeTx(request.tx);
  const body = tx.body();
  edit(body);
  return { ...request, tx: new Serialization.Transaction(body, tx.witnessSet(), tx.auxiliaryData()).toCbor() };
}

const suite = testBlueprint !== null ? describe : describe.skip;

suite("a co-signer's order, from the link to the network", () => {
  it("2 of 2: the co-signer completes it and it is sent once, byte for byte", async () => {
    const ctx = await start(2, [ana, beto], [beto]);
    const link = readLink(ctx.payload, NETWORK);
    if (!link.ok) throw new Error(link.reason);
    const id = txIdOf(ctx.request.tx);
    expect(link.txId).toBe(id);

    const review = await ctx.open(link.request, beto);
    expect(review).toMatchObject({ access: { kind: "can-sign", signer: beto.keyHash }, completes: true });
    const party = ctx.opened.datum.parties[0]!;
    expect(review.summary).toMatchObject({
      amount: 80n * ADA_1,
      fee: party.fee,
      deposit: 80n * ADA_1 + party.fee,
      supplier: addr("02".repeat(28)),
      invoiceHash: "ab".repeat(32),
      deadline: DEADLINE,
    });

    const phases: string[] = [];
    const result = await signOrder(ctx.source, link.request, apiOf(beto), (p) => phases.push(p));
    if (result.kind !== "signed") throw new Error("blocked");
    expect(result.status).toMatchObject({ txId: id, ready: true, missing: 0 });
    expect(ctx.submitTx).not.toHaveBeenCalled();

    expect(await submitOrder(ctx.source, result.request, (p) => phases.push(p))).toEqual({ kind: "sent", txHash: id });
    expect(phases).toEqual(["checking", "signing", "checking", "sending"]);
    expect(ctx.submitTx).toHaveBeenCalledTimes(1);
    expect(ctx.submitTx).toHaveBeenCalledWith(result.request.tx);
    expect(txIdOf(ctx.submitTx.mock.calls[0]![0])).toBe(id);
    // Whoever opens any of the links now is told it is done, with the transaction.
    expect(await ctx.review(link.request, beto)).toMatchObject({ kind: "done", txHash: id });
    expect(await ctx.review(result.request, null)).toMatchObject({ kind: "done", txHash: id });
  });

  it("2 of 3: tells the chosen, the not chosen, strangers and the initiator apart", async () => {
    const ctx = await start(2, [ana, beto, caro], [caro]);
    expect((await ctx.open(ctx.request, null)).access).toEqual({ kind: "no-wallet" });
    expect((await ctx.open(ctx.request, beto)).access).toEqual({ kind: "not-chosen" });
    expect((await ctx.open(ctx.request, outsider)).access).toEqual({ kind: "not-member" });
    const initiator = await ctx.open(ctx.request, ana);
    expect(initiator).toMatchObject({ access: { kind: "initiator" }, completes: false });
    expect(initiator.status).toMatchObject({ signed: [ana.keyHash], pending: [caro.keyHash] });

    // None of them reaches the wallet, even past the screen.
    for (const who of [beto, outsider, ana]) {
      const signTx = vi.fn();
      expect(await signOrder(ctx.source, ctx.request, apiOf(who, signTx), () => {})).toMatchObject({ kind: "blocked" });
      expect(signTx).not.toHaveBeenCalled();
    }
    const { request } = await ctx.sign(ctx.request, caro);
    expect((await ctx.open(request, caro)).access).toEqual({ kind: "signed" });
    // Anyone with the link can send it once it is complete.
    expect((await ctx.open(request, null)).status.ready).toBe(true);
    expect(await submitOrder(ctx.source, request, () => {})).toMatchObject({ kind: "sent" });
  });

  it("3 of 3: passes from one to the next", async () => {
    const ctx = await start(3, [ana, beto, caro], [beto, caro]);
    expect((await ctx.open(ctx.request, beto)).completes).toBe(false);
    const second = await ctx.sign(ctx.request, beto);
    expect(second.status).toMatchObject({ ready: false, missing: 1, pending: [caro.keyHash] });
    expect((await ctx.open(second.request, beto)).access).toEqual({ kind: "signed" });
    // An incomplete order is never sent.
    expect(await submitOrder(ctx.source, second.request, () => {})).toMatchObject({ kind: "blocked" });
    expect(ctx.submitTx).not.toHaveBeenCalled();
    const passedOn = decodeRequest(second.payload);
    expect((await ctx.open(passedOn, caro)).completes).toBe(true);
    const third = await ctx.sign(passedOn, caro);
    expect(third.status.ready).toBe(true);
    expect(await submitOrder(ctx.source, third.request, () => {})).toMatchObject({ kind: "sent" });
  });

  it("3 of 3: merges two links signed separately", async () => {
    const ctx = await start(3, [ana, beto, caro], [beto, caro]);
    const byBeto = await ctx.sign(ctx.request, beto);
    const byCaro = await ctx.sign(ctx.request, caro);
    expect(byBeto.status.ready || byCaro.status.ready).toBe(false);
    const payers = (await ctx.open(byBeto.request, null)).summary.payerKeyHashes;

    const merged = await mergeLink(byBeto.request, ` https://confi.site/#/firmar/${byCaro.payload}\n`, payers);
    if (merged.kind !== "merged") throw new Error(merged.kind);
    expect(merged.added).toEqual([caro.keyHash]);
    expect(txIdOf(merged.request.tx)).toBe(txIdOf(ctx.request.tx));
    expect(decodeRequest(merged.payload)).toEqual(merged.request);
    expect((await ctx.open(merged.request, null)).status.ready).toBe(true);

    expect(await mergeLink(merged.request, byCaro.payload, payers)).toEqual({ kind: "nothing-new" });
    expect(await mergeLink(byBeto.request, "hola", payers)).toEqual({ kind: "error", reason: "damaged" });
    const another = await start(3, [ana, beto, caro], [caro, beto]);
    const edited = tampered(another.request, (body) => body.setFee(body.fee() + 1n));
    expect(await mergeLink(byBeto.request, encodeRequest(edited), payers)).toEqual({ kind: "error", reason: "other-order" });

    expect(await submitOrder(ctx.source, merged.request, () => {})).toMatchObject({ kind: "sent" });
    expect(ctx.submitTx).toHaveBeenCalledExactlyOnceWith(merged.request.tx);
  });

  it("reads the treasury from the chain, knowing only the agreement and the script's hash", async () => {
    const ctx = await start(2, [ana, beto, caro], [beto]);
    const { treasury, agreement } = await ctx.open(ctx.request, beto);
    expect(treasury.address).toBe(ctx.treasury.identity.address);
    expect(treasury.rule).toEqual(ctx.rule);
    expect(agreement.datum.agreementId).toBe(ctx.opened.agreementId);
    // The link's threshold is only a hint.
    expect((await ctx.open({ ...ctx.request, threshold: 1 }, beto)).status.threshold).toBe(2);

    // Another Smart Wallet's script, with a rule of the sender's choosing, does not pass for it.
    const party = ctx.opened.datum.parties[0]!;
    const own = smartWalletScriptFor(ctx.treasury.deployment).code;
    const forged = smartWalletScriptFor({ ...ctx.treasury.deployment, seedUtxo: { txHash: "f0".repeat(32), outputIndex: 1 } }).code;
    expect(smartWalletOf(party, [forged, own])).toEqual({
      settingsPolicy: ctx.treasury.settings.policyId,
      admin: { kind: "key", hash: ana.keyHash },
    });
    // Who can close the treasury alone, which the co-signer is told.
    expect(treasury.admin).toEqual({ kind: "key", hash: ana.keyHash });
    expect(smartWalletOf(party, [forged, own.slice(0, -40)])).toBeUndefined();
    for (const outputIndex of [0, 23, 24, 300, 70_000]) {
      const deployment = { ...ctx.treasury.deployment, seedUtxo: { txHash: "c3".repeat(32), outputIndex }, walletTokenName: "ab".repeat(32) };
      const { policyId, nftName } = walletIdentity(deployment, 0);
      expect(smartWalletOf({ walletPolicy: policyId, walletNft: nftName }, [smartWalletScriptFor(deployment).code])?.settingsPolicy).toBe(
        ctx.treasury.settings.policyId,
      );
    }
  });
});

suite("an order that can no longer go through", () => {
  it("says the party is already reserved, with this order or another", async () => {
    const ctx = await start(2, [ana, beto], [beto]);
    const rival = await signDepositRequest(
      { contract: ctx.contract(beto.address, MULTISIG_TTL_MS), wallet: ctx.treasury.wallet, api: beto.wallet, network: NETWORK, now: ctx.clock.now },
      ctx.opened.agreementId, 0, beto.keyHash, [ana.keyHash], () => {},
    );
    const { request } = await ctx.sign(rival.request, ana);
    await submitOrder(ctx.source, request, () => {});
    const review = await ctx.review(ctx.request, beto);
    expect(review.kind).toBe("done");
    expect(review).not.toHaveProperty("txHash");
  });

  it("says the agreement changed when another party reserved", async () => {
    const ctx = await start(2, [ana, beto], [beto]);
    await ctx.otherReserves();
    expect(await ctx.review(ctx.request, beto)).toEqual({ kind: "stale", reason: "agreement-changed" });
  });

  it("says the agreement is closed when it is gone", async () => {
    const ctx = await start(2, [ana, beto], [beto]);
    ctx.clock.now = DEADLINE + HOUR;
    ctx.chain.apply(await ctx.contract(OPENER).refund(ctx.opened.agreementId, ctx.clock.now));
    expect(await ctx.review(ctx.request, beto)).toEqual({ kind: "stale", reason: "closed" });
  });

  it("says its window ended, by the chain's time", async () => {
    const ctx = await start(2, [ana, beto], [beto]);
    ctx.clock.now += MULTISIG_TTL_MS - 1;
    expect((await ctx.review(ctx.request, beto)).kind).toBe("open");
    ctx.clock.now += 1;
    expect(await ctx.review(ctx.request, beto)).toEqual({ kind: "stale", reason: "expired" });
  });

  it("says the payer's funds moved, though the provider still answers the spent output", async () => {
    const ctx = await start(2, [ana, beto], [beto]);
    for (const utxo of ctx.chain.at(ana.address)) ctx.chain.spend(utxo.input);
    ctx.chain.put(ana.address, [lovelace(50n * ADA_1)]);
    expect(await ctx.review(ctx.request, beto)).toEqual({ kind: "stale", reason: "payer-moved" });
  });

  it("says the treasury changed: its UTxO moved, or its rule did", async () => {
    const funded = await start(2, [ana, beto], [beto]);
    funded.chain.spend(funded.treasury.walletUtxo.input);
    const { address, amount, plutusData } = funded.treasury.walletUtxo.output;
    funded.chain.put(address, amount, plutusData);
    expect(await funded.review(funded.request, beto)).toEqual({ kind: "stale", reason: "treasury-changed" });

    const ruled = await start(2, [ana, beto, caro], [beto]);
    const { settingsUtxo } = ruled.treasury;
    ruled.chain.spend(settingsUtxo.input);
    ruled.chain.put(settingsUtxo.output.address, settingsUtxo.output.amount, settingsDatum({ ...ruled.rule, threshold: 3 }));
    expect(await ruled.review(ruled.request, beto)).toEqual({ kind: "stale", reason: "treasury-changed" });
  });

  it("does not take a failed read for an answer", async () => {
    const ctx = await start(2, [ana, beto], [beto]);
    const down = async () => {
      throw new Error("offline");
    };
    const signTx = vi.fn();
    for (const source of [
      { ...ctx.source, fetcher: { fetchAddressUTxOs: down } },
      { ...ctx.source, outputs: { fetchUTxOs: down } },
      { ...ctx.source, now: down },
    ]) {
      await expect(signOrder(source, ctx.request, apiOf(beto, signTx), () => {})).rejects.toThrow("offline");
    }
    expect(signTx).not.toHaveBeenCalled();
  });
});

suite("an order that is not what it should be", () => {
  /** It is refused for that reason, and neither signing nor sending goes ahead. */
  async function refuses(ctx: Awaited<ReturnType<typeof start>>, request: SigningRequest, code: string, who = beto) {
    const review = await ctx.review(request, who);
    expect(review.kind === "refused" ? review.problems : review).toContain(code);
    const signTx = vi.fn();
    expect(await signOrder(ctx.source, request, apiOf(who, signTx), () => {})).toMatchObject({ kind: "blocked" });
    expect(await submitOrder(ctx.source, request, () => {})).toMatchObject({ kind: "blocked" });
    expect(signTx).not.toHaveBeenCalled();
    expect(ctx.submitTx).not.toHaveBeenCalled();
  }

  it("refuses a transaction that takes more from the treasury, or more from the agreement", async () => {
    const ctx = await start(2, [ana, beto], [beto]);
    const cut = (address: string) =>
      tampered(ctx.request, (body) =>
        body.setOutputs(
          body.outputs().map((out) => {
            if (out.address().toBech32() !== address) return out;
            const less = new TransactionOutput(out.address(), new Value(out.amount().coin() - ADA_1, out.amount().multiasset()));
            less.setDatum(out.datum()!);
            return less;
          }),
        ),
      );
    await refuses(ctx, cut(ctx.treasury.identity.address), "wallet-change");
    await refuses(ctx, cut(ctx.source.cofi.address), "value");
  });

  it("refuses a transaction that spends the co-signer's own funds", async () => {
    const ctx = await start(2, [ana, beto], [beto]);
    const [own] = ctx.chain.at(beto.address);
    const request = tampered(ctx.request, (body) => {
      const inputs = body.inputs();
      inputs.setValues([
        ...inputs.values(),
        Serialization.TransactionInput.fromCore({ txId: own!.input.txHash as never, index: own!.input.outputIndex }),
      ]);
      body.setInputs(inputs);
    });
    expect((await ctx.review(request, beto)).kind).toBe("refused");
    await refuses(ctx, request, "own-funds");
  });

  it("refuses one built to be paid by the co-signer, even at an address their wallet did not list", async () => {
    // Ana builds it with Beto as the payer and signs as the member.
    const ctx = await start(2, [ana, beto], [beto]);
    const built = await ctx.contract(beto.address, MULTISIG_TTL_MS).deposit(
      ctx.opened.agreementId, 0, { wallet: ctx.treasury.wallet, signers: [ana.keyHash, beto.keyHash] }, ctx.clock.now,
    );
    const witness = Serialization.TransactionWitnessSet.fromCbor((await ana.wallet.signTx(built.tx, true, false)) as never)
      .vkeys()!.values()[0]!;
    const request = { ...ctx.request, tx: withKeyWitnesses(built.tx, { vkeys: [hexToBytes(witness.toCbor())] }) };
    await refuses(ctx, request, "own-funds");
    // A wallet that does not say the address is its own is safe too: the payer has not signed.
    const unaware = await reviewOrder(NETWORK, request, await readOrder(ctx.source, request), [caro.keyHash]);
    expect(unaware).toEqual({ kind: "refused", problems: ["payer-unsigned"] });
  });

  it("refuses a transaction whose signatures do not verify", async () => {
    const ctx = await start(2, [ana, beto], [beto]);
    // The same deposit with another fee: the initiator's signature is of the old body.
    await refuses(ctx, tampered(ctx.request, (body) => body.setFee(body.fee() + 1n)), "signatures", caro);
  });

  it("refuses a treasury script that is not the agreement's", async () => {
    const ctx = await start(2, [ana, beto], [beto]);
    const tx = deserializeTx(ctx.request.tx);
    const witnesses = tx.witnessSet();
    const scripts = witnesses.plutusV3Scripts()!;
    scripts.setValues(scripts.values().filter((s) => s.hash() !== ctx.treasury.identity.policyId));
    witnesses.setPlutusV3Scripts(scripts);
    await refuses(ctx, { ...ctx.request, tx: new Serialization.Transaction(tx.body(), witnesses).toCbor() }, "treasury");
  });

  it("survives hostile links: it decodes or refuses each one at once, and never offers to sign another body", async () => {
    const ctx = await start(2, [ana, beto], [beto]);
    const facts = await readOrder(ctx.source, ctx.request);
    const id = txIdOf(ctx.request.tx);
    const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    // A fixed sequence, so that a failure can be run again.
    let seed = 57;
    const random = (n: number) => (seed = (seed * 48_271) % 2_147_483_647) % n;
    const tries: string[] = [];
    for (let i = 0; i < 400; i++) {
      const at = random(ctx.payload.length);
      tries.push(ctx.payload.slice(0, at) + alphabet[random(64)] + ctx.payload.slice(at + 1));
    }
    for (let i = 0; i < 40; i++) tries.push(ctx.payload.slice(0, random(ctx.payload.length)));
    // Arrays and tags inside one another, and lengths that are not there.
    const cbor = (hex: string) => Buffer.from(hex, "hex").toString("base64url").slice(0, MAX_PAYLOAD_LENGTH);
    for (const hex of ["81".repeat(29_000), "9f".repeat(29_000), "c1".repeat(29_000), "9bffffffffffffffff", "5bffffffffffffffff", "bf".repeat(29_000)]) {
      tries.push(cbor(hex));
    }
    let decoded = 0;
    for (const payload of tries) {
      const started = performance.now();
      let request: SigningRequest;
      try {
        request = decodeRequest(payload);
      } catch (error) {
        expect(error, payload.slice(0, 40)).toBeInstanceOf(MultisigError);
        expect(performance.now() - started).toBeLessThan(2_000);
        continue;
      }
      decoded++;
      const review = await reviewOrder(NETWORK, request, facts, [beto.keyHash]);
      if (review.kind === "open") expect(review.summary.txId).toBe(id);
    }
    expect(decoded).toBeGreaterThan(0);
  }, 120_000);

  it("reads only links of this network and format", async () => {
    const ctx = await start(2, [ana, beto], [beto]);
    expect(readLink(ctx.payload, "preprod")).toEqual({ ok: false, reason: "network" });
    expect(readLink(ctx.payload.slice(0, -8), NETWORK)).toEqual({ ok: false, reason: "damaged" });
    const v2 = Buffer.from(ctx.payload, "base64url").fill(0x02, 1, 2).toString("base64url");
    expect(readLink(v2, NETWORK)).toEqual({ ok: false, reason: "version" });
  });
});

suite("signing and sending when something goes wrong", () => {
  it("adds nothing when the wallet declines or answers without the signature", async () => {
    const ctx = await start(2, [ana, beto], [beto]);
    const declined = { code: 2, info: "User declined to sign the transaction." };
    const declines = apiOf(beto, async () => Promise.reject(declined));
    await expect(signOrder(ctx.source, ctx.request, declines, () => {})).rejects.toBe(declined);
    expect(describeTxError(declined, "Eternl")).toContain("Eternl no firmó la transacción");
    await expect(signOrder(ctx.source, ctx.request, apiOf(beto, async () => "a0"), () => {})).rejects.toThrow(/sin la firma de miembro/);
    // Another account of the wallet signs: not the member's key.
    const otherAccount = apiOf(beto, (tx) => outsider.wallet.signTx(tx, true, false));
    await expect(signOrder(ctx.source, ctx.request, otherAccount, () => {})).rejects.toThrow(/sin la firma de miembro/);
    expect((await ctx.open(ctx.request, beto)).access.kind).toBe("can-sign");
  });

  it("notices that the wallet changed account before signing", async () => {
    const ctx = await start(2, [ana, beto], [beto]);
    const signTx = vi.fn();
    const result = await signOrder(ctx.source, ctx.request, { ...apiOf(outsider), signTx }, () => {});
    expect(result).toMatchObject({ kind: "blocked", review: { kind: "open", access: { kind: "not-member" } } });
    expect(signTx).not.toHaveBeenCalled();
  });

  it("notices that the agreement moved between the review and the signature", async () => {
    const ctx = await start(2, [ana, beto], [beto]);
    expect((await ctx.open(ctx.request, beto)).completes).toBe(true);
    await ctx.otherReserves();
    const signTx = vi.fn();
    expect(await signOrder(ctx.source, ctx.request, apiOf(beto, signTx), () => {})).toMatchObject({
      kind: "blocked",
      review: { kind: "stale", reason: "agreement-changed" },
    });
    expect(signTx).not.toHaveBeenCalled();
  });

  it("notices that the agreement moved between the signature and the sending", async () => {
    const ctx = await start(2, [ana, beto], [beto]);
    const { request } = await ctx.sign(ctx.request, beto);
    await ctx.otherReserves();
    expect(await submitOrder(ctx.source, request, () => {})).toMatchObject({
      kind: "blocked",
      review: { kind: "stale", reason: "agreement-changed" },
    });
    expect(ctx.submitTx).not.toHaveBeenCalled();
  });

  it("takes an order that is already in for sent, not for an error", async () => {
    const ctx = await start(2, [ana, beto], [beto]);
    const { request } = await ctx.sign(ctx.request, beto);
    // Another tab's submission lands between this one's check and its own.
    ctx.submitTx.mockImplementationOnce(async (tx) => {
      ctx.chain.applyTx(tx);
      throw JSON.stringify({ status: 400, data: "All inputs are spent. Transaction has probably already been included" });
    });
    expect(await submitOrder(ctx.source, request, () => {})).toEqual({ kind: "sent", txHash: txIdOf(request.tx) });
    // From then on it is told before sending.
    expect(await submitOrder(ctx.source, request, () => {})).toMatchObject({ kind: "blocked", review: { kind: "done" } });
    expect(ctx.submitTx).toHaveBeenCalledTimes(1);
  });

  it("does not take another reservation of the party for its own", async () => {
    const ctx = await start(2, [ana, beto], [beto]);
    const { request } = await ctx.sign(ctx.request, beto);
    const rival = await signDepositRequest(
      { contract: ctx.contract(beto.address, MULTISIG_TTL_MS), wallet: ctx.treasury.wallet, api: beto.wallet, network: NETWORK, now: ctx.clock.now },
      ctx.opened.agreementId, 0, beto.keyHash, [ana.keyHash], () => {},
    );
    const refusal = JSON.stringify({ status: 400, data: "BadInputsUTxO" });
    ctx.submitTx.mockImplementationOnce(async () => {
      ctx.chain.applyTx(rival.request.tx);
      throw refusal;
    });
    await expect(submitOrder(ctx.source, request, () => {})).rejects.toBe(refusal);
  });

  it("keeps the signed link after a failed submission, which is then sent without signing again", async () => {
    const ctx = await start(2, [ana, beto], [beto]);
    const { request, payload } = await ctx.sign(ctx.request, beto);
    // As Mesh throws a provider's refusal.
    const refusal = JSON.stringify({ status: 400, data: { message: "BadInputsUTxO" } });
    ctx.submitTx.mockRejectedValueOnce(refusal);
    await expect(submitOrder(ctx.source, request, () => {})).rejects.toBe(refusal);
    expect(isContention(refusal)).toBe(true);

    const again = decodeRequest(payload);
    const review = await ctx.open(again, null);
    expect(review.status).toMatchObject({ ready: true, pending: [] });
    expect(await submitOrder(ctx.source, again, () => {})).toMatchObject({ kind: "sent" });
    expect(ctx.submitTx.mock.calls.map(([tx]) => tx)).toEqual([request.tx, request.tx]);
    expect((await signatureStatus(request.tx, ctx.rule, review.summary.payerKeyHashes)).ready).toBe(true);
  });
});

suite("the signatures this browser keeps", () => {
  const memory = () => {
    const items = new Map<string, string>();
    return { items, getItem: (k: string) => items.get(k) ?? null, setItem: (k: string, v: string) => void items.set(k, v) };
  };
  const signersOf = async (request: SigningRequest, rule: TreasuryRule) =>
    (await signatureStatus(request.tx, rule)).signed.toSorted();

  it("gives back a signature made after leaving the screen when the old link is opened again", async () => {
    const ctx = await start(3, [ana, beto, caro], [beto, caro]);
    const storage = memory();
    expect(await recoverOrder(storage, ctx.request)).toBe(ctx.request);
    const { request } = await ctx.sign(ctx.request, beto);
    await keepOrder(storage, request, NOW);
    // It is not offered as a request started here.
    expect(loadPending(storage, ctx.request.agreementId, 0)).toBeUndefined();

    expect((await recoverOrder(storage, ctx.request)).tx).toBe(request.tx);
    // Along with the ones the link already has.
    const byCaro = await ctx.sign(ctx.request, caro);
    const both = await recoverOrder(storage, byCaro.request);
    expect(await signersOf(both, ctx.rule)).toEqual([ana.keyHash, beto.keyHash, caro.keyHash].toSorted());

    dropOrder(storage, txIdOf(ctx.request.tx));
    expect(await recoverOrder(storage, ctx.request)).toBe(ctx.request);
  });

  it("brings the initiator's saved link up to date, and leaves another order's alone", async () => {
    const ctx = await start(3, [ana, beto, caro], [beto, caro]);
    const storage = memory();
    savePending(storage, ctx.request.agreementId, 0, { payload: ctx.payload, createdAt: 7 });
    await keepOrder(storage, (await ctx.sign(ctx.request, beto)).request, NOW);
    await keepOrder(storage, (await ctx.sign(ctx.request, caro)).request, NOW);
    const saved = loadPending(storage, ctx.request.agreementId, 0)!;
    expect(saved.createdAt).toBe(7);
    expect(await signersOf(decodeRequest(saved.payload), ctx.rule)).toHaveLength(3);

    const other = tampered(ctx.request, (body) => body.setFee(body.fee() + 1n));
    await keepOrder(storage, other, NOW);
    expect(loadPending(storage, ctx.request.agreementId, 0)).toEqual(saved);
  });

  it("forgets orders older than any can be valid, and ignores what it cannot read", async () => {
    const ctx = await start(2, [ana, beto], [beto]);
    const storage = memory();
    const { request } = await ctx.sign(ctx.request, beto);
    await keepOrder(storage, request, NOW);
    await keepOrder(storage, tampered(request, (body) => body.setFee(body.fee() + 1n)), NOW + 25 * HOUR);
    expect(await recoverOrder(storage, ctx.request)).toBe(ctx.request);
    storage.setItem(PENDING_KEY, JSON.stringify({ [`order:${txIdOf(ctx.request.tx)}`]: { payload: "garbage!", createdAt: NOW } }));
    expect(await recoverOrder(storage, ctx.request)).toBe(ctx.request);
  });
});
