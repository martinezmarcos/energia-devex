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

import { type Blueprint, findValidator, LANGUAGE_VERSION } from "./blueprint";
import {
  address,
  bool,
  bytes,
  type Currency,
  currency,
  decodeAs,
  int,
  list,
  type PlutusAddress,
  type PlutusJson,
  record,
  safeInt,
} from "./plutus-data";
import { t } from "../i18n";

export type { Credential, Currency, PlutusAddress, StakeCredential } from "./plutus-data";
export { plutusAddressFromBech32 } from "./plutus-data";

// Read side of the co-financing protocol `cofi` (spec/cofi.md): list the live
// agreements, decode their datum, derive their state and the actions it
// allows, and rebuild an agreement's history for receipts. This module
// has no Node-only dependencies, so a frontend can import it.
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
  blueprint: Blueprint | null,
): CofiScript {
  if (blueprint === null) {
    throw new Error(
      "There is no blueprint: build the on-chain component (its `just build` " +
        "writes blueprint/plutus.json), then restart the app.",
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
  return decodeAs("an AgreementDatum", () => {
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
    return {
      agreementId: bytes(agreementId, "datum.agreementId"),
      invoiceHash: bytes(invoiceHash, "datum.invoiceHash"),
      supplier: address(supplier, "datum.supplier"),
      currency: currency(cur, "datum.currency"),
      parties: list(parties, "datum.parties").map((p, i) => party(p, `datum.parties[${i}]`)),
      deadline: safeInt(deadline, "datum.deadline"),
      feeBps: safeInt(feeBps, "datum.feeBps"),
      feeMin: int(feeMin, "datum.feeMin"),
      feeAddress: address(feeAddress, "datum.feeAddress"),
      openerRefund: address(openerRefund, "datum.openerRefund"),
    };
  });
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
/** Each state's label, in the current language (read when shown). */
export const STATE_LABELS: Record<AgreementState, string> = {
  get open() {
    return t({
      es: "Abierto",
      en: "Open",
      pt: "Aberto",
      fr: "Ouvert",
      it: "Aperto",
    });
  },
  get partial() {
    return t({
      es: "Parcial",
      en: "Partial",
      pt: "Parcial",
      fr: "Partiel",
      it: "Parziale",
    });
  },
  get ready() {
    return t({
      es: "Listo",
      en: "Ready",
      pt: "Pronto",
      fr: "Prêt",
      it: "Pronto",
    });
  },
  get expired() {
    return t({
      es: "Vencido",
      en: "Expired",
      pt: "Vencido",
      fr: "Échu",
      it: "Scaduto",
    });
  },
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

/** Every row of a paged Blockfrost-compatible list, oldest first. */
async function allPages(
  fetcher: Pick<IFetcher, "get">,
  path: string,
  pageSize: number,
): Promise<unknown[]> {
  const all: unknown[] = [];
  for (let page = 1; ; page++) {
    const rows: unknown = await fetcher.get(`${path}?count=${pageSize}&page=${page}&order=asc`);
    if (!Array.isArray(rows)) throw new Error(`Unexpected ${path} page: ${JSON.stringify(rows)}`);
    all.push(...rows);
    if (rows.length < pageSize) return all;
  }
}

/**
 * Asset transactions from a Blockfrost-compatible API: Blockfrost itself
 * (Demeter) and Yaci Store, through the provider's `get`. The asset's
 * transactions are completed with its mint and burn history: Yaci Store lists
 * only the transactions with an output holding the token, which leaves out the
 * one that burns it (Settle or Refund).
 */
export function blockfrostAssetTxs(fetcher: Pick<IFetcher, "get">, pageSize = 100): AssetTxSource {
  return async (unit) => {
    const txs = (await allPages(fetcher, `assets/${unit}/transactions`, pageSize)).map((row) =>
      assetTx(row, "Blockfrost"),
    );
    const seen = new Set(txs.map((tx) => tx.txHash));
    for (const row of await allPages(fetcher, `assets/${unit}/history`, pageSize)) {
      const r = row as {
        tx_hash?: unknown;
        block_height?: unknown;
        block_number?: unknown;
        block_time?: unknown;
      };
      if (typeof r.tx_hash !== "string") {
        throw new Error(`Unexpected Blockfrost asset history: ${JSON.stringify(row)}`);
      }
      if (seen.has(r.tx_hash)) continue;
      seen.add(r.tx_hash);
      // Yaci Store's rows carry their block; Blockfrost's do not, so read it
      // from the transaction.
      const block =
        r.block_time !== undefined && (r.block_height ?? r.block_number) !== undefined
          ? { block_height: r.block_height ?? r.block_number, block_time: r.block_time }
          : ((await fetcher.get(`txs/${r.tx_hash}`)) as object);
      txs.push(assetTx({ ...block, tx_hash: r.tx_hash }, "Blockfrost"));
    }
    return txs;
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
