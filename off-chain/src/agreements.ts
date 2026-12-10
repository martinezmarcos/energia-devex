import {
  applyParamsToScript,
  type Asset,
  deserializeDatum,
  type IFetcher,
  pubKeyAddress,
  resolvePlutusScriptAddress,
  resolveScriptHash,
  scriptAddress,
  serializeAddressObj,
  type UTxO,
} from "@meshsdk/core";

import { bundledBlueprint } from "./blueprint.generated.js";
import { type Blueprint, findValidator, LANGUAGE_VERSION } from "./contract.js";

// Read side of the co-financing protocol `cofi` (spec/cofi.md): list the live
// agreements, decode their datum, derive their state and the actions it
// allows, and rebuild an agreement's history for receipts. Like ./contract.ts,
// this module has no Node-only dependencies, so a frontend can import it.
//
// The chain is read through a Mesh `IFetcher`, so any provider works
// (Blockfrost, Koios, Yaci Store); which one is chosen from the environment in
// ./node.ts. IFetcher has no query for "the transactions that moved a token",
// which the history needs; an `AssetTxSource` supplies it, built with
// `blockfrostAssetTxs` (Blockfrost and Yaci Store) or `koiosAssetTxs`.

/** The protocol Settings NFT that parameterises `cofi` (spec §5.1). */
export type CofiSettingsRef = {
  policyId: string;
  tokenName: string;
};

/**
 * The parameterised `cofi` multivalidator. Its hash is both the policy of
 * every agreement token and the payment credential of every agreement UTxO.
 */
export type CofiScript = {
  code: string;
  policyId: string;
  /** `Address { Script(policyId), None }`: no stake credential (spec §3). */
  address: string;
};

/**
 * Derive the `cofi` script bound to a protocol Settings instance. Pure: no
 * wallet or network access. `networkId` is 0 for testnets and devnets, 1 for
 * mainnet.
 */
export function cofiScript(
  settings: CofiSettingsRef,
  networkId: number,
  blueprint: Blueprint | null = bundledBlueprint,
): CofiScript {
  if (blueprint === null) {
    throw new Error(
      "No blueprint was bundled into this build. Build the on-chain component " +
        "(its `just build` writes ../blueprint/plutus.json), then run the " +
        "off-chain `just build`.",
    );
  }
  const code = applyParamsToScript(findValidator(blueprint, "cofi.spend"), [
    settings.policyId,
    settings.tokenName,
  ]);
  return {
    code,
    policyId: resolveScriptHash(code, LANGUAGE_VERSION),
    address: resolvePlutusScriptAddress({ code, version: LANGUAGE_VERSION }, networkId),
  };
}

// ---------------------------------------------------------------------------
// Datum
//
// The decoded types mirror `cofi/types` in the blueprint field by field, in the
// same order, with the field titles in camelCase. agreements.test.ts checks
// them against the bundled blueprint, so a change to the on-chain types fails
// the off-chain tests until this decoder follows it. Byte strings are lowercase
// hex. Amounts are bigint, because a token's smallest unit can exceed 2^53.

export type Credential = { type: "key" | "script"; hash: string };

export type StakeCredential =
  | { type: "inline"; credential: Credential }
  | { type: "pointer"; slotNumber: bigint; transactionIndex: bigint; certificateIndex: bigint };

/** A Plutus `Address`, as it sits in the datum. See `addressToBech32`. */
export type PlutusAddress = {
  paymentCredential: Credential;
  stakeCredential: StakeCredential | null;
};

/** The agreement's asset. ADA is `{ policy: "", name: "" }`. */
export type Currency = { policy: string; name: string };

export type Party = {
  /** Smart Wallet script hash, which is also its NFT policy. */
  walletPolicy: string;
  walletNft: string;
  amount: bigint;
  fee: bigint;
  refundTo: PlutusAddress;
  deposited: boolean;
};

export type AgreementDatum = {
  /** The agreement token's asset name (hex). */
  agreementId: string;
  /** sha256 of the invoice document (hex). */
  invoiceHash: string;
  supplier: PlutusAddress;
  currency: Currency;
  parties: Party[];
  /** POSIX milliseconds. */
  deadline: number;
  feeBps: number;
  feeMin: bigint;
  feeAddress: PlutusAddress;
  openerRefund: PlutusAddress;
};

type PlutusJson = {
  constructor?: number | bigint;
  fields?: PlutusJson[];
  int?: number | bigint;
  bytes?: string;
  list?: PlutusJson[];
};

function invalid(path: string, expected: string): never {
  throw new Error(`Not an AgreementDatum: ${path} is not ${expected}`);
}

/**
 * A constructor's index and fields. Every JS object inherits a `constructor`
 * property, so check its type, not its presence.
 */
function constr(value: PlutusJson | undefined, path: string) {
  const index = value?.constructor;
  if ((typeof index !== "number" && typeof index !== "bigint") || !Array.isArray(value?.fields)) {
    invalid(path, "a constructor");
  }
  return { index: Number(index), fields: value.fields };
}

function record(value: PlutusJson | undefined, path: string, arity: number): PlutusJson[] {
  const { index, fields } = constr(value, path);
  if (index !== 0 || fields.length !== arity) invalid(path, `a record of ${arity} fields`);
  return fields;
}

function bytes(value: PlutusJson | undefined, path: string): string {
  if (typeof value?.bytes !== "string") invalid(path, "a byte string");
  return value.bytes.toLowerCase();
}

function int(value: PlutusJson | undefined, path: string): bigint {
  const n = value?.int;
  if (typeof n !== "number" && typeof n !== "bigint") invalid(path, "an integer");
  return BigInt(n);
}

function safeInt(value: PlutusJson | undefined, path: string): number {
  const n = int(value, path);
  if (n > BigInt(Number.MAX_SAFE_INTEGER) || n < BigInt(Number.MIN_SAFE_INTEGER)) {
    invalid(path, "a safe integer");
  }
  return Number(n);
}

/** `False` is `Constr 0 []`, `True` is `Constr 1 []`. */
function bool(value: PlutusJson | undefined, path: string): boolean {
  const { index, fields } = constr(value, path);
  if (index > 1 || fields.length !== 0) invalid(path, "a Bool");
  return index === 1;
}

function credential(value: PlutusJson | undefined, path: string): Credential {
  const { index, fields } = constr(value, path);
  if (index > 1 || fields.length !== 1) invalid(path, "a Credential");
  return { type: index === 0 ? "key" : "script", hash: bytes(fields[0], `${path}.hash`) };
}

function stakeCredential(value: PlutusJson | undefined, path: string): StakeCredential | null {
  // Option: `Some(x)` is `Constr 0 [x]`, `None` is `Constr 1 []`.
  const option = constr(value, path);
  if (option.index === 1 && option.fields.length === 0) return null;
  if (option.index !== 0 || option.fields.length !== 1) invalid(path, "an Option");
  const { index, fields } = constr(option.fields[0], path);
  if (index === 0 && fields.length === 1) {
    return { type: "inline", credential: credential(fields[0], `${path}.credential`) };
  }
  if (index === 1 && fields.length === 3) {
    return {
      type: "pointer",
      slotNumber: int(fields[0], `${path}.slotNumber`),
      transactionIndex: int(fields[1], `${path}.transactionIndex`),
      certificateIndex: int(fields[2], `${path}.certificateIndex`),
    };
  }
  return invalid(path, "a StakeCredential");
}

function address(value: PlutusJson | undefined, path: string): PlutusAddress {
  const [payment, stake] = record(value, path, 2);
  return {
    paymentCredential: credential(payment, `${path}.paymentCredential`),
    stakeCredential: stakeCredential(stake, `${path}.stakeCredential`),
  };
}

function currency(value: PlutusJson | undefined, path: string): Currency {
  const [policy, name] = record(value, path, 2);
  return { policy: bytes(policy, `${path}.policy`), name: bytes(name, `${path}.name`) };
}

function party(value: PlutusJson | undefined, path: string): Party {
  const [walletPolicy, walletNft, amount, fee, refundTo, deposited] = record(value, path, 6);
  return {
    walletPolicy: bytes(walletPolicy, `${path}.walletPolicy`),
    walletNft: bytes(walletNft, `${path}.walletNft`),
    amount: int(amount, `${path}.amount`),
    fee: int(fee, `${path}.fee`),
    refundTo: address(refundTo, `${path}.refundTo`),
    deposited: bool(deposited, `${path}.deposited`),
  };
}

/** Decode the agreement UTxO's inline datum (CBOR hex). Throws if it does not fit. */
export function decodeAgreementDatum(datumCbor: string): AgreementDatum {
  const json = deserializeDatum<PlutusJson>(datumCbor);
  const [
    agreementId,
    invoiceHash,
    supplier,
    cur,
    parties,
    deadline,
    feeBps,
    feeMin,
    feeAddress,
    openerRefund,
  ] = record(json, "datum", 10);
  if (!Array.isArray(parties?.list)) invalid("datum.parties", "a list");
  return {
    agreementId: bytes(agreementId, "datum.agreementId"),
    invoiceHash: bytes(invoiceHash, "datum.invoiceHash"),
    supplier: address(supplier, "datum.supplier"),
    currency: currency(cur, "datum.currency"),
    parties: parties.list.map((p, i) => party(p, `datum.parties[${i}]`)),
    deadline: safeInt(deadline, "datum.deadline"),
    feeBps: safeInt(feeBps, "datum.feeBps"),
    feeMin: int(feeMin, "datum.feeMin"),
    feeAddress: address(feeAddress, "datum.feeAddress"),
    openerRefund: address(openerRefund, "datum.openerRefund"),
  };
}

/**
 * The bech32 form of an address from the datum, to show it or to compare it
 * with the addresses a provider returns. Pointer addresses have none here.
 */
export function addressToBech32(addr: PlutusAddress, networkId: number): string {
  const { paymentCredential: payment, stakeCredential: stake } = addr;
  if (stake?.type === "pointer") throw new Error("Pointer addresses are not supported");
  const stakeHash = stake?.credential.hash;
  const stakeIsScript = stake?.credential.type === "script";
  const obj =
    payment.type === "key"
      ? pubKeyAddress(payment.hash, stakeHash, stakeIsScript)
      : scriptAddress(payment.hash, stakeHash, stakeIsScript);
  return serializeAddressObj(obj, networkId);
}

// ---------------------------------------------------------------------------
// State

/**
 * Spec §6: Open (nobody deposited), Partial (some did), Ready (everyone did).
 * Expired is a live agreement whose deadline has passed, whatever its flags:
 * from then on only Refund is possible.
 */
export type AgreementState = "open" | "partial" | "ready" | "expired";

export type AgreementAction =
  | { kind: "deposit"; partyIx: number }
  | { kind: "settle" }
  | { kind: "refund" };

export type AgreementStatus = {
  state: AgreementState;
  /** How many parties have deposited. */
  deposited: number;
  /** What a transaction submitted at `now` may do. */
  actions: AgreementAction[];
};

/**
 * The state of an agreement at `now` (POSIX ms) and the actions it allows.
 * Pure. The deadline splits time cleanly (spec §5.3, §6): Deposit and Settle
 * need a validity range strictly before it, so `now < deadline`; Refund needs
 * one that starts at or after it, so `now >= deadline`.
 */
export function agreementStatus(
  datum: Pick<AgreementDatum, "parties" | "deadline">,
  now: number,
): AgreementStatus {
  const deposited = datum.parties.filter((p) => p.deposited).length;
  if (now >= datum.deadline) {
    return { state: "expired", deposited, actions: [{ kind: "refund" }] };
  }
  if (deposited === datum.parties.length) {
    return { state: "ready", deposited, actions: [{ kind: "settle" }] };
  }
  return {
    state: deposited === 0 ? "open" : "partial",
    deposited,
    actions: datum.parties.flatMap((p, partyIx): AgreementAction[] =>
      p.deposited ? [] : [{ kind: "deposit", partyIx }],
    ),
  };
}

/** The labels the frontend shows for each state. */
export const STATE_LABELS: Record<AgreementState, string> = {
  open: "Abierto",
  partial: "Parcial",
  ready: "Listo",
  expired: "Vencido",
};

/** Parties are shown as A, B, C… in datum order. */
export function partyLetter(partyIx: number): string {
  return String.fromCharCode(65 + partyIx);
}

/** The label of an action's button: "Reservar A", "Liquidar", "Devolver". */
export function actionLabel(action: AgreementAction): string {
  switch (action.kind) {
    case "deposit":
      return `Reservar ${partyLetter(action.partyIx)}`;
    case "settle":
      return "Liquidar";
    case "refund":
      return "Devolver";
  }
}

// ---------------------------------------------------------------------------
// Listing

/** A live agreement: its UTxO, its token unit and its decoded datum. */
export type Agreement = {
  utxo: UTxO;
  /** policyId + agreementId. */
  unit: string;
  datum: AgreementDatum;
};

/**
 * The agreement in a UTxO, or null if it holds none: it must carry exactly one
 * token of `policyId`, with quantity 1, and an inline datum that decodes and
 * names that token. Anything else at the cofi address is a stray UTxO, which
 * the protocol ignores (spec §8.3).
 */
export function agreementFromUtxo(utxo: UTxO, policyId: string): Agreement | null {
  const tokens = utxo.output.amount.filter(
    (a) => a.unit !== "lovelace" && a.unit.startsWith(policyId),
  );
  const token = tokens[0];
  if (tokens.length !== 1 || token === undefined || BigInt(token.quantity) !== 1n) return null;
  if (!utxo.output.plutusData) return null;
  let datum: AgreementDatum;
  try {
    datum = decodeAgreementDatum(utxo.output.plutusData);
  } catch {
    return null;
  }
  if (policyId + datum.agreementId !== token.unit) return null;
  return { utxo, unit: token.unit, datum };
}

/** Every live agreement at the cofi address, with its datum decoded. */
export async function listAgreements(
  fetcher: Pick<IFetcher, "fetchAddressUTxOs">,
  cofi: Pick<CofiScript, "policyId" | "address">,
): Promise<Agreement[]> {
  const utxos = await fetcher.fetchAddressUTxOs(cofi.address);
  return utxos.flatMap((utxo) => {
    const agreement = agreementFromUtxo(utxo, cofi.policyId);
    return agreement === null ? [] : [agreement];
  });
}

// ---------------------------------------------------------------------------
// History

/** A transaction that moved a token, as an indexer reports it. */
export type AssetTx = {
  txHash: string;
  blockHeight: number;
  /** POSIX milliseconds. */
  blockTime: number;
};

/** Every transaction that minted, moved or burned `unit`, in any order. */
export type AssetTxSource = (unit: string) => Promise<AssetTx[]>;

function assetTx(row: unknown, source: string): AssetTx {
  const r = row as { tx_hash?: unknown; block_height?: unknown; block_time?: unknown };
  const blockHeight = Number(r.block_height);
  const blockTime = Number(r.block_time);
  if (typeof r.tx_hash !== "string" || !Number.isFinite(blockHeight) || !Number.isFinite(blockTime)) {
    throw new Error(`Unexpected ${source} asset transaction: ${JSON.stringify(row)}`);
  }
  // Indexers report block time in seconds.
  return { txHash: r.tx_hash, blockHeight, blockTime: blockTime * 1000 };
}

/**
 * Asset transactions from a Blockfrost-compatible API: Blockfrost itself
 * (Demeter) and Yaci Store, through the provider's `get`.
 */
export function blockfrostAssetTxs(fetcher: Pick<IFetcher, "get">, pageSize = 100): AssetTxSource {
  return async (unit) => {
    const txs: AssetTx[] = [];
    for (let page = 1; ; page++) {
      const rows: unknown = await fetcher.get(
        `assets/${unit}/transactions?count=${pageSize}&page=${page}&order=asc`,
      );
      if (!Array.isArray(rows)) throw new Error(`Unexpected asset transactions page: ${JSON.stringify(rows)}`);
      txs.push(...rows.map((row) => assetTx(row, "Blockfrost")));
      if (rows.length < pageSize) return txs;
    }
  };
}

/**
 * Asset transactions from Koios (`asset_txs`), through the provider's `get`.
 * One page is enough: Koios returns up to 1000 rows, and an agreement moves
 * its token at most `max_parties + 2` times.
 */
export function koiosAssetTxs(fetcher: Pick<IFetcher, "get">): AssetTxSource {
  return async (unit) => {
    const policy = unit.slice(0, 56);
    const name = unit.slice(56);
    const rows: unknown = await fetcher.get(
      `asset_txs?_asset_policy=${policy}&_asset_name=${name}&_history=true`,
    );
    if (!Array.isArray(rows)) throw new Error(`Unexpected asset_txs answer: ${JSON.stringify(rows)}`);
    return rows.map((row) => assetTx(row, "Koios"));
  };
}

/** An output tagged with the agreement id: a payout of Settle or Refund. */
export type Payout = {
  outputIndex: number;
  address: string;
  amount: Asset[];
};

export type AgreementEvent =
  | (AssetTx & { kind: "open"; datum: AgreementDatum })
  | (AssetTx & { kind: "deposit"; partyIx: number; datum: AgreementDatum })
  | (AssetTx & { kind: "settle" | "refund"; payouts: Payout[] });

export type AgreementHistory = {
  agreementId: string;
  unit: string;
  /** The latest datum: the current one, or the last before the token burned. */
  terms: AgreementDatum;
  /** Oldest first: open, the deposits, then settle or refund. */
  events: AgreementEvent[];
  /** "paid" after Settle, "refunded" after Refund (the receipts), else "live". */
  outcome: "live" | "paid" | "refunded";
};

export type HistorySource = Pick<IFetcher, "fetchUTxOs"> & { assetTxs: AssetTxSource };

/** Whether an output carries `InlineDatum(agreementId)`, the payout tag (spec §5.3). */
function isTagged(utxo: UTxO, agreementId: string): boolean {
  if (!utxo.output.plutusData) return false;
  try {
    return deserializeDatum<PlutusJson>(utxo.output.plutusData).bytes?.toLowerCase() === agreementId;
  } catch {
    return false;
  }
}

/**
 * Rebuild an agreement's history from the transactions of its token. Each
 * transaction is fetched once for its outputs:
 * - an output still holding the token is the agreement after Open or a
 *   Deposit; the deposit's party is the one flag that flipped;
 * - the transaction with no such output burned the token. It is Settle if its
 *   block is strictly before the deadline and Refund otherwise, which is what
 *   the validity ranges force (spec §5.8, §5.9). Its payouts are the outputs
 *   tagged with the agreement id: the receipts of "paid" and "refunded".
 */
export async function agreementHistory(
  source: HistorySource,
  policyId: string,
  agreementId: string,
): Promise<AgreementHistory> {
  const id = agreementId.toLowerCase();
  const unit = policyId + id;
  const txs = await source.assetTxs(unit);
  const steps = await Promise.all(
    txs.map(async (tx) => {
      const outputs = await source.fetchUTxOs(tx.txHash);
      const agreement =
        outputs.map((u) => agreementFromUtxo(u, policyId)).find((a) => a?.unit === unit) ?? null;
      return { tx, outputs, datum: agreement?.datum ?? null };
    }),
  );

  const closes = steps.filter((s) => s.datum === null);
  const live = steps.flatMap((s) => (s.datum === null ? [] : [{ tx: s.tx, datum: s.datum }]));
  if (closes.length > 1) throw new Error(`Agreement ${id} was burned more than once`);

  // The state only moves forward (spec §6): each Deposit sets one more flag,
  // so ordering by the number of flags set orders the steps, even two in one
  // block.
  const flags = (d: AgreementDatum) => d.parties.filter((p) => p.deposited).length;
  live.sort((a, b) => flags(a.datum) - flags(b.datum));
  live.forEach((step, i) => {
    if (flags(step.datum) !== i) {
      throw new Error(`Incomplete history for agreement ${id}: no transaction with ${i} deposits`);
    }
  });

  const [first, ...deposits] = live;
  if (first === undefined) throw new Error(`No open transaction found for agreement ${id}`);
  const events: AgreementEvent[] = [{ ...first.tx, kind: "open", datum: first.datum }];
  let previous = first.datum;
  for (const { tx, datum } of deposits) {
    const partyIx = datum.parties.findIndex((p, i) => p.deposited && !previous.parties[i]?.deposited);
    events.push({ ...tx, kind: "deposit", partyIx, datum });
    previous = datum;
  }

  const close = closes[0];
  if (close === undefined) return { agreementId: id, unit, terms: previous, events, outcome: "live" };
  const kind = close.tx.blockTime < previous.deadline ? "settle" : "refund";
  events.push({
    ...close.tx,
    kind,
    payouts: close.outputs
      .filter((u) => isTagged(u, id))
      .map((u) => ({
        outputIndex: u.input.outputIndex,
        address: u.output.address,
        amount: u.output.amount,
      })),
  });
  return {
    agreementId: id,
    unit,
    terms: previous,
    events,
    outcome: kind === "settle" ? "paid" : "refunded",
  };
}
