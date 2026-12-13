import type { UTxO } from "@meshsdk/core";

import type { WalletApi } from "./wallet";

// A browser wallet takes a while to notice a transaction, sometimes minutes
// (Lace), and meanwhile it offers funds that are already spent. A transaction
// built on them never lands: the network refuses it, or takes it and drops it.
// So what the wallet offers is compared with the chain before it pays.

/** Reads the chain's UTxOs at an address. */
export type UtxoReader = { fetchAddressUTxOs(address: string): Promise<UTxO[]> };

/** What every step needs at most apart from a deposit: the UTxOs it makes, the fee and the collateral. */
export const PAYER_RESERVE = 20_000_000n;

/** Below this not even the fee and its collateral are sure to be covered. */
const TOO_LITTLE = 5_000_000n;

/** Providers page their answers: from here on, one missing from the list may be on the next page. */
const FULL_PAGE = 1_000;
const MAX_ADDRESSES = 5;

const refOf = (utxo: UTxO) => `${utxo.input.txHash}#${utxo.input.outputIndex}`;

export const lovelaceIn = (utxos: UTxO[]): bigint =>
  utxos.reduce((sum, u) => sum + BigInt(u.output.amount.find((a) => a.unit === "lovelace")?.quantity ?? 0), 0n);

/**
 * Inputs of what this page sent, until when they are held. Until its block,
 * neither the wallet nor the chain says they are spent.
 */
const held = new Map<string, number>();
const HOLD_MS = 4 * 60_000;
const listeners = new Set<() => void>();

/** Call after sending a transaction, with its inputs. */
export function markSpent(inputs: Iterable<{ txHash: string; outputIndex: number }>, now = Date.now()): void {
  for (const { txHash, outputIndex } of inputs) held.set(`${txHash}#${outputIndex}`, now + HOLD_MS);
  for (const listener of listeners) listener();
}

/** Told each time this page sends a transaction. */
export function onSpent(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

const isHeld = (ref: string) => (held.get(ref) ?? 0) > Date.now();

/** The wallet still offers only funds that are spent. */
export class WalletBehindError extends Error {
  readonly code = "WALLET_BEHIND";
  constructor() {
    super("the wallet has not caught up with the chain yet");
  }
}

/** The chain's UTxOs at these addresses, or null when it cannot tell. */
async function onChain(reader: UtxoReader, addresses: string[]): Promise<UTxO[] | null> {
  const unique = [...new Set(addresses)];
  if (unique.length === 0 || unique.length > MAX_ADDRESSES) return null;
  try {
    const lists = await Promise.all(unique.map((address) => reader.fetchAddressUTxOs(address)));
    return lists.some((list) => list.length >= FULL_PAGE) ? null : lists.flat();
  } catch {
    return null;
  }
}

/** The balance on the chain of a wallet's addresses; null if it cannot be read or there are too many. */
export async function chainBalance(reader: UtxoReader, addresses: string[]): Promise<bigint | null> {
  const utxos = await onChain(reader, addresses);
  return utxos === null ? null : lovelaceIn(utxos);
}

export type FreshOptions = {
  /** Lovelace the transaction may need: with less than this unspent, the wallet is waited for. */
  enough?: bigint;
  timeoutMs?: number;
  everyMs?: number;
};

/**
 * The connected wallet as the payer of a transaction, without the UTxOs the
 * chain says are spent. If too little is left without them, it waits for the
 * wallet to catch up. It never adds a UTxO the wallet does not list yet: the
 * wallet might not sign for it. If the chain cannot be read, the wallet is
 * taken at its word.
 */
export function freshPayer(
  api: WalletApi,
  reader: UtxoReader,
  { enough = PAYER_RESERVE, timeoutMs = 120_000, everyMs = 3_000 }: FreshOptions = {},
): WalletApi {
  const getUtxos = async (): Promise<UTxO[]> => {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const offered = await api.getUtxos();
      const chain = await onChain(reader, offered.map((u) => u.output.address));
      const unspent = chain === null ? null : new Set(chain.map(refOf));
      const usable = offered.filter((u) => !isHeld(refOf(u)) && (unspent === null || unspent.has(refOf(u))));
      // Nothing spent among them: the wallet is up to date, however little it has.
      if (usable.length === offered.length || lovelaceIn(usable) >= enough) return usable;
      if (Date.now() >= deadline) {
        if (lovelaceIn(usable) < TOO_LITTLE) throw new WalletBehindError();
        return usable;
      }
      await new Promise((resolve) => setTimeout(resolve, everyMs));
    }
  };
  return {
    getNetworkId: () => api.getNetworkId(),
    getChangeAddress: () => api.getChangeAddress(),
    getUsedAddresses: () => api.getUsedAddresses(),
    getUnusedAddresses: () => api.getUnusedAddresses(),
    getLovelace: () => api.getLovelace(),
    getUtxos,
    signTx: (...args) => api.signTx(...args),
  };
}
