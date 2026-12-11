import { type BuiltTx, type IFetcher, type NetworkInput, TxBuilder } from "@meshsdk/core";

import type { ChainProvider } from "./node.js";

// Crash-safe steps for the deploy and the demo (spec/cofi.md §9.7): a step's
// signed transaction is saved under `pending` before it is submitted, and its
// own record is written only once the transaction is on chain. A run that
// stops in between finishes the step with the saved transaction and never
// builds it again, so a lost save can never send a step twice.

/** A step whose transaction is signed and saved, but not confirmed on chain yet. */
export type PendingTx = {
  txHash: string;
  /** The signed transaction, CBOR hex. Public once sent; deleted when the step is confirmed. */
  cbor: string;
  /** ISO 8601, UTC: when the entry was written, right before the first submit. */
  savedAt: string;
  /** ISO 8601, UTC: the end of the transaction's validity, when it has one. */
  validUntil?: string;
  /** Addresses that must list the transaction before the next step (the demo's). */
  landsAt?: string[];
  /** The top-level keys the step writes into the file once its transaction is on chain. */
  patch: Record<string, unknown>;
};

export type PendingTxs = Record<string, PendingTx>;

/** What `sendStep` needs of a signed Mesh `BuiltTx`. */
export type SignedTx = Pick<BuiltTx, "txHash" | "signedTx" | "validity" | "submit">;

type WithPending = { pending?: PendingTxs };

/** The record being written, and how to persist a change to it. */
export type StepStore<R extends WithPending> = {
  current: () => R;
  /** Merge `patch` into the record and persist it. May throw. */
  save: (patch: Partial<R>) => void;
};

export type StepChain = {
  /** Whether the transaction is on chain. An error counts as `false`. */
  isOnChain: (txHash: string) => Promise<boolean>;
  /** Hand a saved signed transaction to the network again. */
  resubmit: (cbor: string) => Promise<void>;
  /** Wait until the entry's transaction is on chain (and at its `landsAt`). Throws on timeout. */
  wait: (entry: PendingTx) => Promise<void>;
  now?: () => Date;
};

const isRejected = (err: unknown) => (err as { code?: unknown } | null)?.code === "REJECTED";

/** `pending` without `key`; undefined when nothing is left, so the key leaves the file. */
function without(pending: PendingTxs | undefined, key: string): PendingTxs | undefined {
  const { [key]: _gone, ...rest } = pending ?? {};
  return Object.keys(rest).length > 0 ? rest : undefined;
}

function confirm<R extends WithPending>(store: StepStore<R>, key: string, entry: PendingTx): void {
  store.save({ ...entry.patch, pending: without(store.current().pending, key) } as Partial<R>);
}

/** Save `tx` as pending, submit it, wait for it, then write `patch` and drop the entry. */
export async function sendStep<R extends WithPending>(opts: {
  key: string;
  tx: SignedTx;
  patch: Partial<R>;
  landsAt?: string[];
  store: StepStore<R>;
  chain: StepChain;
}): Promise<void> {
  const { key, tx, store, chain } = opts;
  if (tx.signedTx === undefined) throw new Error(`The ${key} transaction is not signed`);
  const now = chain.now ?? (() => new Date());
  const until = tx.validity?.until;
  const entry: PendingTx = {
    txHash: tx.txHash,
    cbor: tx.signedTx,
    savedAt: now().toISOString(),
    ...(until !== undefined && { validUntil: new Date(until).toISOString() }),
    ...(opts.landsAt !== undefined && opts.landsAt.length > 0 && { landsAt: opts.landsAt }),
    patch: opts.patch as Record<string, unknown>,
  };
  store.save({ pending: { ...store.current().pending, [key]: entry } } as Partial<R>);

  try {
    await tx.submit();
  } catch (err) {
    // REJECTED: Mesh found that no delivery went through, so the step can be built again.
    // Anything else leaves the outcome unknown, and the entry with it.
    if (isRejected(err)) store.save({ pending: without(store.current().pending, key) } as Partial<R>);
    throw err;
  }
  await chain.wait(entry);
  confirm(store, key, entry);
}

/**
 * Finish the pending step `key`: confirm it if its transaction is on chain,
 * else send the same signed transaction again. Never builds anything. Throws
 * if the network refuses it and it does not appear; `file` names the
 * deployment file in that error.
 */
export async function resumeStep<R extends WithPending>(opts: {
  key: string;
  store: StepStore<R>;
  chain: StepChain;
  file?: string;
}): Promise<"found" | "resent"> {
  const { key, store, chain } = opts;
  const entry = store.current().pending?.[key];
  if (entry === undefined) throw new Error(`No pending ${key} step to resume`);

  if (await chain.isOnChain(entry.txHash)) {
    await chain.wait(entry);
    confirm(store, key, entry);
    return "found";
  }
  try {
    await chain.resubmit(entry.cbor);
  } catch (err) {
    if (!isRejected(err)) throw err;
    // Refused, but it may be in the mempool or in a block the indexer has not seen.
    try {
      await chain.wait(entry);
    } catch {
      const now = chain.now ?? (() => new Date());
      const expired =
        entry.validUntil !== undefined && now() > new Date(entry.validUntil)
          ? ` (it expired at ${entry.validUntil})`
          : "";
      throw new Error(
        `The ${key} transaction ${entry.txHash}, saved by an earlier run, is not on chain and the ` +
          `network refuses it now${expired}: ${(err as Error).message}. Its inputs were spent by ` +
          "another transaction, or its validity ended. Nothing was rebuilt, so nothing is sent " +
          `twice. Check that the step is not on chain, then delete pending["${key}"] from ` +
          `${opts.file ?? "the deployment file"} and run again.`,
      );
    }
    confirm(store, key, entry);
    return "resent";
  }
  await chain.wait(entry);
  confirm(store, key, entry);
  return "resent";
}

/** Whether a transaction is on chain: its outputs are indexed. Errors count as not found. */
export async function txOnChain(chain: Pick<IFetcher, "fetchUTxOs">, txHash: string): Promise<boolean> {
  try {
    return (await chain.fetchUTxOs(txHash)).length > 0;
  } catch {
    return false;
  }
}

/** Sends a saved signed transaction again through `provider`, without reading its inputs. */
export function resubmitter(provider: ChainProvider, network: NetworkInput): (cbor: string) => Promise<void> {
  return async (cbor) => {
    await (await new TxBuilder({ network, provider }).fromCbor(cbor, { blind: true })).submit();
  };
}
