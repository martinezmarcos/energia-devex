import {
  type Asset,
  deserializeAddress,
  MeshWallet,
  pubKeyAddress,
  serializeAddressObj,
  serializeData,
  slotAt,
  type UTxO,
} from "@meshsdk/core";
import {
  AssetId,
  Datum,
  deserializeTx,
  getTransactionInputs,
  Hash,
  HexBlob,
  hexToBytes,
  PlutusData,
  Serialization,
  Slot,
  TransactionOutput,
  Value,
  withKeyWitnesses,
} from "@meshsdk/core-cst";
import { settingsDatumToData, walletConfigToData, walletDatumToData } from "@contracts-library/meshjs";
import { beforeAll, describe, expect, it } from "vitest";

import {
  collectWitnesses,
  decodeRequest,
  type DepositExpectation,
  encodeRequest,
  inspectDeposit,
  MAX_PAYLOAD_LENGTH,
  MultisigError,
  type MultisigErrorCode,
  requiredSignersOf,
  type SigningRequest,
  signatureStatus,
  txIdOf,
} from "./multisig";
import type { TreasuryRule } from "./organizations";
import { type Agreement, type AgreementDatum, agreementFromUtxo, plutusAddressFromBech32 } from "./protocol/agreements";
import { testBlueprint } from "./protocol/blueprint.fixture";
import { ADA, agreementDatumToData, CofiContract, type CofiParams, cofiParamsToData } from "./protocol/cofi";
import { settingsRefFor } from "./protocol/settings";
import {
  DEFAULT_WALLET_TOKEN_NAME,
  OrgWallet,
  type SmartWalletDeployment,
  walletIdentity,
  walletSettingsRef,
} from "./protocol/wallets";
import { MemoryChain } from "./testing/memory-chain";

// A 2-of-3 treasury's deposit, built offline by CofiContract against an
// in-memory chain (the real cofi and Smart Wallet scripts run on the build),
// then signed by MeshWallets made from fresh test mnemonics, as CIP-30
// wallets do: `signTx(tx, partialSign = true)` answers a witness set. The
// cofi script comes from blueprint/plutus.json: these tests skip without it.

const NETWORK = "preview";
const HOUR = 3_600_000;
const NOW = Date.UTC(2026, 0, 1);
const DEADLINE = NOW + 48 * HOUR;
const ADA_1 = 1_000_000n;

const key = (byte: string) => byte.repeat(28);
const addr = (keyHash: string) => serializeAddressObj(pubKeyAddress(keyHash), 0);
const lovelace = (amount: bigint): Asset => ({ unit: "lovelace", quantity: amount.toString() });

const OPENER = addr(key("01"));
const SUPPLIER = addr(key("02"));
const FEE_ADDRESS = addr(key("03"));

const SETTINGS_REF = settingsRefFor(
  { seedUtxo: { txHash: "ee".repeat(32), outputIndex: 0 }, authKeyHash: key("0e"), applyDelay: 0 },
  0,
);
const PARAMS: CofiParams = {
  feeBps: 25,
  feeAddress: plutusAddressFromBech32(FEE_ADDRESS),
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

/** What a CIP-30 wallet answers to `signTx(tx, true)`: its witness set. */
const witnessesOf = (s: Signer, tx: string) => s.wallet.signTx(tx, true, false);

/** A Smart Wallet on the chain with this rule, holding `assets`. */
function putTreasury(chain: MemoryChain, tag: string, rule: TreasuryRule, assets: Asset[]) {
  const deployment: SmartWalletDeployment = {
    settings: { seedUtxo: { txHash: tag.repeat(32), outputIndex: 0 }, authKeyHash: rule.members[0]!, applyDelay: 0 },
    seedUtxo: { txHash: tag.repeat(32), outputIndex: 1 },
    adminKeyHash: rule.members[0]!,
    walletTokenName: DEFAULT_WALLET_TOKEN_NAME,
  };
  const identity = walletIdentity(deployment, 0);
  const settings = walletSettingsRef(deployment.settings, 0);
  chain.put(
    settings.address,
    [lovelace(2n * ADA_1), { unit: settings.policyId + settings.tokenName, quantity: "1" }],
    serializeData(settingsDatumToData({ current: walletConfigToData(rule), next: null, nextApply: null })),
  );
  const walletUtxo = chain.put(
    identity.address,
    [...assets, { unit: identity.policyId + identity.nftName, quantity: "1" }],
    serializeData(walletDatumToData({ spenders: [], depositors: [] })),
  );
  const wallet = new OrgWallet({ provider: chain, wallet: undefined as never, network: NETWORK, deployment });
  return { wallet, identity, walletUtxo };
}

let members: [Signer, Signer, Signer];
let outsider: Signer;
let rule: TreasuryRule;

beforeAll(async () => {
  members = [await signer(), await signer(), await signer()];
  outsider = await signer();
  rule = { members: members.map((m) => m.keyHash), threshold: 2 };
});

/**
 * Party A is the 2-of-3 treasury, party B a 1-of-1 one. Member 1 opens the
 * deposit and pays its network fee from its own address, as the app does with
 * the connected wallet.
 */
async function setup(signers = [0, 1]) {
  const chain = new MemoryChain();
  chain.put(
    SETTINGS_REF.address,
    [lovelace(2n * ADA_1), { unit: SETTINGS_REF.policyId + SETTINGS_REF.tokenName, quantity: "1" }],
    serializeData(settingsDatumToData({ current: cofiParamsToData(PARAMS), next: null, nextApply: null })),
  );
  chain.put(OPENER, [lovelace(100n * ADA_1)]);
  const payer = members[0];
  chain.put(payer.address, [lovelace(100n * ADA_1)]);
  chain.put(payer.address, [lovelace(10n * ADA_1)]);
  const treasury = putTreasury(chain, "a1", rule, [lovelace(200n * ADA_1)]);
  const other = putTreasury(chain, "b2", { members: [key("0b")], threshold: 1 }, [lovelace(200n * ADA_1)]);
  const contract = (wallet: string) =>
    new CofiContract({ provider: chain, network: NETWORK, wallet, settings: SETTINGS_REF, blueprint: testBlueprint });

  const open = async (invoiceHash = "ab".repeat(32)) => {
    const opened = await contract(OPENER).openAgreement(
      {
        invoiceHash,
        supplier: SUPPLIER,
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
    return opened;
  };
  const opened = await open();
  const agreement = chain
    .at(contract(OPENER).script.address)
    .map((u) => agreementFromUtxo(u, contract(OPENER).script.policyId))
    .find((a): a is Agreement => a?.datum.agreementId === opened.agreementId)!;
  const built = await contract(payer.address).deposit(
    opened.agreementId,
    0,
    { wallet: treasury.wallet, signers: signers.map((i) => members[i]!.keyHash) },
    NOW + HOUR,
  );

  /** Every input and collateral input, read back from the chain as the co-signer's app would. */
  const resolve = async (tx: string): Promise<UTxO[]> =>
    (await Promise.all(getTransactionInputs(tx).map((i) => chain.fetchUTxOs(i.txHash, i.outputIndex)))).flat();

  const expected = async (tx: string, change: Partial<DepositExpectation> = {}): Promise<DepositExpectation> => ({
    network: NETWORK,
    cofiAddress: contract(OPENER).script.address,
    agreement,
    partyIx: 0,
    walletUtxo: treasury.walletUtxo,
    rule,
    spent: await resolve(tx),
    ...change,
  });
  return { chain, built, agreement, opened, open, treasury, expected, payer };
}

// ---------------------------------------------------------------------------
// Tampering, as anyone who edits a link could: a new body, the old witnesses.

function tamper(txCbor: string, edit: (body: Serialization.TransactionBody) => void): string {
  const tx = deserializeTx(txCbor);
  const body = tx.body();
  edit(body);
  return new Serialization.Transaction(body, tx.witnessSet(), tx.auxiliaryData()).toCbor();
}

/** Replace the output at `address` with one of `lovelaceDelta` more lovelace and, optionally, another datum. */
function editOutput(address: string, lovelaceDelta: bigint, datum?: AgreementDatum) {
  return (body: Serialization.TransactionBody) => {
    body.setOutputs(
      body.outputs().map((out) => {
        if (out.address().toBech32() !== address) return out;
        const value = new Value(out.amount().coin() + lovelaceDelta, out.amount().multiasset());
        const next = new TransactionOutput(out.address(), value);
        const inline = datum
          ? PlutusData.fromCbor(HexBlob(serializeData(agreementDatumToData(datum))))
          : out.datum()?.asInlineData();
        if (inline) next.setDatum(new Datum(undefined, inline));
        return next;
      }),
    );
  };
}

/** A transaction holding this vkey witness, written in without any check. */
function forceWitness(txCbor: string, vkey: string, signature: string): string {
  const witness = new Serialization.VkeyWitness(vkey as never, signature as never);
  return withKeyWitnesses(txCbor, { vkeys: [hexToBytes(witness.toCbor())] });
}

const vkeyOf = (witnessSet: string) =>
  Serialization.TransactionWitnessSet.fromCbor(HexBlob(witnessSet)).vkeys()!.values()[0]!;

const codes = (inspection: ReturnType<typeof inspectDeposit>) =>
  inspection.ok ? [] : [...new Set(inspection.problems.map((p) => p.code))];

async function rejects(promise: Promise<unknown> | (() => unknown), code: MultisigErrorCode) {
  try {
    await (typeof promise === "function" ? promise() : promise);
  } catch (error) {
    expect(error).toBeInstanceOf(MultisigError);
    expect((error as MultisigError).code).toBe(code);
    return;
  }
  throw new Error(`expected a MultisigError ${code}`);
}

// ---------------------------------------------------------------------------

(testBlueprint !== null ? describe : describe.skip)("multisig: a 2-of-3 treasury's deposit", () => {
  it("inspects the deposit CofiContract builds, from the transaction alone", async () => {
    const { built, expected, opened, payer } = await setup();
    const inspection = inspectDeposit(built.tx, await expected(built.tx));
    expect(inspection.ok ? [] : inspection.problems).toEqual([]);
    if (!inspection.ok) return;
    const party = opened.datum.parties[0]!;
    expect(inspection.summary).toEqual({
      txId: built.txHash,
      agreementId: opened.agreementId,
      partyIx: 0,
      amount: 80n * ADA_1,
      fee: party.fee,
      deposit: 80n * ADA_1 + party.fee,
      currency: ADA,
      supplier: SUPPLIER,
      invoiceHash: "ab".repeat(32),
      deadline: DEADLINE,
      validUntil: built.validity!.until,
      requiredSigners: requiredSignersOf(built.tx),
      payerKeyHashes: [payer.keyHash],
      networkFee: built.fee,
    });
    expect([...inspection.summary.requiredSigners].sort()).toEqual([members[0].keyHash, members[1].keyHash].sort());
    expect(txIdOf(built.tx)).toBe(built.txHash);
  });

  it("round-trips a request through the link payload, and reports its size", async () => {
    const { built, opened } = await setup();
    const signed = (await collectWitnesses(built.tx, await witnessesOf(members[0], built.tx))).tx;
    const req: SigningRequest = { v: 1, network: "preview", agreementId: opened.agreementId, partyIx: 0, threshold: 2, tx: signed };
    const payload = encodeRequest(req);
    expect(payload).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(decodeRequest(payload)).toEqual(req);
    // The size of a realistic link, for the report (the Smart Wallet's script travels in it).
    console.info(`multisig payload: tx ${built.tx.length / 2} bytes unsigned, ${signed.length / 2} with one witness; payload ${payload.length} chars`);
    expect(payload.length).toBeLessThan(MAX_PAYLOAD_LENGTH);
  });

  it("refuses malformed payloads with a MultisigError, never anything else", async () => {
    const { built, opened } = await setup();
    const good: SigningRequest = { v: 1, network: "preprod", agreementId: opened.agreementId, partyIx: 0, threshold: 2, tx: built.tx };
    const payload = encodeRequest(good);
    await rejects(() => decodeRequest(""), "malformed");
    await rejects(() => decodeRequest("not base64!"), "malformed");
    await rejects(() => decodeRequest(payload.slice(0, -10)), "malformed");
    await rejects(() => decodeRequest(payload + "AAAA"), "malformed");
    await rejects(() => decodeRequest("x".repeat(MAX_PAYLOAD_LENGTH + 1)), "too-long");
    await rejects(() => decodeRequest(btoa("{\"v\":1}").replace(/=+$/, "")), "malformed");
    await rejects(() => encodeRequest({ ...good, v: 2 as 1 }), "version");
    await rejects(() => encodeRequest({ ...good, network: "mainnet" as "preprod" }), "malformed");
    await rejects(() => encodeRequest({ ...good, partyIx: 5 }), "malformed");
    await rejects(() => encodeRequest({ ...good, agreementId: "00" }), "malformed");
    await rejects(() => encodeRequest({ ...good, threshold: 0 }), "malformed");
    await rejects(() => encodeRequest({ ...good, tx: "84a0a0" }), "transaction");
    // A payload of another version, written by hand.
    const v2 = Buffer.from(Buffer.from(payload, "base64url")).fill(0x02, 1, 2).toString("base64url");
    await rejects(() => decodeRequest(v2), "version");
  });

  it("collects witnesses without changing the body, and is ready at the threshold only", async () => {
    const { built, expected, payer } = await setup();
    const inspection = inspectDeposit(built.tx, await expected(built.tx));
    if (!inspection.ok) throw new Error(JSON.stringify(inspection.problems));
    const payerKeys = inspection.summary.payerKeyHashes;

    const unsigned = await signatureStatus(built.tx, rule, payerKeys);
    expect(unsigned).toMatchObject({ signed: [], missing: 2, ready: false, invalid: [], unexpected: [] });

    // Member 1, who is also the payer: one witness covers both roles.
    const first = await collectWitnesses(built.tx, await witnessesOf(payer, built.tx), payerKeys);
    expect(first.added).toEqual([members[0].keyHash]);
    expect(txIdOf(first.tx)).toBe(built.txHash);
    expect(deserializeTx(first.tx).body().toCbor()).toBe(deserializeTx(built.tx).body().toCbor());
    const one = await signatureStatus(first.tx, rule, payerKeys);
    expect(one).toMatchObject({ signed: [members[0].keyHash], pending: [members[1].keyHash], missing: 1, payerPending: [], ready: false });

    // Member 2 signs what came in the link.
    const second = await collectWitnesses(first.tx, await witnessesOf(members[1], first.tx));
    expect(second.added).toEqual([members[1].keyHash]);
    expect(txIdOf(second.tx)).toBe(built.txHash);
    const two = await signatureStatus(second.tx, rule, payerKeys);
    expect(two).toMatchObject({ missing: 0, pending: [], ready: true, invalid: [], unexpected: [] });
    expect([...two.signed].sort()).toEqual([members[0].keyHash, members[1].keyHash].sort());

    // Mesh agrees that it holds every witness the ledger needs.
    await built.addWitnesses(second.tx);
    expect(built.missing).toEqual([]);
    expect(built.signedTx).toBeDefined();
  });

  it("does not count a witness twice", async () => {
    const { built, payer } = await setup();
    const first = await collectWitnesses(built.tx, await witnessesOf(payer, built.tx), [payer.keyHash]);
    const again = await collectWitnesses(first.tx, await witnessesOf(payer, first.tx), [payer.keyHash]);
    expect(again.added).toEqual([]);
    expect(again.ignored).toEqual([payer.keyHash]);
    expect(again.tx).toBe(first.tx);
    expect((await signatureStatus(again.tx, rule, [payer.keyHash])).signed).toEqual([payer.keyHash]);

    // The same witness written in twice by hand: the ledger could refuse the
    // repeat, so the key does not count and the transaction is not ready.
    const own = vkeyOf(await witnessesOf(payer, first.tx));
    let doubled = forceWitness(first.tx, own.vkey(), own.signature());
    doubled = (await collectWitnesses(doubled, await witnessesOf(members[1], doubled))).tx;
    const status = await signatureStatus(doubled, rule, [payer.keyHash]);
    expect(status).toMatchObject({
      signed: [members[1].keyHash],
      missing: 1,
      payerPending: [payer.keyHash],
      invalid: [payer.keyHash],
      ready: false,
    });
  });

  it("leaves out the witnesses of keys the transaction does not need", async () => {
    const { built, payer } = await setup();
    const first = (await collectWitnesses(built.tx, await witnessesOf(payer, built.tx), [payer.keyHash])).tx;
    // A non-member, and member 3, who is not among the chosen signers.
    for (const stranger of [outsider, members[2]]) {
      const offered = await collectWitnesses(first, await witnessesOf(stranger, first));
      expect(offered).toEqual({ tx: first, added: [], ignored: [stranger.keyHash] });
    }
    // Forced in anyway: verified, but neither counted nor ready (the fee did not price it).
    const third = vkeyOf(await witnessesOf(members[2], first));
    const forced = forceWitness(first, third.vkey(), third.signature());
    const withSecond = (await collectWitnesses(forced, await witnessesOf(members[1], forced))).tx;
    const status = await signatureStatus(withSecond, rule, [payer.keyHash]);
    expect(status.signed).not.toContain(members[2].keyHash);
    expect(status.unexpected).toEqual([members[2].keyHash]);
    expect(status.ready).toBe(false);
  });

  it("refuses a forged signature and never counts one", async () => {
    const { built, payer } = await setup();
    const first = (await collectWitnesses(built.tx, await witnessesOf(payer, built.tx), [payer.keyHash])).tx;
    // Member 2's real key, with its signature of another transaction.
    const otherTx = (await setup([0, 2])).built.tx;
    expect(txIdOf(otherTx)).not.toBe(built.txHash);
    const elsewhere = vkeyOf(await witnessesOf(members[1], otherTx));
    const forgedSet = await (async () => {
      const set = new Serialization.TransactionWitnessSet();
      set.setVkeys(Serialization.CborSet.fromCore([[elsewhere.vkey(), elsewhere.signature()]], Serialization.VkeyWitness.fromCore));
      return set.toCbor();
    })();
    await rejects(collectWitnesses(first, forgedSet), "witness");

    const forged = forceWitness(first, elsewhere.vkey(), elsewhere.signature());
    const status = await signatureStatus(forged, rule, [payer.keyHash]);
    expect(status.signed).toEqual([payer.keyHash]);
    expect(status.invalid).toEqual([members[1].keyHash]);
    expect(status.ready).toBe(false);
  });

  it("detects a body changed under its witnesses", async () => {
    const { built, payer } = await setup();
    const first = (await collectWitnesses(built.tx, await witnessesOf(payer, built.tx), [payer.keyHash])).tx;
    const changed = tamper(first, (body) => body.setFee(body.fee() + 1n));
    expect(txIdOf(changed)).not.toBe(built.txHash);
    const status = await signatureStatus(changed, rule, [payer.keyHash]);
    expect(status.signed).toEqual([]);
    expect(status.invalid).toEqual([payer.keyHash]);
    // A co-signer's witness of the real body does not fit the changed one.
    await rejects(collectWitnesses(changed, await witnessesOf(members[1], first)), "witness");
  });

  it("refuses a deposit for another agreement or another party", async () => {
    const ctx = await setup();
    const tx = ctx.built.tx;
    const otherOpened = await ctx.open("cd".repeat(32));
    const other = ctx.chain
      .at(ctx.agreement.utxo.output.address)
      .map((u) => agreementFromUtxo(u, ctx.agreement.unit.slice(0, 56)))
      .find((a): a is Agreement => a?.datum.agreementId === otherOpened.agreementId)!;
    expect(codes(inspectDeposit(tx, await ctx.expected(tx, { agreement: other })))).toEqual(
      expect.arrayContaining(["agreement-not-spent", "redeemers", "datum", "value"]),
    );
    expect(codes(inspectDeposit(tx, await ctx.expected(tx, { partyIx: 1 })))).toEqual(
      expect.arrayContaining(["redeemers", "datum", "value"]),
    );
    expect(codes(inspectDeposit(tx, await ctx.expected(tx, { partyIx: 7 })))).toEqual(["party"]);
  });

  it("refuses a changed amount, datum, treasury change or extra parts", async () => {
    const ctx = await setup();
    const tx = ctx.built.tx;
    const cofi = ctx.agreement.utxo.output.address;
    const wallet = ctx.treasury.walletUtxo.output.address;
    const check = async (changed: string) => codes(inspectDeposit(changed, await ctx.expected(changed)));

    // One lovelace more into the agreement, taken from the treasury.
    expect(await check(tamper(tx, (b) => { editOutput(cofi, 1n)(b); editOutput(wallet, -1n)(b); }))).toEqual(["value", "wallet-change"]);
    // The treasury keeps 1 ADA less (it would go to the payer's change).
    expect(await check(tamper(tx, editOutput(wallet, -ADA_1)))).toEqual(["wallet-change"]);
    // Another field of the datum changed along with the flag.
    const flipped = { ...ctx.agreement.datum, parties: ctx.agreement.datum.parties.map((p, i) => (i === 0 ? { ...p, deposited: true } : p)) };
    expect(await check(tamper(tx, editOutput(cofi, 0n, { ...flipped, invoiceHash: "ef".repeat(32) })))).toEqual(["datum"]);
    expect(await check(tamper(tx, editOutput(cofi, 0n, { ...flipped, supplier: plutusAddressFromBech32(OPENER) })))).toEqual(["datum"]);
    // The wrong party's flag.
    const wrongFlag = { ...ctx.agreement.datum, parties: ctx.agreement.datum.parties.map((p, i) => (i === 1 ? { ...p, deposited: true } : p)) };
    expect(await check(tamper(tx, editOutput(cofi, 0n, wrongFlag)))).toEqual(["datum"]);
    // The same datum, re-encoded: still accepted (the validator compares structurally).
    expect(await check(tamper(tx, editOutput(cofi, 0n, flipped)))).toEqual([]);
    // A mint, which a member's signature would authorise.
    expect(await check(tamper(tx, (b) => b.setMint(new Map([[AssetId("cc".repeat(28) + "01"), 1n]]))))).toEqual(["extra-parts"]);
    // A validity that reaches past the deadline, and one already over.
    const late = Slot(slotAt(NETWORK, DEADLINE + HOUR));
    expect(await check(tamper(tx, (b) => b.setTtl(late)))).toEqual(["validity"]);
    expect(codes(inspectDeposit(tx, await ctx.expected(tx, { now: DEADLINE - 1 })))).toEqual(["expired"]);
  });

  it("refuses a transaction that would spend the signer's own funds, or inputs it cannot see", async () => {
    const ctx = await setup();
    const tx = ctx.built.tx;
    expect(codes(inspectDeposit(tx, await ctx.expected(tx, { ownKeyHashes: [ctx.payer.keyHash] })))).toEqual(["own-funds"]);
    expect(codes(inspectDeposit(tx, await ctx.expected(tx, { ownKeyHashes: [members[1].keyHash] })))).toEqual([]);
    expect(codes(inspectDeposit(tx, { ...(await ctx.expected(tx)), spent: [] }))).toEqual(["unresolved-input"]);
    expect(codes(inspectDeposit("00", await ctx.expected(tx)))).toEqual(["transaction"]);
  });

  it("checks required_signers against the treasury's rule", async () => {
    const ctx = await setup();
    const tx = ctx.built.tx;
    const withSigners = (keys: string[]) =>
      tamper(tx, (b) =>
        b.setRequiredSigners(Serialization.CborSet.fromCore(keys as never[], Hash.fromCore as never) as never),
      );
    const check = async (changed: string) => codes(inspectDeposit(changed, await ctx.expected(changed)));
    expect(await check(withSigners([members[0].keyHash, outsider.keyHash]))).toEqual(["required-signers"]);
    expect(await check(withSigners([members[0].keyHash]))).toEqual(["required-signers"]);
    expect(await check(withSigners([members[0].keyHash, members[0].keyHash]))).toEqual(["required-signers"]);

    // A member's valid signature does not count while required_signers does not list it.
    const listed = withSigners([members[0].keyHash, outsider.keyHash]);
    let signed = (await collectWitnesses(listed, await witnessesOf(members[0], listed))).tx;
    signed = forceWitness(signed, vkeyOf(await witnessesOf(members[1], signed)).vkey(), vkeyOf(await witnessesOf(members[1], signed)).signature());
    const status = await signatureStatus(signed, rule);
    expect(status.signed).toEqual([members[0].keyHash]);
    expect(status.missing).toBe(1);
    expect(status.ready).toBe(false);
  });

  it("needs every listed signer, even past the threshold", async () => {
    const { built, payer } = await setup([0, 1, 2]);
    let tx = built.tx;
    for (const m of [members[0], members[1]]) tx = (await collectWitnesses(tx, await witnessesOf(m, tx), [payer.keyHash])).tx;
    const two = await signatureStatus(tx, rule, [payer.keyHash]);
    // The Smart Wallet would accept 2, but the ledger needs a witness of every required signer.
    expect(two).toMatchObject({ missing: 0, pending: [members[2].keyHash], ready: false });
    tx = (await collectWitnesses(tx, await witnessesOf(members[2], tx))).tx;
    expect((await signatureStatus(tx, rule, [payer.keyHash])).ready).toBe(true);
  });
});
