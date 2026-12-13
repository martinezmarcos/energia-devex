import {
  addWitnesses,
  type Asset,
  deserializeAddress,
  deserializeDatum,
  type NetworkInput,
  serializeData,
  timeAt,
  type UTxO,
} from "@meshsdk/core";
import {
  blake2b,
  bytesToHex,
  CborReader,
  CborWriter,
  Crypto,
  deserializeTx,
  HexBlob,
  hexToBytes,
  readTransactionItems,
  RedeemerTag,
  Serialization,
  type Transaction,
  type TransactionItems,
  type Value,
} from "@meshsdk/core-cst";

import type { Network } from "./config";
import type { TreasuryRule } from "./organizations";
import { type Agreement, type AgreementDatum, addressToBech32, decodeAgreementDatum } from "./protocol/agreements";
import { agreementDatumToData, currencyUnit, MAX_PARTIES } from "./protocol/cofi";
import { type Currency, int, type PlutusJson, record } from "./protocol/plutus-data";

// Signing a treasury's deposit among several of its members (SCRUM-57). A
// Smart Wallet with an M-of-N rule needs M member signatures on one body. One
// member builds the deposit, signs without submitting and hands on a link;
// each co-signer opens it, checks what the transaction does, signs and hands
// it on, and whoever completes the threshold submits. There is no backend:
// the link carries the transaction itself, with the witnesses collected so
// far. Nothing in the link is trusted: what a co-signer approves is decoded
// from the transaction and checked against the chain (`inspectDeposit`), and
// a signature counts only if it verifies against the body (`signatureStatus`).
//
// Pure: no React, no network. Witnesses are merged by Mesh's `addWitnesses`
// (@meshsdk/transaction), which verifies each one and keeps every byte but
// the witness set's, so the transaction id never changes. Signatures are
// checked with the ed25519 of @cardano-sdk/crypto, as Mesh checks them.

/** What travels in `#/firmar/<payload>`. */
export type SigningRequest = {
  /** The payload format; this release writes and reads 1. */
  v: 1;
  network: Network;
  /** The agreement token's asset name (hex). */
  agreementId: string;
  partyIx: number;
  /**
   * The treasury's threshold when the link was made. A hint for the screen
   * only: the rule that decides is always read from the chain.
   */
  threshold: number;
  /** The transaction in CBOR hex, with the witnesses collected so far. */
  tx: string;
};

export type MultisigErrorCode =
  /** The text is not a payload: bad characters, bad CBOR, wrong shape. */
  | "malformed"
  /** A payload of another format version. */
  | "version"
  /** Longer than any deposit link could be. */
  | "too-long"
  /** The transaction in it does not decode, or its witness set is ambiguous. */
  | "transaction"
  /** A witness offered that does not verify against the body, or is not a witness set. */
  | "witness"
  /** Merging witnesses changed the body (must never happen). */
  | "body-changed";

/** A failure of this module, with a code the screens translate. */
export class MultisigError extends Error {
  constructor(
    readonly code: MultisigErrorCode,
    message: string,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = "MultisigError";
  }
}

// ---------------------------------------------------------------------------
// Transactions

const HEX = /^([0-9a-f]{2})*$/;
const HEX_28 = /^[0-9a-f]{56}$/;

/** A transaction, decoded once, with the bytes its id is the hash of. */
type ReadTx = {
  tx: Transaction;
  items: TransactionItems;
  /** The body exactly as written. */
  bodyHex: string;
  /** blake2b-256 of those bytes. */
  txId: string;
};

/**
 * Decode a transaction. Its id is hashed from the body's bytes as written,
 * never from a re-serialisation. A witness set that repeats a key is refused:
 * the ledger and this module could read different entries of it.
 */
function readTx(txCbor: string): ReadTx {
  if (typeof txCbor !== "string" || !HEX.test(txCbor) || txCbor.length === 0) {
    throw new MultisigError("transaction", "The transaction is not CBOR in lowercase hex");
  }
  let items: TransactionItems;
  let tx: Transaction;
  try {
    items = readTransactionItems(txCbor);
    tx = deserializeTx(txCbor);
  } catch (error) {
    throw new MultisigError("transaction", `The transaction does not decode: ${messageOf(error)}`, {
      cause: error,
    });
  }
  const keys = items.entries.map((e) => e.key);
  if (new Set(keys).size !== keys.length) {
    throw new MultisigError("transaction", "The transaction's witness set repeats a key");
  }
  const body = items.top.items[0];
  if (body === undefined) throw new MultisigError("transaction", "The transaction has no body");
  const bodyHex = bytesToHex(body).toString();
  return { tx, items, bodyHex, txId: blake2b.hash(HexBlob(bodyHex), 32).toString() };
}

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

/** The transaction id (hash of the body as written). */
export function txIdOf(txCbor: string): string {
  return readTx(txCbor).txId;
}

/** Key hashes in `required_signers`, in body order. */
export function requiredSignersOf(txCbor: string): string[] {
  return requiredSigners(readTx(txCbor).tx);
}

/**
 * POSIX ms before which the transaction is valid (its upper bound, as
 * `inspectDeposit` reads it), or undefined if it has none.
 */
export function validUntilOf(txCbor: string, network: NetworkInput): number | undefined {
  const ttl = readTx(txCbor).tx.body().ttl();
  return ttl === undefined ? undefined : timeAt(network, BigInt(ttl));
}

/** Whether the transaction spends this output: once it is spent by another, the request is dead. */
export function spendsOutput(txCbor: string, ref: { txHash: string; outputIndex: number }): boolean {
  const want = refKey(ref.txHash, ref.outputIndex);
  return readTx(txCbor)
    .tx.body()
    .inputs()
    .values()
    .some((i) => refKey(i.transactionId().toString(), i.index()) === want);
}

export type OutRef = { txHash: string; outputIndex: number };

/** Every output the transaction names: the ones it spends, its collateral and the ones it only reads. */
export function outRefsOf(txCbor: string): { inputs: OutRef[]; collateral: OutRef[]; references: OutRef[] } {
  const body = readTx(txCbor).tx.body();
  const refs = (set: ReturnType<typeof body.inputs> | undefined): OutRef[] =>
    (set?.values() ?? []).map((i) => ({
      txHash: i.transactionId().toString().toLowerCase(),
      outputIndex: Number(i.index()),
    }));
  return { inputs: refs(body.inputs()), collateral: refs(body.collateral()), references: refs(body.referenceInputs()) };
}

/** The Plutus V3 scripts in the witness set, as hex. They mean nothing until their hash is checked. */
export function plutusV3ScriptsOf(txCbor: string): string[] {
  return (readTx(txCbor).tx.witnessSet().plutusV3Scripts()?.values() ?? []).map((s) =>
    s.rawBytes().toString().toLowerCase(),
  );
}

function requiredSigners(tx: Transaction): string[] {
  return (tx.body().requiredSigners()?.values() ?? []).map((h) => h.value().toLowerCase());
}

type VkeyWitness = { vkey: string; signature: string; keyHash: string };

const keyHashOf = (vkey: string) => blake2b.hash(HexBlob(vkey), 28).toString();

/**
 * The vkey witnesses of a witness set, or of a whole transaction. Some
 * wallets answer in uppercase hex.
 */
function vkeyWitnesses(given: string): VkeyWitness[] {
  const cbor = typeof given === "string" ? given.toLowerCase() : "";
  if (!HEX.test(cbor) || cbor.length === 0) {
    throw new MultisigError("witness", "The witnesses are not CBOR in hex");
  }
  try {
    const state = new CborReader(HexBlob(cbor)).peekState();
    const set =
      state === Serialization.CborReaderState.StartArray
        ? deserializeTx(cbor).witnessSet()
        : Serialization.TransactionWitnessSet.fromCbor(HexBlob(cbor));
    return (set.vkeys()?.values() ?? []).map((w) => ({
      vkey: w.vkey().toString().toLowerCase(),
      signature: w.signature().toString().toLowerCase(),
      keyHash: keyHashOf(w.vkey().toString().toLowerCase()),
    }));
  } catch (error) {
    if (error instanceof MultisigError) throw error;
    throw new MultisigError("witness", `Not a witness set: ${messageOf(error)}`, { cause: error });
  }
}

// ---------------------------------------------------------------------------
// The link's payload: base64url of the CBOR array
//   [v, network, agreementId bytes, partyIx, threshold, tx bytes]
// CBOR keeps the transaction as bytes; JSON would carry it as hex, twice as long.

/**
 * Longest payload accepted, in characters. A deposit carries the Smart
 * Wallet's script (about 6 kB) and, where cofi has no reference script, cofi's
 * too (about 6.5 kB): 13.6 kB of CBOR, 18.3k characters, in multisig.test.ts.
 * This leaves room for witnesses and larger datums without accepting anything
 * huge.
 */
export const MAX_PAYLOAD_LENGTH = 40_000;

const NETWORKS: readonly Network[] = ["preprod", "preview"];

function checkRequest(req: SigningRequest): void {
  const bad = (what: string): never => {
    throw new MultisigError("malformed", `The signing request has an invalid ${what}`);
  };
  if (req.v !== 1) throw new MultisigError("version", `Unknown signing request version ${String(req.v)}`);
  if (!NETWORKS.includes(req.network)) bad("network");
  if (typeof req.agreementId !== "string" || !HEX_28.test(req.agreementId)) bad("agreement id");
  if (!Number.isInteger(req.partyIx) || req.partyIx < 0 || req.partyIx >= MAX_PARTIES) bad("party");
  if (!Number.isInteger(req.threshold) || req.threshold < 1 || req.threshold > 255) bad("threshold");
  readTx(req.tx);
}

function toBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromBase64Url(text: string): Uint8Array {
  if (!/^[A-Za-z0-9_-]*$/.test(text) || text.length % 4 === 1) {
    throw new MultisigError("malformed", "The signing request is not base64url");
  }
  const binary = atob(text.replace(/-/g, "+").replace(/_/g, "/"));
  return Uint8Array.from(binary, (c) => c.charCodeAt(0));
}

/** The link payload of a request. Throws `MultisigError` if the request is invalid. */
export function encodeRequest(req: SigningRequest): string {
  checkRequest(req);
  const writer = new CborWriter()
    .writeStartArray(6)
    .writeInt(req.v)
    .writeTextString(req.network)
    .writeByteString(hexToBytes(HexBlob(req.agreementId)))
    .writeInt(req.partyIx)
    .writeInt(req.threshold)
    .writeByteString(hexToBytes(HexBlob(req.tx)));
  return toBase64Url(writer.encode());
}

/**
 * The request in a link payload. Anything that is not exactly a payload this
 * release writes is refused with a `MultisigError`; nothing else is thrown.
 */
export function decodeRequest(text: string): SigningRequest {
  if (typeof text !== "string" || text.length === 0) {
    throw new MultisigError("malformed", "The signing request is empty");
  }
  if (text.length > MAX_PAYLOAD_LENGTH) {
    throw new MultisigError("too-long", `The signing request is longer than ${MAX_PAYLOAD_LENGTH} characters`);
  }
  const bytes = fromBase64Url(text);
  let req: SigningRequest;
  try {
    const reader = new CborReader(HexBlob(bytesToHex(bytes).toString()));
    if (reader.readStartArray() !== 6) throw new Error("not an array of 6 items");
    const v = Number(reader.readInt());
    if (v !== 1) throw new MultisigError("version", `Unknown signing request version ${v}`);
    const network = reader.readTextString() as Network;
    const agreementId = bytesToHex(reader.readByteString()).toString();
    const partyIx = safeNumber(reader.readInt());
    const threshold = safeNumber(reader.readInt());
    const tx = bytesToHex(reader.readByteString()).toString();
    reader.readEndArray();
    if (reader.peekState() !== Serialization.CborReaderState.Finished) throw new Error("trailing bytes");
    req = { v: 1, network, agreementId, partyIx, threshold, tx };
  } catch (error) {
    if (error instanceof MultisigError) throw error;
    throw new MultisigError("malformed", `The signing request does not decode: ${messageOf(error)}`, {
      cause: error,
    });
  }
  checkRequest(req);
  return req;
}

const safeNumber = (n: bigint): number => {
  if (n < BigInt(Number.MIN_SAFE_INTEGER) || n > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new Error("integer out of range");
  }
  return Number(n);
};

// ---------------------------------------------------------------------------
// What a co-signer approves

/** What the chain says the transaction must do, read by the co-signer's app. */
export type DepositExpectation = {
  /** Its slot clock turns the validity into time. */
  network: NetworkInput;
  /** The cofi script address. */
  cofiAddress: string;
  /** The live agreement, from the chain. */
  agreement: Agreement;
  partyIx: number;
  /** The treasury's UTxO holding its NFT, from the chain. */
  walletUtxo: UTxO;
  /** The treasury's M-of-N rule, from the chain. */
  rule: TreasuryRule;
  /**
   * Every input and collateral input of the transaction, resolved from the
   * chain. The agreement and wallet UTxOs may be left out.
   */
  spent: UTxO[];
  /** Payment keys of the person about to sign: the transaction must not spend from them. */
  ownKeyHashes?: string[];
  /** POSIX ms; with it, a transaction already past its validity is refused. */
  now?: number;
};

/** What the co-signer screen shows. */
export type DepositSummary = {
  txId: string;
  agreementId: string;
  partyIx: number;
  /** The party's share of the invoice. */
  amount: bigint;
  /** The party's share of the protocol fee. */
  fee: bigint;
  /** `amount + fee`: what the treasury loses. */
  deposit: bigint;
  currency: Currency;
  /** Bech32. */
  supplier: string;
  invoiceHash: string;
  /** POSIX ms. */
  deadline: number;
  /** POSIX ms: the transaction is valid strictly before it. */
  validUntil: number;
  /** POSIX ms, when the transaction has a lower bound. */
  validFrom?: number;
  requiredSigners: string[];
  /** Payment keys of the inputs that pay the network fee and the collateral. */
  payerKeyHashes: string[];
  /** Lovelace. */
  networkFee: bigint;
};

export type DepositProblemCode =
  | "transaction"
  | "party"
  | "agreement-not-spent"
  | "wallet-not-spent"
  | "unresolved-input"
  | "script-input"
  | "own-funds"
  | "redeemers"
  | "continuation"
  | "datum"
  | "value"
  | "wallet-change"
  | "extra-parts"
  | "validity"
  | "expired"
  | "required-signers";

/** One thing the transaction does that the agreement does not allow. `detail` is for logs. */
export type DepositProblem = { code: DepositProblemCode; detail: string };

export type DepositInspection =
  | { ok: true; summary: DepositSummary }
  | { ok: false; problems: DepositProblem[] };

const refKey = (txHash: string, index: number | bigint) => `${txHash.toLowerCase()}#${index}`;

type Quantities = Map<string, bigint>;

function quantitiesOfValue(value: Value): Quantities {
  const q: Quantities = new Map([["lovelace", value.coin()]]);
  for (const [unit, n] of value.multiasset() ?? []) if (n !== 0n) q.set(unit.toString(), n);
  return q;
}

function quantitiesOfAssets(assets: Asset[]): Quantities {
  const q: Quantities = new Map([["lovelace", 0n]]);
  for (const a of assets) q.set(a.unit, (q.get(a.unit) ?? 0n) + BigInt(a.quantity));
  for (const [unit, n] of q) if (n === 0n && unit !== "lovelace") q.delete(unit);
  return q;
}

function withDelta(q: Quantities, unit: string, delta: bigint): Quantities {
  const next = new Map(q);
  const n = (next.get(unit) ?? 0n) + delta;
  if (n === 0n && unit !== "lovelace") next.delete(unit);
  else next.set(unit, n);
  return next;
}

function sameQuantities(a: Quantities, b: Quantities): boolean {
  return a.size === b.size && [...a].every(([unit, n]) => b.get(unit) === n);
}

const showQuantities = (q: Quantities) => [...q].map(([u, n]) => `${n} ${u}`).join(" + ");

/** The datum in canonical CBOR, to compare two datums structurally (spec §5.7.4). */
const canonicalDatum = (d: AgreementDatum) => serializeData(agreementDatumToData(d));

/**
 * Check that a deposit transaction does what `CofiContract.deposit` builds
 * and nothing else (spec §5.7), against what the chain says: it spends the
 * agreement and the treasury's NFT UTxO with exactly those two scripts; the
 * agreement goes on as one output with its value plus `amount + fee` of the
 * currency and the same datum with only this party's `deposited` set; the
 * treasury keeps one output with its datum and everything but `amount + fee`;
 * nothing is minted, certified, withdrawn or voted; every other input pays
 * from a key that is not the signer's; the validity ends by the deadline; and
 * `required_signers` are distinct members, at least the threshold.
 *
 * The summary returned is what the co-signer approves. Nothing in it comes
 * from the link's metadata.
 */
export function inspectDeposit(txCbor: string, expected: DepositExpectation): DepositInspection {
  let read: ReadTx;
  try {
    read = readTx(txCbor);
  } catch (error) {
    return { ok: false, problems: [{ code: "transaction", detail: messageOf(error) }] };
  }
  const problems: DepositProblem[] = [];
  const problem = (code: DepositProblemCode, detail: string) => problems.push({ code, detail });
  const { tx } = read;
  const body = tx.body();
  const { datum, utxo: agreementUtxo } = expected.agreement;

  const party = Number.isInteger(expected.partyIx) ? datum.parties[expected.partyIx] : undefined;
  if (party === undefined) {
    return { ok: false, problems: [{ code: "party", detail: `The agreement has no party ${expected.partyIx}` }] };
  }
  if (party.deposited) problem("party", `Party ${expected.partyIx} has already deposited`);
  const deposit = party.amount + party.fee;
  const unit = currencyUnit(datum.currency);
  if (!tx.isValid()) problem("transaction", "The transaction is marked as failing its scripts");

  // Inputs: the agreement, the treasury, and key inputs of the payer.
  const agreementRef = refKey(agreementUtxo.input.txHash, agreementUtxo.input.outputIndex);
  const walletRef = refKey(expected.walletUtxo.input.txHash, expected.walletUtxo.input.outputIndex);
  const resolved = new Map<string, UTxO>();
  for (const u of expected.spent) resolved.set(refKey(u.input.txHash, u.input.outputIndex), u);
  const inputs = body
    .inputs()
    .values()
    .map((i) => ({ txHash: i.transactionId().toString().toLowerCase(), index: i.index() }))
    .sort((a, b) => (a.txHash < b.txHash ? -1 : a.txHash > b.txHash ? 1 : Number(a.index - b.index)));
  const inputRefs = inputs.map((i) => refKey(i.txHash, i.index));
  if (!inputRefs.includes(agreementRef)) problem("agreement-not-spent", `It does not spend ${agreementRef}`);
  if (!inputRefs.includes(walletRef)) problem("wallet-not-spent", `It does not spend ${walletRef}`);
  const payerRefs = [
    ...inputRefs.filter((r) => r !== agreementRef && r !== walletRef),
    ...(body.collateral()?.values() ?? []).map((i) => refKey(i.transactionId().toString(), i.index())),
  ];
  const payerKeyHashes = new Set<string>();
  for (const ref of payerRefs) {
    const utxo = resolved.get(ref);
    if (utxo === undefined) {
      problem("unresolved-input", `Input ${ref} is not known on the chain`);
      continue;
    }
    let keyHash = "";
    try {
      const { pubKeyHash, scriptHash } = deserializeAddress(utxo.output.address);
      keyHash = scriptHash === "" ? pubKeyHash : "";
    } catch {
      keyHash = "";
    }
    if (keyHash === "") {
      problem("script-input", `Input ${ref} is not at a key address`);
      continue;
    }
    payerKeyHashes.add(keyHash);
    if (expected.ownKeyHashes?.includes(keyHash)) {
      problem("own-funds", `Input ${ref} is paid from your own key ${keyHash}`);
    }
  }

  // Scripts: exactly the two spends, the agreement's with Deposit { partyIx }.
  const redeemers = tx.witnessSet().redeemers()?.values() ?? [];
  const spends = redeemers.filter((r) => r.tag() === RedeemerTag.Spend);
  if (spends.length !== redeemers.length) problem("redeemers", "It runs a script other than a spend");
  const spentBy = spends.map((r) => inputRefs[Number(r.index())]);
  if (spends.length !== 2 || !spentBy.includes(agreementRef) || !spentBy.includes(walletRef)) {
    problem("redeemers", "It must run the agreement's and the treasury's scripts and no other");
  }
  const agreementRedeemer = spends.find((r) => inputRefs[Number(r.index())] === agreementRef);
  if (agreementRedeemer !== undefined && !isDepositRedeemer(agreementRedeemer.data().toCbor(), expected.partyIx)) {
    problem("redeemers", `The agreement is not spent with Deposit { party_ix: ${expected.partyIx} }`);
  }

  // Outputs: the continuation and the treasury's change.
  const outputs = body.outputs();
  const atCofi = outputs.filter((o) => o.address().toBech32() === expected.cofiAddress);
  if (atCofi.length !== 1) {
    problem("continuation", `It has ${atCofi.length} outputs at the agreement's address, not 1`);
  } else {
    const out = atCofi[0]!;
    const want = withDelta(quantitiesOfAssets(agreementUtxo.output.amount), unit, deposit);
    const got = quantitiesOfValue(out.amount());
    if (!sameQuantities(got, want)) {
      problem("value", `The agreement would hold ${showQuantities(got)}, not ${showQuantities(want)}`);
    }
    if (out.scriptRef() !== undefined) problem("continuation", "The agreement output carries a script");
    const inline = out.datum()?.asInlineData()?.toCbor().toString();
    const updated: AgreementDatum = {
      ...datum,
      parties: datum.parties.map((p, i) => (i === expected.partyIx ? { ...p, deposited: true } : p)),
    };
    let same = false;
    try {
      same = inline !== undefined && canonicalDatum(decodeAgreementDatum(inline)) === canonicalDatum(updated);
    } catch {
      same = false;
    }
    if (!same) problem("datum", `The agreement's datum would not be the current one with party ${expected.partyIx} deposited`);
  }

  const walletAddress = expected.walletUtxo.output.address;
  const atWallet = outputs.filter((o) => o.address().toBech32() === walletAddress);
  if (atWallet.length !== 1) {
    problem("wallet-change", `It has ${atWallet.length} outputs at the treasury's address, not 1`);
  } else {
    const out = atWallet[0]!;
    const want = withDelta(quantitiesOfAssets(expected.walletUtxo.output.amount), unit, -deposit);
    const got = quantitiesOfValue(out.amount());
    if (!sameQuantities(got, want)) {
      problem("wallet-change", `The treasury would keep ${showQuantities(got)}, not ${showQuantities(want)}`);
    }
    const inline = out.datum()?.asInlineData()?.toCbor().toString();
    if (inline === undefined || inline !== expected.walletUtxo.output.plutusData) {
      problem("wallet-change", "The treasury's datum would change");
    }
    if (out.scriptRef() !== undefined) problem("wallet-change", "The treasury's output carries a script");
  }

  // Nothing else a member's signature could authorise.
  const extras: [string, unknown][] = [
    ["mint", body.mint()?.size],
    ["certificates", body.certs()?.size()],
    ["withdrawals", body.withdrawals()?.size],
    ["votes", body.votingProcedures()],
    ["proposals", body.proposalProcedures()?.size()],
    ["a donation", body.donation()],
    ["a treasury value", body.currentTreasuryValue()],
    ["a protocol update", body.update()],
    ["direct deposits", body.directDeposits()?.size],
    ["account balance intervals", body.accountBalanceIntervals()?.size],
    ["sub-transactions", body.subTransactions()?.size()],
    ["guards", body.guards()],
  ];
  for (const [what, present] of extras) {
    if (present !== undefined && present !== 0 && present !== 0n) problem("extra-parts", `It has ${what}`);
  }

  // Validity: an upper bound, by the deadline (spec §5.3), still ahead.
  const ttl = body.ttl();
  const start = body.validityStartInterval();
  const validUntil = ttl === undefined ? undefined : timeAt(expected.network, BigInt(ttl));
  const validFrom = start === undefined ? undefined : timeAt(expected.network, BigInt(start));
  if (validUntil === undefined) problem("validity", "It has no upper validity bound");
  else if (validUntil > datum.deadline) problem("validity", "Its validity reaches past the agreement's deadline");
  else if (expected.now !== undefined && validUntil <= expected.now) {
    problem("expired", `It was valid until ${new Date(validUntil).toISOString()}`);
  }

  // Required signers: distinct members of the treasury, enough to meet its rule.
  const signers = requiredSigners(tx);
  if (new Set(signers).size !== signers.length) problem("required-signers", "It lists a signer twice");
  const strangers = signers.filter((s) => !expected.rule.members.includes(s));
  if (strangers.length > 0) problem("required-signers", `It requires non-members: ${strangers.join(", ")}`);
  if (new Set(signers).size - strangers.length < expected.rule.threshold) {
    problem("required-signers", `It requires fewer members than the treasury's ${expected.rule.threshold}`);
  }

  if (problems.length > 0 || validUntil === undefined) return { ok: false, problems };
  return {
    ok: true,
    summary: {
      txId: read.txId,
      agreementId: datum.agreementId,
      partyIx: expected.partyIx,
      amount: party.amount,
      fee: party.fee,
      deposit,
      currency: datum.currency,
      supplier: addressToBech32(datum.supplier, 0),
      invoiceHash: datum.invoiceHash,
      deadline: datum.deadline,
      validUntil,
      ...(validFrom !== undefined && { validFrom }),
      requiredSigners: signers,
      payerKeyHashes: [...payerKeyHashes],
      networkFee: body.fee(),
    },
  };
}

/** `Deposit { party_ix }`: `Constr 0 [I party_ix]`. */
function isDepositRedeemer(cbor: string, partyIx: number): boolean {
  try {
    const [ix] = record(deserializeDatum<PlutusJson>(cbor), "redeemer", 1);
    return int(ix, "redeemer.party_ix") === BigInt(partyIx);
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Witnesses

export type CollectedWitnesses = {
  /** The transaction with the new witnesses; its body, and so its id, unchanged. */
  tx: string;
  /** Key hashes whose witness was added. */
  added: string[];
  /**
   * Key hashes whose witness was left out: the transaction does not need it,
   * or holds one of that key already. The network fee was priced for the
   * needed keys only, so an extra witness could make it too small.
   */
  ignored: string[];
};

/**
 * Merge the vkey witnesses of a witness set (what CIP-30 `signTx(tx, true)`
 * answers) or of a signed transaction into `txCbor`. Only witnesses of keys
 * the transaction needs are kept: those in `required_signers` and `payerKeys`
 * (the keys of its inputs, which the initiator knows). Each one is verified
 * against the body; one that does not verify is refused with a
 * `MultisigError` ("witness"), and nothing is merged. A key already signed is
 * not added twice. The body's bytes, and so the id, never change.
 */
export async function collectWitnesses(
  txCbor: string,
  witnessCbor: string,
  payerKeys: string[] = [],
): Promise<CollectedWitnesses> {
  const before = readTx(txCbor);
  const needed = new Set([...requiredSigners(before.tx), ...payerKeys]);
  const held = new Set(vkeyWitnesses(txCbor).map((w) => w.vkey));
  const added: string[] = [];
  const ignored: string[] = [];
  const kept: VkeyWitness[] = [];
  for (const w of vkeyWitnesses(witnessCbor)) {
    if (!needed.has(w.keyHash) || held.has(w.vkey)) {
      ignored.push(w.keyHash);
      continue;
    }
    held.add(w.vkey);
    added.push(w.keyHash);
    kept.push(w);
  }
  if (kept.length === 0) return { tx: txCbor, added, ignored };

  let merged: string;
  try {
    // Mesh verifies each witness against the body and writes nothing but the
    // witness set, in the form the transaction already uses.
    merged = await addWitnesses(txCbor, witnessSetCbor(kept));
  } catch (error) {
    throw new MultisigError("witness", `A witness does not verify against this transaction: ${messageOf(error)}`, {
      cause: error,
    });
  }
  const after = readTx(merged);
  if (after.bodyHex !== before.bodyHex || after.txId !== before.txId) {
    throw new MultisigError("body-changed", "Adding the witnesses changed the transaction's body");
  }
  return { tx: merged, added, ignored };
}

/**
 * Whether an ed25519 signature of the transaction id verifies with the vkey,
 * as the ledger checks it (and Mesh's `addWitnesses`). Needs `Crypto.ready()`.
 */
function verifies(w: VkeyWitness, txId: string): boolean {
  try {
    return Crypto.Ed25519PublicKey.fromHex(w.vkey as Crypto.Ed25519PublicKeyHex).verify(
      Crypto.Ed25519Signature.fromHex(w.signature as Crypto.Ed25519SignatureHex),
      HexBlob(txId),
    );
  } catch {
    return false;
  }
}

/** `{ 0: [[vkey, signature], …] }`: a witness set of these vkey witnesses. */
function witnessSetCbor(witnesses: VkeyWitness[]): string {
  const writer = new CborWriter().writeStartMap(1).writeInt(0).writeStartArray(witnesses.length);
  for (const w of witnesses) {
    writer
      .writeStartArray(2)
      .writeByteString(hexToBytes(HexBlob(w.vkey)))
      .writeByteString(hexToBytes(HexBlob(w.signature)));
  }
  return bytesToHex(writer.encode()).toString();
}

export type SignatureStatus = {
  txId: string;
  threshold: number;
  /** Members in `required_signers` whose witness verifies against the body. */
  signed: string[];
  /** Keys in `required_signers` without a verified witness: the ledger needs every one. */
  pending: string[];
  /** Member signatures still needed to meet the threshold. */
  missing: number;
  /** Keys of `payerKeys` without a verified witness. */
  payerPending: string[];
  /**
   * Keys with a witness that does not verify against the body, or that is
   * there twice: the ledger refuses the transaction. Such a key is not counted.
   */
  invalid: string[];
  /** Verified witnesses of keys the transaction does not need: its fee may not cover them. */
  unexpected: string[];
  /** Whether the transaction holds every witness it needs and nothing that makes the ledger refuse it. */
  ready: boolean;
};

/**
 * Who has signed. A signature counts for the treasury only if it verifies
 * against the body, its key hashes to a member of `rule` and that key is in
 * `required_signers` (the Smart Wallet reads the signatories from there).
 * The ledger needs a witness of every key in `required_signers` and of the
 * payer's keys (`payerKeys`, from the resolved inputs: `DepositSummary`), so
 * the transaction is ready only when all of those have signed, at least
 * `rule.threshold` of them members, and it holds no witness that fails.
 */
export async function signatureStatus(
  txCbor: string,
  rule: TreasuryRule,
  payerKeys: string[] = [],
): Promise<SignatureStatus> {
  const { tx, txId } = readTx(txCbor);
  const required = requiredSigners(tx);
  await Crypto.ready();
  const witnesses = vkeyWitnesses(txCbor);
  // Each witness on its own: a key with one good and one bad witness still
  // makes the ledger refuse the transaction, and so does a repeated one.
  const bad = witnesses.filter(
    (w, i) => !verifies(w, txId) || witnesses.findIndex((o) => o.vkey === w.vkey) !== i,
  );
  const invalid = [...new Set(bad.map((w) => w.keyHash))];
  const verified = new Set(witnesses.map((w) => w.keyHash).filter((k) => !invalid.includes(k)));
  const signed = required.filter((k) => rule.members.includes(k) && verified.has(k));
  const pending = required.filter((k) => !verified.has(k));
  const payerPending = payerKeys.filter((k) => !verified.has(k));
  const needed = new Set([...required, ...payerKeys]);
  const unexpected = [...verified].filter((k) => !needed.has(k));
  const missing = Math.max(0, rule.threshold - signed.length);
  return {
    txId,
    threshold: rule.threshold,
    signed,
    pending,
    missing,
    payerPending,
    invalid,
    unexpected,
    ready:
      missing === 0 &&
      pending.length === 0 &&
      payerPending.length === 0 &&
      invalid.length === 0 &&
      unexpected.length === 0,
  };
}
