import { type IFetcher, type ISubmitter, networkConfig, type NetworkInput, type UTxO } from "@meshsdk/core";

import type { Network } from "./config";
import { httpStatus } from "./cofiChain";
import { t } from "./i18n";
import {
  collectWitnesses,
  decodeRequest,
  type DepositProblemCode,
  type DepositSummary,
  encodeRequest,
  inspectDeposit,
  MultisigError,
  type OutRef,
  outRefsOf,
  plutusV3ScriptsOf,
  type SignatureStatus,
  type SigningRequest,
  signatureStatus,
  txIdOf,
  validUntilOf,
} from "./multisig";
import { fetchPartyTreasury, type PartyTreasury } from "./partyTreasury";
import { type Agreement, agreementFromUtxo, type CofiScript } from "./protocol/agreements";
import { submitSigned } from "./sendTx";
import { readAccount, type WalletApi } from "./wallet";

// The co-signer's side of a deposit that needs several signatures (SCRUM-57),
// apart from React: read a link, check it against the chain, sign, merge and
// send (./SignRequest.tsx shows it).
//
// The link is not trusted. `readOrder` takes from the chain the agreement, the
// treasury, its rule and whoever pays; `reviewOrder` compares the transaction
// with them. Only an "open" review lets anyone sign or send, and
// `signOrder` and `submitOrder` read everything again before they do.

// ---------------------------------------------------------------------------
// The link

export type LinkReading =
  | { ok: true; request: SigningRequest; txId: string }
  | { ok: false; reason: "damaged" | "version" | "network" };

/** The request in a link's payload, if it is one for this network. */
export function readLink(payload: string, network: Network): LinkReading {
  try {
    const request = decodeRequest(payload);
    return request.network === network
      ? { ok: true, request, txId: txIdOf(request.tx) }
      : { ok: false, reason: "network" };
  } catch (error) {
    return { ok: false, reason: error instanceof MultisigError && error.code === "version" ? "version" : "damaged" };
  }
}

// ---------------------------------------------------------------------------
// The chain

/** Where the order is checked and sent. The tests pass an in-memory chain. */
export type OrderSource = {
  network: Network;
  /** The chain's slot clock, when it is not the network's own (a devnet). */
  clock?: NetworkInput;
  cofi: Pick<CofiScript, "policyId" | "address">;
  /** Current UTxOs by address. It must throw when a read fails (`checkedFetcher`). */
  fetcher: Pick<IFetcher, "fetchAddressUTxOs">;
  /** A transaction's outputs, spent or not. */
  outputs: Pick<IFetcher, "fetchUTxOs">;
  submitter: Pick<ISubmitter, "submitTx">;
  /** The chain's time, POSIX ms. */
  now: () => Promise<number>;
};

/** What the chain says about an order now. */
export type OrderFacts =
  | { kind: "closed" }
  | { kind: "reserved"; agreement: Agreement; byThisOrder: boolean }
  | {
      kind: "live";
      agreement: Agreement;
      treasury: PartyTreasury | "unknown" | "gone";
      /** The other inputs and the collateral, resolved. One the chain does not know is left out. */
      spent: UTxO[];
      /** Whether all of those are still unspent. */
      payerFundsThere: boolean;
      now: number;
    };

const refKey = (ref: OutRef) => `${ref.txHash}#${ref.outputIndex}`;

/** The outputs of a transaction; none when the chain does not know it. */
async function outputsOf(outputs: OrderSource["outputs"], txHash: string): Promise<UTxO[]> {
  try {
    return await outputs.fetchUTxOs(txHash);
  } catch (error) {
    // Koios answers no rows, which Mesh fails to read and throws as "{}".
    if (httpStatus(error) === 404 || error === "{}") return [];
    throw error;
  }
}

/** Read what the order is checked against. Throws if the chain cannot be read. */
export async function readOrder(source: OrderSource, request: SigningRequest): Promise<OrderFacts> {
  const { cofi, fetcher } = source;
  const held = await fetcher.fetchAddressUTxOs(cofi.address, cofi.policyId + request.agreementId);
  const agreement = held
    .map((u) => agreementFromUtxo(u, cofi.policyId))
    .find((a) => a?.datum.agreementId === request.agreementId);
  if (agreement === undefined || agreement === null) return { kind: "closed" };
  const party = agreement.datum.parties[request.partyIx];
  if (party?.deposited) {
    return { kind: "reserved", agreement, byThisOrder: agreement.utxo.input.txHash === txIdOf(request.tx) };
  }

  const { networkId } = networkConfig(source.network);
  const refs = outRefsOf(request.tx);
  const [treasury, now] = await Promise.all([
    party === undefined
      ? ("unknown" as const)
      : fetchPartyTreasury(fetcher, party, plutusV3ScriptsOf(request.tx), networkId),
    source.now(),
  ]);
  const known = new Set([agreement.utxo, ...(typeof treasury === "string" ? [] : [treasury.walletUtxo])].map((u) => refKey(u.input)));
  const wanted = new Set([...refs.inputs, ...refs.collateral].map(refKey).filter((ref) => !known.has(ref)));
  const txHashes = [...new Set([...wanted].map((ref) => ref.split("#")[0]!))];
  const spent = (await Promise.all(txHashes.map((hash) => outputsOf(source.outputs, hash))))
    .flat()
    .filter((u) => wanted.has(refKey(u.input)));
  // A provider answers an output by its reference even after it was spent:
  // whether it is still there is asked of its address.
  const addresses = [...new Set(spent.map((u) => u.output.address))];
  const there = new Set(
    (await Promise.all(addresses.map((address) => fetcher.fetchAddressUTxOs(address)))).flat().map((u) => refKey(u.input)),
  );
  return {
    kind: "live",
    agreement,
    treasury,
    spent,
    payerFundsThere: [...wanted].every((ref) => there.has(ref)),
    now,
  };
}

// ---------------------------------------------------------------------------
// The review

/** Why an order that was good can no longer go through. */
export type OrderStale = "closed" | "expired" | "agreement-changed" | "treasury-changed" | "payer-moved";

export type OrderProblemCode =
  | DepositProblemCode
  /** The script in the transaction is not the library's Smart Wallet the agreement names. */
  | "treasury"
  /** It holds a signature that does not verify or is not needed: the ledger would refuse it. */
  | "signatures"
  /** Whoever pays the network fee has not signed: no link of this app is like that. */
  | "payer-unsigned"
  /** The agreement would refund to the treasury's own address, where the money would be lost (spec §9.4). */
  | "refund-address";

/** What the connected wallet is to the order. */
export type SignerAccess =
  | { kind: "no-wallet" }
  /** It pays the network fee and has signed: it started the order. */
  | { kind: "initiator" }
  | { kind: "can-sign"; signer: string }
  | { kind: "signed" }
  /** A member, but not one of those this order names. */
  | { kind: "not-chosen" }
  | { kind: "not-member" };

export type OpenReview = {
  kind: "open";
  agreement: Agreement;
  summary: DepositSummary;
  treasury: PartyTreasury;
  status: SignatureStatus;
  access: SignerAccess;
  /** Whether the connected wallet's signature is the last one needed. */
  completes: boolean;
};

export type OrderReview =
  /** The party has reserved, with this order or another: nothing left to do. */
  | { kind: "done"; agreement: Agreement; txHash?: string }
  | { kind: "stale"; reason: OrderStale }
  | { kind: "refused"; problems: OrderProblemCode[] }
  | OpenReview;

const refused = (...problems: OrderProblemCode[]): OrderReview => ({ kind: "refused", problems: [...new Set(problems)] });

/**
 * Judge an order against the chain, for the wallet holding `keyHashes` (null
 * without one). `network` gives the slot clock. Anything but "open" means nobody may sign or send it.
 */
export async function reviewOrder(
  network: NetworkInput,
  request: SigningRequest,
  facts: OrderFacts,
  keyHashes: string[] | null,
): Promise<OrderReview> {
  if (facts.kind === "closed") return { kind: "stale", reason: "closed" };
  if (facts.kind === "reserved") {
    return {
      kind: "done",
      agreement: facts.agreement,
      ...(facts.byThisOrder && { txHash: facts.agreement.utxo.input.txHash }),
    };
  }
  const { agreement, treasury, spent, now } = facts;
  const party = agreement.datum.parties[request.partyIx];
  if (party === undefined) return refused("party");
  try {
    const validUntil = validUntilOf(request.tx, network);
    if (validUntil !== undefined && validUntil <= now) return { kind: "stale", reason: "expired" };
    const refs = outRefsOf(request.tx);
    const inputs = new Set(refs.inputs.map(refKey));
    if (!inputs.has(refKey(agreement.utxo.input))) return { kind: "stale", reason: "agreement-changed" };
    if (treasury === "unknown") return refused("treasury");
    if (
      treasury === "gone" ||
      !inputs.has(refKey(treasury.walletUtxo.input)) ||
      // Its rule was changed: the Settings UTxO the transaction reads is gone.
      !refs.references.some((ref) => refKey(ref) === refKey(treasury.settingsUtxo.input))
    ) {
      return { kind: "stale", reason: "treasury-changed" };
    }
    const refund = party.refundTo.paymentCredential;
    if (refund.type === "script" && refund.hash === party.walletPolicy) return refused("refund-address");

    const { rule } = treasury;
    const own = keyHashes ?? [];
    const expected = {
      network,
      cofiAddress: agreement.utxo.output.address,
      agreement,
      partyIx: request.partyIx,
      walletUtxo: treasury.walletUtxo,
      rule,
      spent,
      now,
    };
    let inspection = inspectDeposit(request.tx, { ...expected, ownKeyHashes: own });
    let pays = false;
    if (!inspection.ok && inspection.problems.every((p) => p.code === "own-funds")) {
      // It spends from the connected wallet. That is fine only for whoever
      // started it, which its own signature as the payer proves.
      const withoutOwn = inspectDeposit(request.tx, expected);
      if (withoutOwn.ok) {
        const { payerPending } = await signatureStatus(request.tx, rule, withoutOwn.summary.payerKeyHashes);
        if (!payerPending.some((k) => own.includes(k))) {
          pays = true;
          inspection = withoutOwn;
        }
      }
    }
    if (!inspection.ok) return refused(...inspection.problems.map((p) => p.code));

    const { summary } = inspection;
    const status = await signatureStatus(request.tx, rule, summary.payerKeyHashes);
    if (status.invalid.length > 0 || status.unexpected.length > 0) return refused("signatures");
    // This alone already keeps a link from spending a co-signer's funds, even
    // at an address the wallet did not list: every payer must have signed.
    if (status.payerPending.length > 0) return refused("payer-unsigned");
    if (!facts.payerFundsThere) return { kind: "stale", reason: "payer-moved" };

    const signer = status.pending.find((k) => own.includes(k));
    const access: SignerAccess =
      keyHashes === null
        ? { kind: "no-wallet" }
        : pays
          ? { kind: "initiator" }
          : signer !== undefined
            ? { kind: "can-sign", signer }
            : status.signed.some((k) => own.includes(k))
              ? { kind: "signed" }
              : rule.members.some((k) => own.includes(k))
                ? { kind: "not-chosen" }
                : { kind: "not-member" };
    return {
      kind: "open",
      agreement,
      summary,
      treasury,
      status,
      access,
      completes: access.kind === "can-sign" && status.pending.every((k) => own.includes(k)),
    };
  } catch {
    // An address or a slot that cannot be read: not a deposit this app makes.
    return refused("transaction");
  }
}

// ---------------------------------------------------------------------------
// Signing, merging and sending

export type SigningPhase = "checking" | "signing" | "sending";

/** The chain no longer allows what was asked: nothing was signed or sent. */
export type Blocked = { kind: "blocked"; facts: OrderFacts; review: OrderReview };

export type SignResult =
  | { kind: "signed"; request: SigningRequest; payload: string; status: SignatureStatus }
  | Blocked;

/**
 * Check the order again with fresh reads, have the wallet sign it without
 * sending it (CIP-30 `signTx(tx, true)`) and add its signature. The wallet's
 * keys are read again too: its account may have changed.
 */
export async function signOrder(
  source: OrderSource,
  request: SigningRequest,
  api: WalletApi,
  onPhase: (phase: SigningPhase) => void,
): Promise<SignResult> {
  onPhase("checking");
  const [facts, account] = await Promise.all([readOrder(source, request), readAccount(api)]);
  const review = await reviewOrder(source.clock ?? source.network, request, facts, account?.keyHashes ?? null);
  if (review.kind !== "open" || review.access.kind !== "can-sign") return { kind: "blocked", facts, review };

  onPhase("signing");
  const witnesses = await api.signTx(request.tx, true, false);
  const { payerKeyHashes } = review.summary;
  // It verifies each signature and that the transaction's id does not change.
  const { tx } = await collectWitnesses(request.tx, witnesses, payerKeyHashes);
  const { rule } = review.treasury;
  const status = await signatureStatus(tx, rule, payerKeyHashes);
  if (!status.signed.includes(review.access.signer)) {
    throw new Error(t({
      es: "Tu wallet respondió sin la firma de miembro. No se agregó nada: probá de nuevo.",
      en: "Your wallet answered without the member's signature. Nothing was added: try again.",
      pt: "Sua carteira respondeu sem a assinatura de membro. Nada foi adicionado: tente de novo.",
      fr: "Votre portefeuille a répondu sans la signature de membre. Rien n'a été ajouté : réessayez.",
      it: "Il tuo wallet ha risposto senza la firma di membro. Non è stato aggiunto nulla: riprova.",
    }));
  }
  const signed: SigningRequest = { ...request, threshold: rule.threshold, tx };
  return { kind: "signed", request: signed, payload: encodeRequest(signed), status };
}

/**
 * Check a fully signed order again with fresh reads and send it as it is. When
 * the network refuses it because this same order is already in (sent from
 * another tab, or by someone else with the link), it counts as sent.
 */
export async function submitOrder(
  source: OrderSource,
  request: SigningRequest,
  onPhase: (phase: SigningPhase) => void,
): Promise<{ kind: "sent"; txHash: string } | Blocked> {
  onPhase("checking");
  const facts = await readOrder(source, request);
  const review = await reviewOrder(source.clock ?? source.network, request, facts, null);
  if (review.kind !== "open" || !review.status.ready) return { kind: "blocked", facts, review };
  onPhase("sending");
  try {
    await submitSigned(source.submitter, request.tx);
  } catch (error) {
    const after = await readOrder(source, request).catch(() => null);
    if (after?.kind !== "reserved" || !after.byThisOrder) throw error;
  }
  return { kind: "sent", txHash: review.summary.txId };
}

export type MergeResult =
  | { kind: "merged"; request: SigningRequest; payload: string; added: string[] }
  /** The other link has no signature this one lacks. */
  | { kind: "nothing-new" }
  | { kind: "error"; reason: "damaged" | "version" | "network" | "other-order" | "signatures" };

/**
 * Add to an order the signatures of another link of the same order, when two
 * people signed the same link separately. `text` is the link, or its payload.
 */
export async function mergeLink(
  request: SigningRequest,
  text: string,
  payerKeys: string[],
): Promise<MergeResult> {
  const trimmed = text.trim();
  const other = readLink(/#\/firmar\/([A-Za-z0-9_-]+)$/.exec(trimmed)?.[1] ?? trimmed, request.network);
  if (!other.ok) return { kind: "error", reason: other.reason };
  if (other.txId !== txIdOf(request.tx)) return { kind: "error", reason: "other-order" };
  try {
    const { tx, added } = await collectWitnesses(request.tx, other.request.tx, payerKeys);
    if (added.length === 0) return { kind: "nothing-new" };
    const merged = { ...request, tx };
    return { kind: "merged", request: merged, payload: encodeRequest(merged), added };
  } catch {
    return { kind: "error", reason: "signatures" };
  }
}
