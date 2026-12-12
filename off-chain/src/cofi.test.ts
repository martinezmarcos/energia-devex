import {
  type Asset,
  type BuiltTx,
  DEFAULT_PROTOCOL_PARAMETERS,
  DEFAULT_V1_COST_MODEL_LIST,
  DEFAULT_V2_COST_MODEL_LIST,
  DEFAULT_V3_COST_MODEL_LIST,
  deserializeDatum,
  mConStr0,
  type IFetcher,
  type ISubmitter,
  pubKeyAddress,
  scriptAddress,
  serializeAddressObj,
  serializeData,
  toMeshUtxo,
  TxBuilder,
  type UTxO,
} from "@meshsdk/core";
import {
  proposeParts,
  settingsDatumToData,
  walletConfigToData,
  walletDatumToData,
} from "@contracts-library/meshjs";
import { describe, expect, it } from "vitest";

import {
  type AgreementDatum,
  agreementFromUtxo,
  agreementStatus,
  decodeAgreementDatum,
  type PlutusAddress,
  plutusAddressFromBech32,
} from "./agreements.js";
import {
  ADA,
  agreementDatumFor,
  agreementDatumToData,
  agreementIdOf,
  type AgreementTerms,
  assertSigners,
  CofiContract,
  type CofiParams,
  cofiParamsToData,
  currencyUnit,
  decodeCofiSettings,
  depositParts,
  launchCofiSettings,
  payoutOutputs,
  protocolFee,
  refundPayments,
  settlePayments,
  splitFee,
  validateCofiParams,
} from "./cofi.js";
import { hasBundledBlueprint } from "./blueprint.js";
import { ODD_DELEGATE_DATA, walletDatumWith } from "./testing/wallet-datum.js";
import type { Currency } from "./plutus-data.js";
import { type SettingsDeployment, settingsRefFor, settingsScriptFor } from "./settings.js";
import {
  DEFAULT_WALLET_TOKEN_NAME,
  OrgWallet,
  type SmartWalletDeployment,
  walletIdentity,
  walletSettingsRef,
} from "./wallets.js";

// Builders of spec/cofi.md §5, checked two ways:
// - pure functions (fee split, datum encoding, payouts, validation);
// - full transactions built against MemoryChain, an in-memory ledger that
//   applies each built transaction (spends its inputs, adds its outputs).
//   Mesh's local evaluator runs the real cofi and Smart Wallet scripts on
//   every build, so a transaction the validators would refuse fails here.
// The cofi script comes from the bundled blueprint: those tests skip without
// one (run the on-chain build first).

const NETWORK = "preview";
const HOUR = 3_600_000;
/** A slot start on preview (1 s slots). */
const NOW = Date.UTC(2026, 0, 1);
const DEADLINE = NOW + 48 * HOUR;
const ADA_1 = 1_000_000n;

const key = (byte: string) => byte.repeat(28);
const addr = (keyHash: string, stakeHash?: string) =>
  serializeAddressObj(pubKeyAddress(keyHash, stakeHash), 0);

const OPENER = addr(key("01"));
const SUPPLIER = addr(key("02"));
const FEE_ADDRESS = addr(key("03"));
const KEEPER = addr(key("04"));
const OPS = addr(key("05"));
const REFUNDS = [addr(key("07")), addr(key("08"), key("18")), addr(key("09"))];
const MEMBERS = [key("0a"), key("0b"), key("0c")];

const USDX: Currency = { policy: "c0".repeat(28), name: "55534478" };
const USDX_UNIT = currencyUnit(USDX);

const COFI_SETTINGS: SettingsDeployment = {
  seedUtxo: { txHash: "ee".repeat(32), outputIndex: 0 },
  authKeyHash: key("0e"),
  applyDelay: 0,
};
const SETTINGS_REF = settingsRefFor(COFI_SETTINGS, 0);

const PARAMS: CofiParams = {
  feeBps: 25,
  feeAddress: plutusAddressFromBech32(FEE_ADDRESS),
  maxDuration: 30 * 24 * HOUR,
  currencies: [
    { currency: ADA, feeMin: ADA_1 },
    { currency: USDX, feeMin: 1_000_000n },
  ],
};

const lovelace = (amount: bigint): Asset => ({ unit: "lovelace", quantity: amount.toString() });
const quantity = (assets: Asset[], unit: string) =>
  BigInt(assets.find((a) => a.unit === unit)?.quantity ?? "0");

/** An in-memory ledger: enough of IFetcher for TxBuilder and the contracts. */
class MemoryChain implements IFetcher, ISubmitter {
  private readonly utxos = new Map<string, UTxO>();
  private seq = 0;

  /** A UTxO out of thin air: funds, a Settings instance, a Smart Wallet. */
  put(address: string, amount: Asset[], plutusData?: string): UTxO {
    const txHash = (++this.seq).toString(16).padStart(64, "f");
    const utxo: UTxO = { input: { txHash, outputIndex: 0 }, output: { address, amount, plutusData } };
    this.utxos.set(`${txHash}#0`, utxo);
    return utxo;
  }

  /** Apply a built transaction: spend its inputs, add its outputs. */
  apply(built: BuiltTx): void {
    for (const input of built.inputs) {
      const ref = `${input.txHash}#${input.outputIndex}`;
      if (!this.utxos.delete(ref)) throw new Error(`Input ${ref} is not unspent`);
    }
    for (const out of built.outputs) {
      const utxo = toMeshUtxo(out);
      this.utxos.set(`${utxo.input.txHash}#${utxo.input.outputIndex}`, utxo);
    }
  }

  at(address: string): UTxO[] {
    return [...this.utxos.values()].filter((u) => u.output.address === address);
  }

  async fetchAddressUTxOs(address: string, asset?: string): Promise<UTxO[]> {
    return this.at(address).filter(
      (u) => asset === undefined || u.output.amount.some((a) => a.unit === asset),
    );
  }
  async fetchUTxOs(hash: string, index?: number): Promise<UTxO[]> {
    return [...this.utxos.values()].filter(
      (u) => u.input.txHash === hash && (index === undefined || u.input.outputIndex === index),
    );
  }
  async fetchProtocolParameters() {
    return DEFAULT_PROTOCOL_PARAMETERS;
  }
  async fetchCostModels() {
    return [DEFAULT_V1_COST_MODEL_LIST, DEFAULT_V2_COST_MODEL_LIST, DEFAULT_V3_COST_MODEL_LIST];
  }
  async get(url: string): Promise<unknown> {
    throw new Error(`MemoryChain has no ${url}: pass \`now\``);
  }
  async submitTx(): Promise<string> {
    throw new Error("MemoryChain does not submit: apply the BuiltTx");
  }
  private unused(): never {
    throw new Error("not used by the cofi builders");
  }
  fetchAccountInfo = () => this.unused();
  fetchAddressTxs = () => this.unused();
  fetchAssetAddresses = () => this.unused();
  fetchAssetMetadata = () => this.unused();
  fetchBlockInfo = () => this.unused();
  fetchCollectionAssets = () => this.unused();
  fetchTxInfo = () => this.unused();
  fetchGovernanceProposal = () => this.unused();
}

type Org = {
  wallet: OrgWallet;
  member: string;
  identity: { policyId: string; nftName: string; address: string };
  deployment: SmartWalletDeployment;
};

const EMPTY_WALLET_DATUM = serializeData(walletDatumToData({ spenders: [], depositors: [] }));

/** A Smart Wallet on the chain (1-of-1, `member`) holding `assets`. */
function putOrg(
  chain: MemoryChain,
  tag: string,
  member: string,
  assets: Asset[],
  walletDatum = EMPTY_WALLET_DATUM,
): Org {
  const deployment: SmartWalletDeployment = {
    settings: { seedUtxo: { txHash: tag.repeat(32), outputIndex: 0 }, authKeyHash: member, applyDelay: 0 },
    seedUtxo: { txHash: tag.repeat(32), outputIndex: 1 },
    adminKeyHash: member,
    walletTokenName: DEFAULT_WALLET_TOKEN_NAME,
  };
  const identity = walletIdentity(deployment, 0);
  const settings = walletSettingsRef(deployment.settings, 0);
  chain.put(
    settings.address,
    [lovelace(2n * ADA_1), { unit: settings.policyId + settings.tokenName, quantity: "1" }],
    serializeData(
      settingsDatumToData({
        current: walletConfigToData({ members: [member], threshold: 1 }),
        next: null,
        nextApply: null,
      }),
    ),
  );
  chain.put(
    identity.address,
    [...assets, { unit: identity.policyId + identity.nftName, quantity: "1" }],
    walletDatum,
  );
  const wallet = new OrgWallet({
    provider: chain,
    wallet: undefined as never, // only `fund` uses it
    network: NETWORK,
    deployment,
  });
  return { wallet, member, identity, deployment };
}

/** A chain with the protocol Settings, funded payers and three organizations. */
function setup(orgAssets: Asset[]) {
  const chain = new MemoryChain();
  chain.put(
    SETTINGS_REF.address,
    [lovelace(2n * ADA_1), { unit: SETTINGS_REF.policyId + SETTINGS_REF.tokenName, quantity: "1" }],
    serializeData(
      settingsDatumToData({ current: cofiParamsToData(PARAMS), next: null, nextApply: null }),
    ),
  );
  for (const payer of [OPENER, KEEPER, OPS]) {
    chain.put(payer, [lovelace(100n * ADA_1)]);
    chain.put(payer, [lovelace(10n * ADA_1)]);
  }
  const orgs = ["a1", "b2", "c3"].map((tag, i) => putOrg(chain, tag, MEMBERS[i]!, orgAssets));
  const contract = (payer: string) =>
    new CofiContract({ provider: chain, network: NETWORK, wallet: payer, settings: SETTINGS_REF });
  return { chain, orgs, contract };
}

function termsFor(orgs: Org[], currency: Currency, amounts: bigint[]): AgreementTerms {
  return {
    invoiceHash: "ab".repeat(32),
    supplier: SUPPLIER,
    currency,
    parties: amounts.map((amount, i) => ({
      wallet: orgs[i]!.identity,
      amount,
      refundTo: REFUNDS[i]!,
    })),
    deadline: DEADLINE,
  };
}

type Ctx = ReturnType<typeof setup>;

function agreementAt(chain: MemoryChain, contract: CofiContract) {
  const live = chain
    .at(contract.script.address)
    .map((u) => agreementFromUtxo(u, contract.script.policyId));
  expect(live).toHaveLength(1);
  return live[0]!;
}

async function open(ctx: Ctx, terms: AgreementTerms) {
  const opened = await ctx.contract(OPENER).openAgreement(terms, NOW);
  ctx.chain.apply(opened.built);
  return opened;
}

async function deposit(ctx: Ctx, agreementId: string, partyIx: number, at = NOW + HOUR) {
  const org = ctx.orgs[partyIx]!;
  const built = await ctx
    .contract(OPS)
    .deposit(agreementId, partyIx, { wallet: org.wallet, signers: [org.member] }, at);
  ctx.chain.apply(built);
  return built;
}

/** The outputs of a transaction tagged with the agreement id, by address. */
function payouts(built: BuiltTx, agreementId: string): Map<string, Asset[]> {
  const result = new Map<string, Asset[]>();
  for (const out of built.outputs.map(toMeshUtxo)) {
    const data = out.output.plutusData;
    if (data && deserializeDatum<{ bytes?: string }>(data).bytes === agreementId) {
      expect(result.has(out.output.address), "one payout per address").toBe(false);
      result.set(out.output.address, out.output.amount);
    }
  }
  return result;
}

// ---------------------------------------------------------------------------
// Pure

describe("fee", () => {
  it("follows the spec example: 0.25% of 1000 USDx split 800/200", () => {
    const fee = protocolFee(1_000_000_000n, 25, 1_000_000n);
    expect(fee).toBe(2_500_000n);
    expect(splitFee(fee, [800_000_000n, 200_000_000n])).toEqual([2_000_000n, 500_000n]);
  });

  it("applies the minimum and gives party 0 the rounding remainder (as cofi.ak's tests)", () => {
    expect(protocolFee(200n, 125, 7n)).toBe(7n);
    expect(splitFee(7n, [125n, 75n])).toEqual([5n, 2n]);
  });

  it("always sums to the fee", () => {
    for (const amounts of [[1n, 1n, 1n], [3n, 7n, 11n, 13n, 17n], [999_999n, 1n]]) {
      for (const fee of [0n, 1n, 7n, 1_000_003n]) {
        const shares = splitFee(fee, amounts);
        expect(shares.reduce((a, b) => a + b, 0n)).toBe(fee);
        expect(shares.every((s) => s >= 0n)).toBe(true);
      }
    }
  });
});

describe("agreementIdOf", () => {
  it("is blake2b_224 of the seed's Plutus CBOR, as on-chain", () => {
    // cofi.ak: BLAKE2b-224 of Constr 0 [B <32 zero bytes>, I 0].
    expect(agreementIdOf({ txHash: "00".repeat(32), outputIndex: 0 })).toBe(
      "c8e6190438a19f746cd5f54280afe11004c93806d2b87792201eb680",
    );
  });

  it("differs per output index", () => {
    const tx = "12".repeat(32);
    expect(agreementIdOf({ txHash: tx, outputIndex: 1 })).not.toBe(
      agreementIdOf({ txHash: tx, outputIndex: 2 }),
    );
  });
});

describe("Plutus data encoding", () => {
  const staked: PlutusAddress = {
    paymentCredential: { type: "script", hash: "5c".repeat(28) },
    stakeCredential: { type: "inline", credential: { type: "key", hash: "5d".repeat(28) } },
  };

  it("round-trips an AgreementDatum through the read-side decoder", () => {
    const datum: AgreementDatum = {
      agreementId: "aa".repeat(28),
      invoiceHash: "bb".repeat(32),
      supplier: staked,
      currency: USDX,
      parties: [
        {
          walletPolicy: "cc".repeat(28),
          walletNft: DEFAULT_WALLET_TOKEN_NAME,
          amount: 2n ** 70n,
          fee: 3n,
          refundTo: plutusAddressFromBech32(REFUNDS[1]!),
          deposited: true,
        },
        {
          walletPolicy: "dd".repeat(28),
          walletNft: "",
          amount: 5n,
          fee: 0n,
          refundTo: plutusAddressFromBech32(REFUNDS[0]!),
          deposited: false,
        },
      ],
      deadline: DEADLINE,
      feeBps: 25,
      feeMin: 7n,
      feeAddress: plutusAddressFromBech32(FEE_ADDRESS),
      openerRefund: plutusAddressFromBech32(OPENER),
    };
    expect(decodeAgreementDatum(serializeData(agreementDatumToData(datum)))).toEqual(datum);
  });

  it("encodes ADA as the empty currency", () => {
    const cbor = serializeData(cofiParamsToData({ ...PARAMS, currencies: [{ currency: ADA, feeMin: 0n }] }));
    expect(cbor).toContain("d8799f4040ff"); // Constr 0 [B "", B ""]
  });

  it("round-trips CofiParams through the Settings datum", () => {
    const cbor = serializeData(
      settingsDatumToData({ current: cofiParamsToData(PARAMS), next: null, nextApply: null }),
    );
    expect(decodeCofiSettings(cbor)).toEqual(PARAMS);
  });

  it("refuses a Settings datum that is not CofiParams", () => {
    const cbor = serializeData(
      settingsDatumToData({
        current: walletConfigToData({ members: [MEMBERS[0]!], threshold: 1 }),
        next: null,
        nextApply: null,
      }),
    );
    expect(() => decodeCofiSettings(cbor)).toThrow(/^Not a cofi Settings datum: settings.current/);
  });
});

describe("launchCofiSettings", () => {
  it("launches a Settings UTxO that also has room for a pending proposal", async () => {
    const chain = new MemoryChain();
    chain.put(OPENER, [lovelace(100n * ADA_1)]);
    chain.put(OPENER, [lovelace(10n * ADA_1)]);
    const { built, deployment } = await launchCofiSettings({
      provider: chain,
      wallet: OPENER as never, // an address: build only
      network: NETWORK,
      params: PARAMS,
    });
    chain.apply(built);
    expect(deployment.authKeyHash).toBe(key("01"));
    const ref = settingsRefFor(deployment, 0);
    const [utxo] = await chain.fetchAddressUTxOs(ref.address, ref.policyId + ref.tokenName);
    expect(decodeCofiSettings(utxo!.output.plutusData!)).toEqual(PARAMS);

    // Propose keeps the UTxO's lovelace while its datum grows.
    const parts = proposeParts({
      script: settingsScriptFor(deployment),
      settingsUtxo: utxo!,
      datum: { current: cofiParamsToData(PARAMS), next: null, nextApply: null },
      newValue: cofiParamsToData({ ...PARAMS, feeBps: 30 }),
      proposeAuth: { kind: "key", hash: deployment.authKeyHash },
      validFrom: NOW,
      applyDelay: 0,
      ttlMs: 180_000,
    });
    const builder = new TxBuilder({ network: NETWORK, provider: chain });
    await expect(builder.build(parts, { payer: OPENER })).resolves.toBeDefined();
  });
});

describe("validateCofiParams", () => {
  it("accepts the test parameters", () => {
    expect(() => validateCofiParams(PARAMS)).not.toThrow();
  });

  it.each<[string, Partial<CofiParams>, RegExp]>([
    ["a rate above 100%", { feeBps: 10_001 }, /feeBps/],
    ["a fractional rate", { feeBps: 2.5 }, /feeBps/],
    ["a zero duration", { maxDuration: 0 }, /maxDuration/],
    ["no currency", { currencies: [] }, /at least one currency/],
    ["a negative minimum", { currencies: [{ currency: ADA, feeMin: -1n }] }, /feeMin/],
    ["ADA with a name", { currencies: [{ currency: { policy: "", name: "00" }, feeMin: 0n }] }, /ADA/],
    [
      "a currency twice",
      { currencies: [{ currency: USDX, feeMin: 0n }, { currency: USDX, feeMin: 1n }] },
      /twice/,
    ],
  ])("rejects %s", (_, change, error) => {
    expect(() => validateCofiParams({ ...PARAMS, ...change })).toThrow(error);
  });
});

describe("agreementDatumFor", () => {
  const wallets = ["a1", "b2", "c3", "d4", "e5", "f6"].map((tag) => ({
    policyId: tag.repeat(28),
    nftName: DEFAULT_WALLET_TOKEN_NAME,
  }));
  const ctx = {
    agreementId: "aa".repeat(28),
    openerRefund: OPENER,
    cofiPolicy: "cf".repeat(28),
    networkId: 0,
  };
  const base: AgreementTerms = {
    invoiceHash: "AB".repeat(32),
    supplier: SUPPLIER,
    currency: USDX,
    parties: [
      { wallet: wallets[0]!, amount: 800_000_000n, refundTo: REFUNDS[0]! },
      { wallet: wallets[1]!, amount: 200_000_000n, refundTo: REFUNDS[1]! },
    ],
    deadline: DEADLINE,
  };

  it("copies the terms from Settings and splits the fee", () => {
    const d = agreementDatumFor(base, PARAMS, ctx);
    expect(d.invoiceHash).toBe("ab".repeat(32));
    expect(d.parties.map((p) => p.fee)).toEqual([2_000_000n, 500_000n]);
    expect(d.parties.every((p) => !p.deposited)).toBe(true);
    expect([d.feeBps, d.feeMin, d.feeAddress]).toEqual([25, 1_000_000n, PARAMS.feeAddress]);
    expect(d.parties[1]!.refundTo.stakeCredential).toEqual({
      type: "inline",
      credential: { type: "key", hash: key("18") },
    });
  });

  const party = (i: number, amount = 1n) => ({
    wallet: wallets[i]!,
    amount,
    refundTo: REFUNDS[0]!,
  });
  it.each<[string, Partial<AgreementTerms>, RegExp]>([
    ["one party", { parties: [party(0)] }, /2 to 5 parties/],
    ["six parties", { parties: [0, 1, 2, 3, 4, 5].map((i) => party(i)) }, /2 to 5 parties/],
    ["the same wallet twice", { parties: [party(0), party(0)] }, /same wallet/],
    ["a zero amount", { parties: [party(0), party(1, 0n)] }, /amount/],
    ["a short invoice hash", { invoiceHash: "ab" }, /invoiceHash/],
    ["a currency off the allowlist", { currency: { policy: "d0".repeat(28), name: "" } }, /not accepted/],
    ["the agreement token as currency", { currency: { policy: "cf".repeat(28), name: "" } }, /agreement token/],
    [
      "a mainnet supplier",
      { supplier: serializeAddressObj(pubKeyAddress(key("02")), 1) },
      /supplier must be a addr_test1/,
    ],
    [
      "a refund to the Smart Wallet itself",
      {
        parties: [
          party(0),
          {
            wallet: wallets[1]!,
            amount: 1n,
            refundTo: serializeAddressObj(scriptAddress(wallets[1]!.policyId), 0),
          },
        ],
      },
      /refundTo is the Smart Wallet/,
    ],
  ])("rejects %s", (_, change, error) => {
    expect(() => agreementDatumFor({ ...base, ...change }, PARAMS, ctx)).toThrow(error);
  });
});

describe("assertSigners", () => {
  const config = { members: MEMBERS, threshold: 2 };
  it("accepts a quorum of members", () => {
    expect(() => assertSigners([MEMBERS[2]!, MEMBERS[0]!], config)).not.toThrow();
  });
  it.each<[string, string[], RegExp]>([
    ["too few", [MEMBERS[0]!], /needs 2/],
    ["a non-member", [MEMBERS[0]!, key("ff")], /not a member/],
    ["a repeated member", [MEMBERS[0]!, MEMBERS[0]!], /distinct/],
  ])("rejects %s", (_, signers, error) => {
    expect(() => assertSigners(signers, config)).toThrow(error);
  });
});

describe("payouts", () => {
  const datum = (currency: Currency, deposited: boolean[]): AgreementDatum => ({
    agreementId: "aa".repeat(28),
    invoiceHash: "bb".repeat(32),
    supplier: plutusAddressFromBech32(SUPPLIER),
    currency,
    parties: deposited.map((d, i) => ({
      walletPolicy: `${i}`.repeat(56),
      walletNft: "",
      amount: [80n, 20n, 10n][i]! * ADA_1,
      fee: [3n, 1n, 1n][i]!,
      refundTo: plutusAddressFromBech32(REFUNDS[i]!),
      deposited: d,
    })),
    deadline: DEADLINE,
    feeBps: 25,
    feeMin: 5n,
    feeAddress: plutusAddressFromBech32(FEE_ADDRESS),
    openerRefund: plutusAddressFromBech32(OPENER),
  });

  it("settles total, fee and base; base is what is left of an ADA agreement", () => {
    // total 110 ADA, fee 0.25% = 275_000 lovelace; the UTxO holds base 2 ADA on top.
    const payments = settlePayments(datum(ADA, [true, true, true]), 112_275_000n);
    expect(payments.map((p) => p.quantity)).toEqual([110n * ADA_1, 275_000n, 2n * ADA_1]);
  });

  it("refuses to settle with a share missing", () => {
    expect(() => settlePayments(datum(ADA, [true, false, true]), 10n ** 9n)).toThrow(
      /not every party/,
    );
  });

  it("refunds exactly the parties that deposited, fee included, and base", () => {
    const payments = refundPayments(datum(USDX, [true, false, true]), 3n * ADA_1);
    expect(payments.map((p) => [p.currency, p.quantity])).toEqual([
      [USDX, 80n * ADA_1 + 3n],
      [USDX, 10n * ADA_1 + 1n],
      [ADA, 3n * ADA_1],
    ]);
  });

  it("puts roles sharing an address in one output and tops it up to min-UTxO", () => {
    const shared = plutusAddressFromBech32(SUPPLIER);
    const outputs = payoutOutputs(
      [
        { address: shared, currency: USDX, quantity: 100n },
        { address: shared, currency: USDX, quantity: 7n },
        { address: plutusAddressFromBech32(FEE_ADDRESS), currency: ADA, quantity: 5n },
      ],
      "aa".repeat(28),
      0,
      DEFAULT_PROTOCOL_PARAMETERS.coinsPerUtxoSize,
    );
    expect(outputs).toHaveLength(2);
    expect(outputs[0]!.output.address).toBe(SUPPLIER);
    expect(outputs[0]!.output.amount.multiasset).toEqual({ [USDX.policy]: { [USDX.name]: "107" } });
    // 5 lovelace is far below min-UTxO: the output carries the minimum instead.
    expect(BigInt(outputs[1]!.output.amount.coin!)).toBeGreaterThan(900_000n);
  });
});

// ---------------------------------------------------------------------------
// Transactions, evaluated against the real scripts

(hasBundledBlueprint() ? describe : describe.skip)("CofiContract on an in-memory chain", () => {
  it("ADA, 2 parties: open → deposit A → deposit B → settle", async () => {
    const ctx = setup([lovelace(200n * ADA_1)]);
    const terms = termsFor(ctx.orgs, ADA, [80n * ADA_1, 20n * ADA_1]);
    const opened = await open(ctx, terms);
    const keeper = ctx.contract(KEEPER);

    // Open: fee = max(1 ADA, 0.25% of 100 ADA) = 1 ADA, split 0.8 / 0.2.
    const live = agreementAt(ctx.chain, keeper);
    expect(live.unit).toBe(opened.unit);
    expect(live.datum).toEqual(opened.datum);
    expect(live.datum.parties.map((p) => p.fee)).toEqual([800_000n, 200_000n]);
    expect(quantity(live.utxo.output.amount, "lovelace")).toBe(opened.base);
    expect(opened.built.validity!.from).toBe(NOW);
    expect(opened.built.validity!.until).toBeLessThanOrEqual(DEADLINE);
    expect(agreementStatus(live.datum, NOW).state).toBe("open");

    // Deposits: each wallet loses exactly amount + fee; the payer pays the rest.
    for (const [ix, expected] of [[0, 80_800_000n], [1, 20_200_000n]] as const) {
      const org = ctx.orgs[ix]!;
      const before = quantity((await org.wallet.fetch()).walletUtxo.output.amount, "lovelace");
      const built = await deposit(ctx, opened.agreementId, ix);
      const after = quantity((await org.wallet.fetch()).walletUtxo.output.amount, "lovelace");
      expect(before - after).toBe(expected);
      expect(built.signers.keyHashes).toContain(org.member);
      expect(built.validity!.until).toBeLessThanOrEqual(DEADLINE);
    }
    const ready = agreementAt(ctx.chain, keeper);
    expect(agreementStatus(ready.datum, NOW + HOUR).state).toBe("ready");
    expect(quantity(ready.utxo.output.amount, "lovelace")).toBe(opened.base + 101n * ADA_1);

    // Settle: supplier 100 ADA, fee 1 ADA, opener base, each tagged; token burned.
    const settled = await keeper.settle(opened.agreementId, NOW + 2 * HOUR);
    ctx.chain.apply(settled);
    const paid = payouts(settled, opened.agreementId);
    expect(quantity(paid.get(SUPPLIER)!, "lovelace")).toBe(100n * ADA_1);
    // A 1 ADA output tagged with a datum is below min-UTxO: the keeper tops it
    // up, which the validator allows (paid >= required).
    const feePaid = quantity(paid.get(FEE_ADDRESS)!, "lovelace");
    expect(feePaid).toBeGreaterThan(ADA_1);
    expect(feePaid).toBeLessThan(ADA_1 + 100_000n);
    expect(quantity(paid.get(OPENER)!, "lovelace")).toBe(opened.base);
    expect(ctx.chain.at(keeper.script.address)).toEqual([]);
  });

  it("USDx, 3 parties: base covers the final min-UTxO, then settle pays in USDx", async () => {
    const ctx = setup([lovelace(5n * ADA_1), { unit: USDX_UNIT, quantity: "2000000000" }]);
    const terms = termsFor(ctx.orgs, USDX, [800_000_000n, 150_000_000n, 50_000_000n]);
    const opened = await open(ctx, terms);
    // 0.25% of 1000 USDx = 2.5 USDx, split pro rata, remainder to party 0.
    expect(opened.datum.parties.map((p) => p.fee)).toEqual([2_000_000n, 375_000n, 125_000n]);

    for (const ix of [2, 0, 1]) {
      const org = ctx.orgs[ix]!;
      const before = (await org.wallet.fetch()).walletUtxo.output.amount;
      await deposit(ctx, opened.agreementId, ix);
      const after = (await org.wallet.fetch()).walletUtxo.output.amount;
      const party = opened.datum.parties[ix]!;
      expect(quantity(before, USDX_UNIT) - quantity(after, USDX_UNIT)).toBe(party.amount + party.fee);
      expect(quantity(after, "lovelace")).toBe(quantity(before, "lovelace"));
    }
    const keeper = ctx.contract(KEEPER);
    const ready = agreementAt(ctx.chain, keeper);
    // A token deposit adds no lovelace: base alone holds the full agreement.
    expect(quantity(ready.utxo.output.amount, "lovelace")).toBe(opened.base);
    expect(quantity(ready.utxo.output.amount, USDX_UNIT)).toBe(1_002_500_000n);

    const settled = await keeper.settle(opened.agreementId, NOW + 2 * HOUR);
    ctx.chain.apply(settled);
    const paid = payouts(settled, opened.agreementId);
    expect(quantity(paid.get(SUPPLIER)!, USDX_UNIT)).toBe(1_000_000_000n);
    expect(quantity(paid.get(FEE_ADDRESS)!, USDX_UNIT)).toBe(2_500_000n);
    expect(quantity(paid.get(OPENER)!, "lovelace")).toBe(opened.base);
  });

  it("refunds the 2 of 3 parties that deposited, fee included, from the deadline on", async () => {
    const ctx = setup([lovelace(5n * ADA_1), { unit: USDX_UNIT, quantity: "2000000000" }]);
    const opened = await open(ctx, termsFor(ctx.orgs, USDX, [800_000_000n, 150_000_000n, 50_000_000n]));
    await deposit(ctx, opened.agreementId, 0);
    await deposit(ctx, opened.agreementId, 2);
    const keeper = ctx.contract(KEEPER);

    await expect(keeper.refund(opened.agreementId, DEADLINE - 1)).rejects.toThrow(/refunded from/);
    await expect(keeper.settle(opened.agreementId, NOW + 2 * HOUR)).rejects.toThrow(
      /not every party/,
    );
    await expect(deposit(ctx, opened.agreementId, 1, DEADLINE)).rejects.toThrow(/expired/);

    const refunded = await keeper.refund(opened.agreementId, DEADLINE);
    expect(refunded.validity!.from).toBeGreaterThanOrEqual(DEADLINE);
    ctx.chain.apply(refunded);
    const paid = payouts(refunded, opened.agreementId);
    expect([...paid.keys()].sort()).toEqual([REFUNDS[0], REFUNDS[2], OPENER].sort());
    expect(quantity(paid.get(REFUNDS[0]!)!, USDX_UNIT)).toBe(802_000_000n);
    expect(quantity(paid.get(REFUNDS[2]!)!, USDX_UNIT)).toBe(50_125_000n);
    expect(quantity(paid.get(OPENER)!, "lovelace")).toBe(opened.base);
    expect(ctx.chain.at(keeper.script.address)).toEqual([]);
  });

  it("refunds base alone when nobody deposited", async () => {
    const ctx = setup([lovelace(200n * ADA_1)]);
    const opened = await open(ctx, termsFor(ctx.orgs, ADA, [80n * ADA_1, 20n * ADA_1]));
    const refunded = await ctx.contract(KEEPER).refund(opened.agreementId, DEADLINE + HOUR);
    ctx.chain.apply(refunded);
    const paid = payouts(refunded, opened.agreementId);
    expect([...paid.keys()]).toEqual([OPENER]);
    expect(quantity(paid.get(OPENER)!, "lovelace")).toBe(opened.base);
  });

  it("rejects bad requests before building", async () => {
    const ctx = setup([lovelace(200n * ADA_1)]);
    const terms = termsFor(ctx.orgs, ADA, [80n * ADA_1, 20n * ADA_1]);
    const opener = ctx.contract(OPENER);
    await expect(
      opener.openAgreement({ ...terms, deadline: NOW + 31 * 24 * HOUR }, NOW),
    ).rejects.toThrow(/maxDuration/);
    await expect(opener.openAgreement({ ...terms, deadline: NOW }, NOW)).rejects.toThrow(/future/);
    await expect(opener.openAgreement({ ...terms, base: ADA_1 / 2n }, NOW)).rejects.toThrow(
      /base must be at least/,
    );

    const opened = await open(ctx, terms);
    const ops = ctx.contract(OPS);
    const [a, b] = ctx.orgs as [Org, Org];
    await expect(
      ops.deposit(opened.agreementId, 0, { wallet: b.wallet, signers: [b.member] }, NOW),
    ).rejects.toThrow(/Party A pays from wallet/);
    await expect(
      ops.deposit(opened.agreementId, 0, { wallet: a.wallet, signers: [b.member] }, NOW),
    ).rejects.toThrow(/not a member/);
    await expect(
      ops.deposit(opened.agreementId, 2, { wallet: a.wallet, signers: [a.member] }, NOW),
    ).rejects.toThrow(/has no party 2/);
    await deposit(ctx, opened.agreementId, 0);
    await expect(deposit(ctx, opened.agreementId, 0)).rejects.toThrow(/already deposited/);
    await expect(ops.fetchAgreement("00".repeat(28))).rejects.toThrow(/not live/);
  });

  describe("the validators refuse what the builders guard against", () => {
    /** Deposit parts for party A, built by hand to skip the builder's checks. */
    async function handDeposit(change: { signers?: string[]; validUntil?: number }) {
      const ctx = setup([lovelace(200n * ADA_1)]);
      const opened = await open(ctx, termsFor(ctx.orgs, ADA, [80n * ADA_1, 20n * ADA_1]));
      const contract = ctx.contract(OPS);
      const agreement = await contract.fetchAgreement(opened.agreementId);
      const org = ctx.orgs[0]!;
      const { walletUtxo, datum: walletDatum, settingsUtxo } = await org.wallet.fetch();
      const parts = depositParts({
        cofi: {
          address: contract.script.address,
          script: { code: contract.script.code, version: "V3" },
        },
        agreement,
        partyIx: 0,
        wallet: {
          script: org.wallet.script,
          datum: walletDatum,
          walletUtxo,
          settingsUtxo,
          signers: change.signers ?? [org.member],
        },
        validUntil: change.validUntil ?? NOW + HOUR,
        coinsPerUtxoSize: DEFAULT_PROTOCOL_PARAMETERS.coinsPerUtxoSize,
      });
      const builder = new TxBuilder({ network: NETWORK, provider: ctx.chain });
      return builder.build(parts, { payer: OPS });
    }

    it("builds the hand-made deposit when nothing is changed", async () => {
      await expect(handDeposit({})).resolves.toBeDefined();
    });

    it("Smart Wallet: no member signature", async () => {
      await expect(handDeposit({ signers: [] })).rejects.toThrow(/spend: script evaluation failed/);
    });

    it("cofi: a validity range that reaches past the deadline", async () => {
      await expect(handDeposit({ validUntil: DEADLINE + 60_000 })).rejects.toThrow(
        /spend "agreement": script evaluation failed/,
      );
    });
  });
});

// ---------------------------------------------------------------------------
// The wallet datum is read from the chain (SCRUM-48)

/** A wallet datum with a delegated depositor and a delegated spender. */
const DELEGATE = "d1".repeat(28);
const SPENDER_DATUM = { spenders: [{ scriptHash: DELEGATE, data: mConStr0([42n, "cafe"]) }], depositors: [] };
const DEPOSITOR_DATUM = { spenders: [], depositors: [{ scriptHash: DELEGATE, data: [1n, 2n] }] };

function outputAt(built: BuiltTx, address: string) {
  const outs = built.outputs.map(toMeshUtxo).filter((u) => u.output.address === address);
  expect(outs).toHaveLength(1);
  return outs[0]!;
}

(hasBundledBlueprint() ? describe : describe.skip)("the wallet datum on chain", () => {
  it("a deposit keeps the wallet's datum, delegates included", async () => {
    const ctx = setup([lovelace(200n * ADA_1)]);
    const datum = serializeData(walletDatumToData(DEPOSITOR_DATUM));
    const org = putOrg(ctx.chain, "e5", MEMBERS[0]!, [lovelace(200n * ADA_1)], datum);
    const opened = await open(ctx, termsFor([org, ctx.orgs[1]!], ADA, [80n * ADA_1, 20n * ADA_1]));
    const built = await ctx
      .contract(OPS)
      .deposit(opened.agreementId, 0, { wallet: org.wallet, signers: [org.member] }, NOW + HOUR);
    expect(outputAt(built, org.identity.address).output.plutusData).toBe(datum);
    expect((await org.wallet.fetch()).datum).toEqual(DEPOSITOR_DATUM);
  });

  it("funding a wallet rebuilt from its deployment keeps its delegated spenders", async () => {
    const ctx = setup([lovelace(200n * ADA_1)]);
    const datum = serializeData(walletDatumToData(SPENDER_DATUM));
    const org = putOrg(ctx.chain, "f6", MEMBERS[0]!, [lovelace(10n * ADA_1)], datum);
    const funder = new OrgWallet({ provider: ctx.chain, network: NETWORK, wallet: OPS, deployment: org.deployment });
    const built = await funder.fund([lovelace(5n * ADA_1)]);
    const out = outputAt(built, org.identity.address);
    expect(out.output.plutusData).toBe(datum);
    expect(quantity(out.output.amount, "lovelace")).toBe(15n * ADA_1);
  });

  it("funds and deposits from wallets whose delegate data Mesh's Data would mangle", async () => {
    for (const [label, data] of Object.entries(ODD_DELEGATE_DATA)) {
      const ctx = setup([lovelace(200n * ADA_1)]);
      // Funding: a delegated spender holding odd data.
      const spending = putOrg(ctx.chain, "b8", MEMBERS[0]!, [lovelace(10n * ADA_1)], walletDatumWith(data));
      const funder = new OrgWallet({ provider: ctx.chain, network: NETWORK, wallet: OPS, deployment: spending.deployment });
      const funded = outputAt(await funder.fund([lovelace(5n * ADA_1)]), spending.identity.address);
      expect(funded.output.plutusData, label).toContain(data);
      // Depositing: a delegated depositor holding odd data, against the real scripts.
      const depositing = putOrg(ctx.chain, "c9", MEMBERS[0]!, [lovelace(200n * ADA_1)], walletDatumWith(data, false));
      const opened = await open(ctx, termsFor([depositing, ctx.orgs[1]!], ADA, [80n * ADA_1, 20n * ADA_1]));
      const built = await ctx
        .contract(OPS)
        .deposit(opened.agreementId, 0, { wallet: depositing.wallet, signers: [depositing.member] }, NOW + HOUR);
      expect(outputAt(built, depositing.identity.address).output.plutusData, label).toContain(data);
    }
  }, 30_000); // a fund and a deposit for each case, each running the scripts

  it("refuses a wallet UTxO whose datum is not a WalletDatum", async () => {
    const ctx = setup([lovelace(200n * ADA_1)]);
    const org = putOrg(ctx.chain, "a7", MEMBERS[0]!, [lovelace(10n * ADA_1)], serializeData(42n));
    await expect(org.wallet.fetch()).rejects.toThrow("not a WalletDatum");
    const funder = new OrgWallet({ provider: ctx.chain, network: NETWORK, wallet: OPS, deployment: org.deployment });
    await expect(funder.fund([lovelace(5n * ADA_1)])).rejects.toThrow("not a WalletDatum");
  });
});
