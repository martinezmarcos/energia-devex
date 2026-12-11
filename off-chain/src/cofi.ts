import {
  type Asset,
  type BuiltTx,
  type Data,
  deserializeDatum,
  mConStr0,
  mConStr1,
  mConStr2,
  minCoin,
  mint,
  type NetworkInput,
  networkConfig,
  output,
  type OutputPart,
  type PartEntry,
  type Payer,
  type PlutusScript,
  type PlutusScriptInput,
  referenceInput,
  resolveScriptHash,
  serializeData,
  spend,
  toMeshUtxo,
  TxBuilder,
  type TxPart,
  type UTxO,
  validity,
} from "@meshsdk/core";
import { blake2b, HexBlob } from "@meshsdk/core-cst";
import {
  launchParts,
  SETTINGS_TOKEN_NAME,
  settingsDatumToData,
  settingsScriptAddress,
  type WalletConfig,
  type WalletDatum,
  walletDatumToData,
  walletSpendParts,
} from "@contracts-library/meshjs";

import {
  type Agreement,
  type AgreementDatum,
  agreementFromUtxo,
  addressToBech32,
  cofiScript,
  type CofiScript,
  listAgreements,
  partyLetter,
} from "./agreements.js";
import { LANGUAGE_VERSION } from "./blueprint.js";
import {
  address,
  boolToData,
  type Currency,
  currency,
  currencyToData,
  decodeAs,
  int,
  list,
  type PlutusAddress,
  plutusAddressFromBech32,
  plutusAddressToData,
  type PlutusJson,
  record,
  safeInt,
} from "./plutus-data.js";
import {
  chainTime,
  type ContractProvider,
  findSettingsUtxo,
  paymentKeyHash,
  type SettingsDeployment,
  type SettingsInput,
  type SettingsRef,
  settingsScriptFor,
} from "./settings.js";
import type { OrgWallet } from "./wallets.js";

// Write side of the co-financing protocol `cofi` (spec/cofi.md §4-5): the
// transactions that open an agreement, deposit a party's share from its Smart
// Wallet, settle it and refund it. Each builder returns the built, UNSIGNED
// transaction: a frontend signs it with a CIP-30 wallet, the tests with a
// MeshWallet. The read side (listing, state, history) is ./agreements.ts.
//
// Mesh evaluates every script while it builds, against the body, before anyone
// signs. A transaction the validator would refuse fails here with the script's
// error instead of at submission.
//
// This module has no Node-only dependencies.

/** Bounds on the number of parties (`max_parties` on-chain). */
export const MIN_PARTIES = 2;
export const MAX_PARTIES = 5;

/**
 * How long a transaction stays valid by default, capped by the deadline. A
 * node translates a validity bound to time only within its horizon: on the
 * Yaci devnet (600-slot epochs, 300-slot safe zone) that can be as little as
 * 300 s ahead, and a bound past it is refused (PastHorizon). Public networks
 * allow more than a day: raise `ttlMs` there when wallet members need longer
 * to sign.
 */
export const TX_TTL_MS = 180_000;

/** The ADA currency: `Currency { policy: "", name: "" }`. */
export const ADA: Currency = { policy: "", name: "" };

/** The Mesh unit of a currency: "lovelace" for ADA, else policy id + asset name. */
export function currencyUnit(c: Currency): string {
  return c.policy === "" ? "lovelace" : c.policy + c.name;
}

const HEX_28 = /^[0-9a-f]{56}$/;
const HEX_32 = /^[0-9a-f]{64}$/;
const ASSET_NAME = /^([0-9a-f]{2}){0,32}$/;

// ---------------------------------------------------------------------------
// Fee (on-chain: cofi/fee.ak)

/** `max(feeMin, total * feeBps / 10000)`, rounding down. */
export function protocolFee(total: bigint, feeBps: number, feeMin: bigint): bigint {
  const proportional = (total * BigInt(feeBps)) / 10_000n;
  return proportional > feeMin ? proportional : feeMin;
}

/**
 * The fee split pro rata, in party order (spec §4): each party after the
 * first pays `fee * amount / total`, rounded down, and the first pays the rest.
 */
export function splitFee(fee: bigint, amounts: bigint[]): bigint[] {
  const total = amounts.reduce((sum, a) => sum + a, 0n);
  if (amounts.length === 0 || total <= 0n) throw new Error("splitFee needs positive amounts");
  const rest = amounts.slice(1).map((a) => (fee * a) / total);
  return [fee - rest.reduce((sum, share) => sum + share, 0n), ...rest];
}

// ---------------------------------------------------------------------------
// Plutus data

/** An output reference: the seed an agreement id derives from. */
export type OutRef = { txHash: string; outputIndex: number };

/**
 * `blake2b_224(cbor.serialise(seed))` (spec §3): the asset name of the token of
 * the agreement opened by spending `seed`.
 */
export function agreementIdOf(seed: OutRef): string {
  const cbor = serializeData(mConStr0([seed.txHash.toLowerCase(), seed.outputIndex]));
  return blake2b.hash(HexBlob(cbor), 28);
}

/** The inline datum of an agreement UTxO, as Mesh `Data`. */
export function agreementDatumToData(d: AgreementDatum): Data {
  return mConStr0([
    d.agreementId,
    d.invoiceHash,
    plutusAddressToData(d.supplier),
    currencyToData(d.currency),
    d.parties.map((p) =>
      mConStr0([
        p.walletPolicy,
        p.walletNft,
        p.amount,
        p.fee,
        plutusAddressToData(p.refundTo),
        boolToData(p.deposited),
      ]),
    ),
    d.deadline,
    d.feeBps,
    d.feeMin,
    plutusAddressToData(d.feeAddress),
    plutusAddressToData(d.openerRefund),
  ]);
}

// Redeemers (spec §5.2).
const openRedeemer = (seed: OutRef): Data =>
  mConStr0([mConStr0([seed.txHash.toLowerCase(), seed.outputIndex])]);
const CLOSE: Data = mConStr1([]);
const depositRedeemer = (partyIx: number): Data => mConStr0([partyIx]);
const SETTLE: Data = mConStr1([]);
const REFUND: Data = mConStr2([]);

// ---------------------------------------------------------------------------
// Protocol Settings (spec §4): `ProtocolSettings { params: CofiParams }`, held
// by an instance of the typed Settings validator (`settings_typed`).

export type AcceptedCurrency = { currency: Currency; feeMin: bigint };

export type CofiParams = {
  /** 0..=10000 basis points. */
  feeBps: number;
  feeAddress: PlutusAddress;
  /** Longest time from Open to the deadline, in ms. */
  maxDuration: number;
  /** The allowlist, one entry per currency, with its minimum fee. */
  currencies: AcceptedCurrency[];
};

function assertCurrency(c: Currency, label: string): void {
  if (c.policy === "") {
    if (c.name !== "") throw new Error(`${label}: ADA has an empty asset name`);
    return;
  }
  if (!HEX_28.test(c.policy)) throw new Error(`${label}: policy must be 56 lowercase hex chars`);
  if (!ASSET_NAME.test(c.name)) throw new Error(`${label}: asset name must be at most 32 bytes of hex`);
}

const sameCurrency = (a: Currency, b: Currency) => a.policy === b.policy && a.name === b.name;

/**
 * Reject parameters every Open would fail against (spec §5.4.5): a rate
 * outside 0..=10000, a non-positive duration, a negative minimum, an invalid
 * or repeated currency.
 */
export function validateCofiParams(p: CofiParams): void {
  if (!Number.isInteger(p.feeBps) || p.feeBps < 0 || p.feeBps > 10_000) {
    throw new Error(`feeBps must be an integer from 0 to 10000, got ${p.feeBps}`);
  }
  if (!Number.isSafeInteger(p.maxDuration) || p.maxDuration <= 0) {
    throw new Error(`maxDuration must be a positive number of ms, got ${p.maxDuration}`);
  }
  if (p.currencies.length === 0) throw new Error("The protocol must accept at least one currency");
  p.currencies.forEach((entry, i) => {
    assertCurrency(entry.currency, `currencies[${i}]`);
    if (entry.feeMin < 0n) throw new Error(`currencies[${i}].feeMin must not be negative`);
    if (p.currencies.findIndex((e) => sameCurrency(e.currency, entry.currency)) !== i) {
      throw new Error(`currencies[${i}] is listed twice`);
    }
  });
}

/** `ProtocolSettings { params }` as Mesh `Data`: the Settings `current` value. */
export function cofiParamsToData(p: CofiParams): Data {
  return mConStr0([
    mConStr0([
      p.feeBps,
      plutusAddressToData(p.feeAddress),
      p.maxDuration,
      p.currencies.map((c) => mConStr0([currencyToData(c.currency), c.feeMin])),
    ]),
  ]);
}

/** The active `CofiParams` of a protocol Settings UTxO's inline datum (CBOR hex). */
export function decodeCofiSettings(settingsDatumCbor: string): CofiParams {
  const json = deserializeDatum<PlutusJson>(settingsDatumCbor);
  return decodeAs("a cofi Settings datum", () => {
    const [current] = record(json, "settings", 3);
    const [params] = record(current, "settings.current", 1);
    const path = "settings.current.params";
    const [feeBps, feeAddress, maxDuration, currencies] = record(params, path, 4);
    return {
      feeBps: safeInt(feeBps, `${path}.feeBps`),
      feeAddress: address(feeAddress, `${path}.feeAddress`),
      maxDuration: safeInt(maxDuration, `${path}.maxDuration`),
      currencies: list(currencies, `${path}.currencies`).map((entry, i) => {
        const [cur, feeMin] = record(entry, `${path}.currencies[${i}]`, 2);
        return {
          currency: currency(cur, `${path}.currencies[${i}].currency`),
          feeMin: int(feeMin, `${path}.currencies[${i}].feeMin`),
        };
      }),
    };
  });
}

/**
 * Build the transaction that launches the protocol Settings instance holding
 * `params`, owned by the paying wallet's key (it may propose and apply
 * changes). Returns the built, UNSIGNED transaction and the deployment to
 * persist; `settingsRefFor(deployment, networkId)` is the `SettingsRef` that
 * parameterises `cofi`.
 */
export async function launchCofiSettings(
  input: SettingsInput & { params: CofiParams; applyDelay?: number },
): Promise<{ built: BuiltTx; deployment: SettingsDeployment }> {
  validateCofiParams(input.params);
  const builder = new TxBuilder({ network: input.network, provider: input.provider });
  const { utxos, changeAddress } = await builder.readPayer(input.wallet);
  const seed = utxos[0];
  if (seed === undefined) throw new Error("No UTxOs found in wallet");

  const authKeyHash = paymentKeyHash(changeAddress);
  const deployment: SettingsDeployment = {
    seedUtxo: { txHash: seed.txHash, outputIndex: seed.outputIndex },
    authKeyHash,
    applyDelay: input.applyDelay ?? 0,
  };
  const script = settingsScriptFor(deployment);
  const networkId = networkConfig(input.network).networkId === 1 ? 1 : 0;
  const current = cofiParamsToData(input.params);
  // The library's default 1.5 ADA does not cover a CofiParams datum. Propose
  // keeps the UTxO's value while it adds the pending value, so size the
  // output for a proposal as large as the current parameters.
  const policyId = resolveScriptHash(script.code, script.version);
  const pending = output({
    address: settingsScriptAddress(script, networkId),
    value: { lovelace: 1n, [policyId + SETTINGS_TOKEN_NAME]: 1n },
    datum: {
      type: "inline",
      data: settingsDatumToData({ current, next: current, nextApply: Number.MAX_SAFE_INTEGER }),
    },
  });
  const { coinsPerUtxoSize } = (await builder.chain()).params;
  const parts = launchParts({
    script,
    seedUtxo: toMeshUtxo(seed),
    datum: { current, next: null, nextApply: null },
    applyAuth: { kind: "key", hash: authKeyHash },
    networkId,
    minUtxoLovelace: minCoin(pending, { coinsPerUtxoSize }),
  });
  const built = await builder.build(parts, { payer: input.wallet });
  return { built, deployment };
}

// ---------------------------------------------------------------------------
// Terms → datum

export type PartyTerms = {
  /** The party's Smart Wallet, as `walletIdentity` gives it. */
  wallet: { policyId: string; nftName: string };
  /** Its share of the invoice, in the currency's smallest unit. */
  amount: bigint;
  /**
   * Bech32 address that gets `amount + fee` back on Refund. Never the Smart
   * Wallet's own address: an output without the wallet NFT there is lost.
   */
  refundTo: string;
};

export type AgreementTerms = {
  /** sha256 of the invoice document, 64 hex chars. */
  invoiceHash: string;
  /** Bech32 address that receives the invoice total on Settle. */
  supplier: string;
  /** ADA, or a currency on the protocol Settings allowlist. */
  currency: Currency;
  /** 2 to 5 parties, distinct wallets. Party 0 absorbs the fee's rounding. */
  parties: PartyTerms[];
  /** POSIX ms. Deposits and Settle are valid strictly before it; Refund from it on. */
  deadline: number;
  /** Bech32 address that gets `base` back on Settle or Refund. Default: the payer's change address. */
  openerRefund?: string;
  /**
   * Lovelace locked with the agreement and returned to `openerRefund`.
   * Default and minimum: the min-UTxO of the agreement once every share is in.
   */
  base?: bigint;
};

function assertNetwork(bech32: string, networkId: number, label: string): void {
  const prefix = networkId === 1 ? "addr1" : "addr_test1";
  if (!bech32.startsWith(prefix)) {
    throw new Error(`${label} must be a ${prefix}… address on this network, got ${bech32}`);
  }
}

/**
 * The datum of a new agreement (spec §4, §5.4.4-5), validated: what the
 * validator checks at Open fails here first, with a clear message. Pure.
 */
export function agreementDatumFor(
  terms: AgreementTerms,
  params: CofiParams,
  ctx: { agreementId: string; openerRefund: string; cofiPolicy: string; networkId: number },
): AgreementDatum {
  const { parties } = terms;
  if (parties.length < MIN_PARTIES || parties.length > MAX_PARTIES) {
    throw new Error(
      `An agreement has ${MIN_PARTIES} to ${MAX_PARTIES} parties, got ${parties.length}`,
    );
  }
  const invoiceHash = terms.invoiceHash.toLowerCase();
  if (!HEX_32.test(invoiceHash)) throw new Error("invoiceHash must be a sha256: 64 hex chars");
  if (!Number.isSafeInteger(terms.deadline)) throw new Error("deadline must be POSIX ms");

  assertCurrency(terms.currency, "currency");
  if (terms.currency.policy === ctx.cofiPolicy) {
    throw new Error("The currency cannot be a cofi agreement token");
  }
  const accepted = params.currencies.find((c) => sameCurrency(c.currency, terms.currency));
  if (accepted === undefined) {
    throw new Error(
      `Currency ${currencyUnit(terms.currency)} is not accepted by the protocol Settings`,
    );
  }

  assertNetwork(terms.supplier, ctx.networkId, "supplier");
  assertNetwork(ctx.openerRefund, ctx.networkId, "openerRefund");
  const seen = new Set<string>();
  parties.forEach((p, i) => {
    const label = `Party ${partyLetter(i)}`;
    if (!HEX_28.test(p.wallet.policyId) || !ASSET_NAME.test(p.wallet.nftName)) {
      throw new Error(`${label}: invalid wallet identity`);
    }
    if (typeof p.amount !== "bigint" || p.amount <= 0n) {
      throw new Error(`${label}: amount must be a positive bigint`);
    }
    const wallet = p.wallet.policyId + p.wallet.nftName;
    if (seen.has(wallet)) throw new Error(`${label}: two parties use the same wallet`);
    seen.add(wallet);
    assertNetwork(p.refundTo, ctx.networkId, `${label} refundTo`);
    const refund = plutusAddressFromBech32(p.refundTo).paymentCredential;
    if (refund.type === "script" && refund.hash === p.wallet.policyId) {
      throw new Error(`${label}: refundTo is the Smart Wallet's address, which would lose the refund`);
    }
  });

  const amounts = parties.map((p) => p.amount);
  const fee = protocolFee(
    amounts.reduce((sum, a) => sum + a, 0n),
    params.feeBps,
    accepted.feeMin,
  );
  const fees = splitFee(fee, amounts);
  return {
    agreementId: ctx.agreementId,
    invoiceHash,
    supplier: plutusAddressFromBech32(terms.supplier),
    currency: terms.currency,
    parties: parties.map((p, i) => ({
      walletPolicy: p.wallet.policyId,
      walletNft: p.wallet.nftName,
      amount: p.amount,
      fee: fees[i]!,
      refundTo: plutusAddressFromBech32(p.refundTo),
      deposited: false,
    })),
    deadline: terms.deadline,
    feeBps: params.feeBps,
    feeMin: accepted.feeMin,
    feeAddress: params.feeAddress,
    openerRefund: plutusAddressFromBech32(ctx.openerRefund),
  };
}

/** What each party deposits: `amount + fee`, in party order. */
export function depositAmounts(datum: Pick<AgreementDatum, "parties">): bigint[] {
  return datum.parties.map((p) => p.amount + p.fee);
}

// ---------------------------------------------------------------------------
// Values

const lovelaceOf = (assets: Asset[]): bigint =>
  BigInt(assets.find((a) => a.unit === "lovelace")?.quantity ?? "0");

const quantityOf = (assets: Asset[], unit: string): bigint =>
  BigInt(assets.find((a) => a.unit === unit)?.quantity ?? "0");

/** A copy of `assets` with `delta` more of `unit`. Throws if it would go negative. */
function addQuantity(assets: Asset[], unit: string, delta: bigint, holder: string): Asset[] {
  const next = quantityOf(assets, unit) + delta;
  if (next < 0n) {
    throw new Error(`${holder} holds ${quantityOf(assets, unit)} ${unit}, ${-delta} needed`);
  }
  const rest = assets.filter((a) => a.unit !== unit);
  return next === 0n && unit !== "lovelace"
    ? rest
    : [...rest, { unit, quantity: next.toString() }];
}

// ---------------------------------------------------------------------------
// Payouts (spec §5.3, §5.8-5.9)

/** A requirement of Settle or Refund: pay `quantity` of `currency` to `address`. */
export type Payment = { address: PlutusAddress; currency: Currency; quantity: bigint };

/**
 * What Settle must pay (spec §5.8.5): the invoice total to the supplier, the
 * fee to the fee address when it is positive, and `base` to the opener.
 * `lovelace` is the agreement UTxO's.
 */
export function settlePayments(datum: AgreementDatum, lovelace: bigint): Payment[] {
  if (!datum.parties.every((p) => p.deposited)) {
    throw new Error(`Agreement ${datum.agreementId} cannot settle: not every party has deposited`);
  }
  const total = datum.parties.reduce((sum, p) => sum + p.amount, 0n);
  const fee = protocolFee(total, datum.feeBps, datum.feeMin);
  const base = datum.currency.policy === "" ? lovelace - total - fee : lovelace;
  if (base < 0n) throw new Error(`Agreement ${datum.agreementId} holds less than total + fee`);
  return [
    { address: datum.supplier, currency: datum.currency, quantity: total },
    ...(fee > 0n ? [{ address: datum.feeAddress, currency: datum.currency, quantity: fee }] : []),
    { address: datum.openerRefund, currency: ADA, quantity: base },
  ];
}

/**
 * What Refund must pay (spec §5.9.4): `amount + fee` back to each party that
 * deposited, and `base` to the opener.
 */
export function refundPayments(datum: AgreementDatum, lovelace: bigint): Payment[] {
  const refunds = datum.parties
    .filter((p) => p.deposited)
    .map((p) => ({ address: p.refundTo, currency: datum.currency, quantity: p.amount + p.fee }));
  const reserved = refunds.reduce((sum, r) => sum + r.quantity, 0n);
  const base = datum.currency.policy === "" ? lovelace - reserved : lovelace;
  if (base < 0n) throw new Error(`Agreement ${datum.agreementId} holds less than its deposits`);
  return [...refunds, { address: datum.openerRefund, currency: ADA, quantity: base }];
}

/**
 * One output per address, tagged with `InlineDatum(agreementId)`, holding the
 * sum of that address's payments: the validator adds requirements up per
 * address and currency (spec §5.3), so one output covers roles that share an
 * address. An output below the ledger's min-UTxO is topped up with lovelace
 * from the payer, which the validator allows (it checks paid >= required).
 */
export function payoutOutputs(
  payments: Payment[],
  agreementId: string,
  networkId: number,
  coinsPerUtxoSize: number,
): OutputPart[] {
  const byAddress = new Map<string, Map<string, bigint>>();
  for (const p of payments) {
    if (p.quantity < 0n) throw new Error("A payment cannot be negative");
    if (p.quantity === 0n) continue;
    const key = addressToBech32(p.address, networkId);
    const value = byAddress.get(key) ?? new Map<string, bigint>();
    const unit = currencyUnit(p.currency);
    value.set(unit, (value.get(unit) ?? 0n) + p.quantity);
    byAddress.set(key, value);
  }
  const datum = { type: "inline", data: agreementId } as const;
  return [...byAddress].map(([addr, value]) => {
    const tokens: Record<string, bigint> = {};
    for (const [unit, quantity] of value) if (unit !== "lovelace") tokens[unit] = quantity;
    const lovelace = value.get("lovelace");
    if (lovelace === undefined) return output({ address: addr, value: tokens, datum, label: "payout" });
    // minCoin does not count the part's own lovelace: any placeholder will do.
    const min = minCoin(output({ address: addr, value: { ...tokens, lovelace: 1n }, datum }), {
      coinsPerUtxoSize,
    });
    return output({
      address: addr,
      value: { ...tokens, lovelace: lovelace > min ? lovelace : min },
      datum,
      label: "payout",
    });
  });
}

// ---------------------------------------------------------------------------
// Deposit (spec §5.7, §9.1)

/** A party's Smart Wallet, ready to pay a deposit. */
export type DepositWallet = {
  wallet: OrgWallet;
  /**
   * Key hashes of the wallet members who will sign: at least its threshold.
   * They go into `required_signers` before the scripts are evaluated, and then
   * each member signs the built body without changing it.
   */
  signers: string[];
  /** The wallet's delegated spender scripts, when its datum lists any. */
  spenderScripts?: PlutusScript[];
};

/** Reject signers that cannot meet the wallet's M-of-N rule. */
export function assertSigners(signers: string[], config: WalletConfig): void {
  if (new Set(signers).size !== signers.length) throw new Error("Signers must be distinct");
  for (const signer of signers) {
    if (!config.members.includes(signer)) {
      throw new Error(`${signer} is not a member of the wallet`);
    }
  }
  if (signers.length < config.threshold) {
    throw new Error(
      `The wallet needs ${config.threshold} member signatures, got ${signers.length}`,
    );
  }
}

function flattenParts(entry: PartEntry): TxPart[] {
  if (Array.isArray(entry)) return (entry as readonly PartEntry[]).flatMap(flattenParts);
  return entry ? [entry as TxPart] : [];
}

export type DepositPartsInput = {
  cofi: { address: string; script: PlutusScriptInput };
  agreement: Agreement;
  partyIx: number;
  wallet: {
    script: PlutusScript;
    /** The wallet's datum as it is on chain (`OrgWallet.fetch`), kept in its continuation. */
    datum: WalletDatum;
    walletUtxo: UTxO;
    /** The wallet's Settings UTxO (its `WalletConfig`), read as a reference input. */
    settingsUtxo: UTxO;
    signers: string[];
    spenderScripts?: PlutusScript[];
  };
  /** POSIX ms; at most the deadline. */
  validUntil: number;
  coinsPerUtxoSize: number;
};

/**
 * The parts of a Deposit: the Smart Wallet's `Spend` (from
 * `walletSpendParts`) and the agreement's `Deposit`, in one transaction. The
 * wallet's payout IS the agreement continuation: `walletSpendParts` makes a
 * payout output with no datum, which is replaced by the continuation with the
 * updated datum (cofi allows one output at its address). The wallet loses
 * exactly `amount + fee` of the currency; the payer covers the network fee and
 * the collateral (spec §5.7: otherwise an ADA wallet would lose more).
 */
export function depositParts(p: DepositPartsInput): TxPart[] {
  const { datum, utxo } = p.agreement;
  const party = datum.parties[p.partyIx];
  if (party === undefined) throw new Error(`Agreement has no party ${p.partyIx}`);
  const amount = party.amount + party.fee;
  const unit = currencyUnit(datum.currency);
  const { walletUtxo } = p.wallet;

  const walletChange = addQuantity(walletUtxo.output.amount, unit, -amount, "The Smart Wallet");
  const walletDatum = { type: "inline", data: walletDatumToData(p.wallet.datum) } as const;
  if (unit === "lovelace") {
    const min = minCoin(
      output({ address: walletUtxo.output.address, value: walletChange, datum: walletDatum }),
      { coinsPerUtxoSize: p.coinsPerUtxoSize },
    );
    if (lovelaceOf(walletChange) < min) {
      throw new Error(`The Smart Wallet would keep less than its min-UTxO (${min} lovelace)`);
    }
  }

  const continuation = addQuantity(utxo.output.amount, unit, amount, "The agreement");
  const updated: AgreementDatum = {
    ...datum,
    parties: datum.parties.map((q, i) => (i === p.partyIx ? { ...q, deposited: true } : q)),
  };

  const walletParts = flattenParts(
    walletSpendParts({
      script: p.wallet.script,
      walletUtxo,
      settingsUtxo: p.wallet.settingsUtxo,
      datum: p.wallet.datum,
      payoutAddress: p.cofi.address,
      payoutAmount: continuation,
      changeAmount: walletChange,
      signers: p.wallet.signers,
      spenderScripts: p.wallet.spenderScripts,
      validUntil: p.validUntil,
    }),
  );
  const payouts = walletParts.filter(
    (part) => part.kind === "output" && part.output.address === p.cofi.address,
  );
  if (payouts.length !== 1) {
    throw new Error("walletSpendParts no longer makes exactly one payout output");
  }
  return [
    ...walletParts.filter((part) => part !== payouts[0]),
    spend.plutus({
      utxo,
      script: p.cofi.script,
      redeemer: { data: depositRedeemer(p.partyIx) },
      label: "agreement",
    }),
    output({
      address: p.cofi.address,
      value: continuation,
      datum: { type: "inline", data: agreementDatumToData(updated) },
      label: "agreement",
    }),
  ];
}

// ---------------------------------------------------------------------------
// The contract

export type CofiContractInput = {
  /** Reads chain state and submits. Give a MeshWallet the same object. */
  provider: ContractProvider;
  /** "preview", "preprod", "mainnet", or a devnet's `customNetwork(...)`. */
  network: NetworkInput;
  /**
   * Pays the network fee and the collateral and gets the change: the opener,
   * an organization's operational wallet for a deposit, or the keeper. A
   * MeshWallet, a CIP-30 wallet, or an address (build only).
   */
  wallet: Payer;
  /** The protocol Settings instance (`launchCofiSettings`); it parameterises `cofi`. */
  settings: SettingsRef;
  /**
   * A UTxO holding the `cofi` script as a reference script, once one is
   * deployed (preprod). Without it, each transaction attaches the script.
   */
  referenceScript?: UTxO;
  /** How long a transaction stays valid, capped by the deadline. Default `TX_TTL_MS`. */
  ttlMs?: number;
};

/** An agreement opened by `openAgreement`. */
export type OpenedAgreement = {
  built: BuiltTx;
  agreementId: string;
  /** cofi policy id + agreement id. */
  unit: string;
  datum: AgreementDatum;
  /** Lovelace locked with the agreement, returned to the opener. */
  base: bigint;
};

export class CofiContract {
  readonly script: CofiScript;
  readonly networkId: 0 | 1;
  private readonly provider: ContractProvider;
  private readonly wallet: Payer;
  private readonly settings: SettingsRef;
  private readonly source: PlutusScriptInput;
  private readonly ttlMs: number;
  private readonly builder: TxBuilder;

  constructor(input: CofiContractInput) {
    this.provider = input.provider;
    this.wallet = input.wallet;
    this.settings = input.settings;
    this.networkId = networkConfig(input.network).networkId === 1 ? 1 : 0;
    this.script = cofiScript(input.settings, this.networkId);
    this.ttlMs = input.ttlMs ?? TX_TTL_MS;
    this.builder = new TxBuilder({ network: input.network, provider: input.provider });

    const ref = input.referenceScript;
    if (ref !== undefined) {
      const hash = ref.output.scriptHash;
      if (hash !== undefined && hash !== this.script.policyId) {
        throw new Error(`The reference script UTxO holds ${hash}, not cofi ${this.script.policyId}`);
      }
      this.source = { reference: ref };
    } else {
      this.source = { code: this.script.code, version: LANGUAGE_VERSION };
    }
  }

  /** The protocol Settings UTxO and its active parameters. */
  async fetchParams(): Promise<{ utxo: UTxO; params: CofiParams }> {
    const utxo = await findSettingsUtxo(this.provider, this.settings);
    if (utxo === undefined) {
      throw new Error(
        `Protocol Settings UTxO not found at ${this.settings.address}. ` +
          "Launch it first (launchCofiSettings).",
      );
    }
    return { utxo, params: decodeCofiSettings(utxo.output.plutusData!) };
  }

  /** Every live agreement (see ./agreements.ts). */
  listAgreements(): Promise<Agreement[]> {
    return listAgreements(this.provider, this.script);
  }

  /** The live agreement holding token `agreementId`. */
  async fetchAgreement(agreementId: string): Promise<Agreement> {
    const unit = this.script.policyId + agreementId.toLowerCase();
    const found = (await this.provider.fetchAddressUTxOs(this.script.address, unit))
      .map((u) => agreementFromUtxo(u, this.script.policyId))
      .filter((a): a is Agreement => a?.unit === unit);
    if (found.length !== 1) {
      throw new Error(`Agreement ${agreementId} is not live at ${this.script.address}`);
    }
    return found[0]!;
  }

  private time(now?: number): Promise<number> {
    return now === undefined ? chainTime(this.provider) : Promise.resolve(now);
  }

  /**
   * The validity upper bound for Deposit and Settle: strictly before the
   * deadline (spec §5.3). Mesh turns `until` into the slot that contains it,
   * whose start is <= until, as an exclusive bound, so `until = deadline` is
   * still strictly before it.
   */
  private until(deadline: number, now: number, agreementId: string): number {
    if (now >= deadline) {
      throw new Error(
        `Agreement ${agreementId} expired at ${new Date(deadline).toISOString()}: only Refund is possible`,
      );
    }
    return Math.min(now + this.ttlMs, deadline);
  }

  private agreementOutput(datum: AgreementDatum, lovelace: bigint, reserved: bigint): OutputPart {
    const tokens: Record<string, bigint> = {
      [this.script.policyId + datum.agreementId]: 1n,
    };
    const unit = currencyUnit(datum.currency);
    if (unit !== "lovelace" && reserved > 0n) tokens[unit] = reserved;
    return output({
      address: this.script.address,
      value: { ...tokens, lovelace: unit === "lovelace" ? lovelace + reserved : lovelace },
      datum: { type: "inline", data: agreementDatumToData(datum) },
      label: "agreement",
    });
  }

  /**
   * Build the transaction that opens an agreement (spec §5.4): it spends one
   * of the payer's UTxOs as the seed, mints the agreement token, reads the
   * protocol Settings as a reference input and locks `base` with the datum.
   * The fee and its split come from the Settings, as the validator requires.
   * `now` (POSIX ms, default: the chain's) starts the validity range, and the
   * deadline may be at most `maxDuration` after it.
   */
  async openAgreement(terms: AgreementTerms, now?: number): Promise<OpenedAgreement> {
    const time = await this.time(now);
    if (terms.deadline <= time) throw new Error("The deadline must be in the future");
    const { utxo: settingsUtxo, params } = await this.fetchParams();
    if (terms.deadline > time + params.maxDuration) {
      throw new Error(
        `The deadline is more than maxDuration (${params.maxDuration} ms) after the opening`,
      );
    }

    const { utxos, changeAddress } = await this.builder.readPayer(this.wallet);
    const seed = utxos[0];
    if (seed === undefined) throw new Error("No UTxOs found in wallet");
    const agreementId = agreementIdOf(seed);
    const datum = agreementDatumFor(terms, params, {
      agreementId,
      openerRefund: terms.openerRefund ?? changeAddress,
      cofiPolicy: this.script.policyId,
      networkId: this.networkId,
    });

    // `base` must already cover the min-UTxO once every share is in (spec
    // §5.4): a deposit never adds lovelace to a token agreement.
    const { coinsPerUtxoSize } = (await this.builder.chain()).params;
    const filled = { ...datum, parties: datum.parties.map((p) => ({ ...p, deposited: true })) };
    const reserved = depositAmounts(datum).reduce((sum, d) => sum + d, 0n);
    const min = [this.agreementOutput(datum, 1n, 0n), this.agreementOutput(filled, 1n, reserved)]
      .map((part) => minCoin(part, { coinsPerUtxoSize }))
      .reduce((a, b) => (a > b ? a : b));
    const base = terms.base ?? min;
    if (base < min) throw new Error(`base must be at least ${min} lovelace`);

    const built = await this.builder.build(
      [
        spend.pubKey({ utxo: seed, label: "seed" }),
        mint.plutus({
          script: this.source,
          redeemer: { data: openRedeemer(seed) },
          assets: { [agreementId]: 1n },
          label: "open",
        }),
        referenceInput({ utxo: settingsUtxo, label: "settings" }),
        this.agreementOutput(datum, base, 0n),
        validity({ from: time, until: Math.min(time + this.ttlMs, terms.deadline) }),
      ],
      { payer: this.wallet },
    );
    return { built, agreementId, unit: this.script.policyId + agreementId, datum, base };
  }

  /**
   * Build the transaction in which party `partyIx` deposits `amount + fee`
   * from its Smart Wallet (spec §5.7). The payer of this contract (the
   * organization's operational wallet) pays the network fee and the
   * collateral. Sign the result with the payer and with every member in
   * `signers`; none of them may change the body.
   */
  async deposit(
    agreementId: string,
    partyIx: number,
    depositor: DepositWallet,
    now?: number,
  ): Promise<BuiltTx> {
    const agreement = await this.fetchAgreement(agreementId);
    const { datum } = agreement;
    const party = Number.isInteger(partyIx) ? datum.parties[partyIx] : undefined;
    if (party === undefined) {
      throw new Error(`Agreement ${agreementId} has no party ${partyIx}`);
    }
    const label = `Party ${partyLetter(partyIx)}`;
    if (party.deposited) throw new Error(`${label} has already deposited`);
    const { identity } = depositor.wallet;
    if (party.walletPolicy !== identity.policyId || party.walletNft !== identity.nftName) {
      throw new Error(`${label} pays from wallet ${party.walletPolicy}.${party.walletNft}`);
    }
    const until = this.until(datum.deadline, await this.time(now), agreementId);

    const { walletUtxo, datum: walletDatum, settingsUtxo, config } = await depositor.wallet.fetch();
    assertSigners(depositor.signers, config);
    const { coinsPerUtxoSize } = (await this.builder.chain()).params;
    const parts = depositParts({
      cofi: { address: this.script.address, script: this.source },
      agreement,
      partyIx,
      wallet: {
        script: depositor.wallet.script,
        datum: walletDatum,
        walletUtxo,
        settingsUtxo,
        signers: depositor.signers,
        spenderScripts: depositor.spenderScripts,
      },
      validUntil: until,
      coinsPerUtxoSize,
    });
    return this.builder.build(parts, { payer: this.wallet });
  }

  private closeParts(agreement: Agreement, redeemer: Data): PartEntry[] {
    return [
      spend.plutus({
        utxo: agreement.utxo,
        script: this.source,
        redeemer: { data: redeemer },
        label: "agreement",
      }),
      mint.plutus({
        script: this.source,
        redeemer: { data: CLOSE },
        assets: { [agreement.datum.agreementId]: -1n },
        label: "close",
      }),
    ];
  }

  /**
   * Build the transaction that pays the supplier (spec §5.8): every share is
   * in and the deadline has not passed. It burns the token and pays the
   * supplier, the fee address and the opener, each output tagged with the
   * agreement id. Anyone may submit it: the payer is the keeper.
   */
  async settle(agreementId: string, now?: number): Promise<BuiltTx> {
    const agreement = await this.fetchAgreement(agreementId);
    const until = this.until(agreement.datum.deadline, await this.time(now), agreementId);
    const payments = settlePayments(agreement.datum, lovelaceOf(agreement.utxo.output.amount));
    const { coinsPerUtxoSize } = (await this.builder.chain()).params;
    return this.builder.build(
      [
        this.closeParts(agreement, SETTLE),
        payoutOutputs(payments, agreement.datum.agreementId, this.networkId, coinsPerUtxoSize),
        validity({ until }),
      ],
      { payer: this.wallet },
    );
  }

  /**
   * Build the transaction that returns every deposited share and `base` once
   * the deadline has passed (spec §5.9). Its validity starts at the deadline:
   * Mesh turns `from` into the first slot starting at or after it. Anyone may
   * submit it: the payer is the keeper.
   */
  async refund(agreementId: string, now?: number): Promise<BuiltTx> {
    const agreement = await this.fetchAgreement(agreementId);
    const { deadline } = agreement.datum;
    if ((await this.time(now)) < deadline) {
      throw new Error(
        `Agreement ${agreementId} can be refunded from ${new Date(deadline).toISOString()}`,
      );
    }
    const payments = refundPayments(agreement.datum, lovelaceOf(agreement.utxo.output.amount));
    const { coinsPerUtxoSize } = (await this.builder.chain()).params;
    return this.builder.build(
      [
        this.closeParts(agreement, REFUND),
        payoutOutputs(payments, agreement.datum.agreementId, this.networkId, coinsPerUtxoSize),
        validity({ from: deadline }),
      ],
      { payer: this.wallet },
    );
  }
}
