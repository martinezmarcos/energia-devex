import type { Network } from "./config";
import {
  collectWitnesses,
  decodeRequest,
  encodeRequest,
  type SigningRequest,
  spendsOutput,
  txIdOf,
  validUntilOf,
} from "./multisig";
import type { Agreement } from "./protocol/agreements";

// The signing requests a member started in this browser (SCRUM-57), so that
// coming back to the agreement shows the link again to copy. Only the payload
// and when it was made are kept: everything else is read from the payload and
// checked against the chain each time. The record is only a convenience: a
// broken or stale one is dropped, never trusted, and never breaks the screen.

/** Where the requests live in localStorage. */
export const PENDING_KEY = "cofi.pending-signatures";

export type PendingSignature = {
  /** The link's payload (./multisig.ts `encodeRequest`). */
  payload: string;
  /** Milliseconds since the epoch. */
  createdAt: number;
};

/** localStorage in the app, a plain map in the tests. */
export type PendingStorage = Pick<Storage, "getItem" | "setItem">;

/** localStorage, or a store that keeps nothing where the browser refuses it. */
export function browserStorage(): PendingStorage {
  try {
    return window.localStorage;
  } catch {
    return { getItem: () => null, setItem: () => {} };
  }
}

const keyOf = (agreementId: string, partyIx: number) => `${agreementId}:${partyIx}`;

function readAll(storage: PendingStorage): Record<string, PendingSignature> {
  let stored: unknown;
  try {
    // getItem itself throws where storage is refused.
    stored = JSON.parse(storage.getItem(PENDING_KEY) ?? "{}");
  } catch {
    return {};
  }
  if (typeof stored !== "object" || stored === null || Array.isArray(stored)) return {};
  const all: Record<string, PendingSignature> = {};
  for (const [key, value] of Object.entries(stored)) {
    const v = value as Partial<PendingSignature> | null;
    if (
      typeof v === "object" && v !== null &&
      typeof v.payload === "string" && v.payload.length > 0 &&
      typeof v.createdAt === "number" && Number.isFinite(v.createdAt)
    ) {
      all[key] = { payload: v.payload, createdAt: v.createdAt };
    }
  }
  return all;
}

function writeAll(storage: PendingStorage, all: Record<string, PendingSignature>): void {
  try {
    storage.setItem(PENDING_KEY, JSON.stringify(all));
  } catch {
    // Storage full or refused (private mode): the link is still on screen.
  }
}

/** The request kept for this party, if a well-formed one is. */
export function loadPending(storage: PendingStorage, agreementId: string, partyIx: number): PendingSignature | undefined {
  return readAll(storage)[keyOf(agreementId, partyIx)];
}

/** Keep a request, replacing the party's previous one. */
export function savePending(storage: PendingStorage, agreementId: string, partyIx: number, pending: PendingSignature): void {
  writeAll(storage, { ...readAll(storage), [keyOf(agreementId, partyIx)]: pending });
}

export function dropPending(storage: PendingStorage, agreementId: string, partyIx: number): void {
  const all = readAll(storage);
  const key = keyOf(agreementId, partyIx);
  if (!(key in all)) return;
  delete all[key];
  writeAll(storage, all);
}

/** Why a kept request can no longer be signed. */
export type StaleReason = "corrupt" | "other-agreement" | "agreement-changed" | "expired";

export type PendingState =
  | { kind: "valid"; request: SigningRequest; validUntil: number }
  | { kind: "stale"; reason: StaleReason };

/**
 * Whether a kept request can still be signed: it decodes, it is this
 * network's, agreement's and party's, its transaction spends the agreement's
 * current UTxO (any reservation since spent it), and its validity has not
 * ended. Pure.
 */
export function pendingState(
  pending: PendingSignature,
  at: { network: Network; agreement: Agreement; partyIx: number; now: number },
): PendingState {
  let request: SigningRequest;
  let validUntil: number | undefined;
  let current: boolean;
  try {
    request = decodeRequest(pending.payload);
    validUntil = validUntilOf(request.tx, request.network);
    current = spendsOutput(request.tx, at.agreement.utxo.input);
  } catch {
    return { kind: "stale", reason: "corrupt" };
  }
  if (
    request.network !== at.network ||
    request.agreementId !== at.agreement.datum.agreementId ||
    request.partyIx !== at.partyIx
  ) {
    return { kind: "stale", reason: "other-agreement" };
  }
  if (!current || at.agreement.datum.parties[at.partyIx]?.deposited !== false) {
    return { kind: "stale", reason: "agreement-changed" };
  }
  if (validUntil === undefined || validUntil <= at.now) return { kind: "stale", reason: "expired" };
  return { kind: "valid", request, validUntil };
}

// ---------------------------------------------------------------------------
// The signatures gathered on the co-signer's screen, kept per order: a
// signature given after leaving the screen is not lost, and the request of
// whoever started the order here does not fall behind. They are apart from the
// party's request above, which may be another order.

/** Longer than any order is valid (./multisigDeposit.ts `MULTISIG_TTL_MS`). */
const KEPT_MS = 24 * 3_600_000;
const ORDER_KEY = /^order:/;
const orderKeyOf = (txId: string) => `order:${txId}`;

/** `request` with the signatures of a kept payload, if that is the same order. Each one is verified. */
async function withSignaturesOf(request: SigningRequest, kept: PendingSignature | undefined): Promise<SigningRequest> {
  if (kept === undefined) return request;
  try {
    const other = decodeRequest(kept.payload);
    if (txIdOf(other.tx) !== txIdOf(request.tx)) return request;
    const { tx, added } = await collectWitnesses(request.tx, other.tx);
    return added.length === 0 ? request : { ...request, tx };
  } catch {
    return request;
  }
}

/** The order with the signatures this browser kept for it; the same request if there are none to add. */
export function recoverOrder(storage: PendingStorage, request: SigningRequest): Promise<SigningRequest> {
  return withSignaturesOf(request, readAll(storage)[orderKeyOf(txIdOf(request.tx))]);
}

/** Keep the order's signatures, and bring the party's request up to date if it is this same order. */
export async function keepOrder(storage: PendingStorage, request: SigningRequest, now: number): Promise<void> {
  const txId = txIdOf(request.tx);
  const order = await recoverOrder(storage, request);
  const started = loadPending(storage, request.agreementId, request.partyIx);
  const sameOrder = started !== undefined && isOrder(started, txId);
  const all = sameOrder ? await withSignaturesOf(order, started) : order;
  const payload = encodeRequest(all);
  const fresh = Object.entries(readAll(storage)).filter(([key, p]) => !ORDER_KEY.test(key) || p.createdAt > now - KEPT_MS);
  writeAll(storage, {
    ...Object.fromEntries(fresh),
    [orderKeyOf(txId)]: { payload, createdAt: now },
    ...(sameOrder && { [keyOf(request.agreementId, request.partyIx)]: { ...started, payload } }),
  });
}

function isOrder(pending: PendingSignature, txId: string): boolean {
  try {
    return txIdOf(decodeRequest(pending.payload).tx) === txId;
  } catch {
    return false;
  }
}

/** Forget an order that was sent or can no longer be. */
export function dropOrder(storage: PendingStorage, txId: string): void {
  const all = readAll(storage);
  if (!(orderKeyOf(txId) in all)) return;
  delete all[orderKeyOf(txId)];
  writeAll(storage, all);
}
