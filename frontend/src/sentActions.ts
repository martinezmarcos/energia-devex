import type { PendingStorage } from "./pendingSignatures";

// The last transaction sent on each agreement from this browser, until the
// list shows its effect: a reload in between must not look as if nothing had
// been sent. A convenience only: a broken record is ignored.

export const SENT_KEY = "cofi.sent";

/**
 * After this long without an effect, the transaction is taken as lost. Its
 * validity is 3 minutes (`TX_TTL_MS`), plus a margin for the provider to show
 * the block.
 */
export const SENT_WAIT_MS = 4 * 60_000;

export type SentAction = {
  kind: "deposit" | "settle" | "refund";
  /** The party that reserves, for a deposit. */
  partyIx?: number;
  txHash: string;
  /** Milliseconds since the epoch. */
  at: number;
};

function readAll(storage: PendingStorage): Record<string, SentAction> {
  try {
    const stored: unknown = JSON.parse(storage.getItem(SENT_KEY) ?? "{}");
    if (typeof stored !== "object" || stored === null || Array.isArray(stored)) return {};
    return Object.fromEntries(
      Object.entries(stored).filter(([, v]) => {
        const s = v as Partial<SentAction> | null;
        return (
          typeof s === "object" && s !== null &&
          typeof s.txHash === "string" && typeof s.at === "number" &&
          (s.kind === "settle" || s.kind === "refund" || (s.kind === "deposit" && typeof s.partyIx === "number"))
        );
      }),
    ) as Record<string, SentAction>;
  } catch {
    return {};
  }
}

function writeAll(storage: PendingStorage, all: Record<string, SentAction>): void {
  try {
    storage.setItem(SENT_KEY, JSON.stringify(all));
  } catch {
    // Storage full or refused: the screen still shows it until a reload.
  }
}

/** What was sent on this agreement and may still land. */
export function loadSent(storage: PendingStorage, agreementId: string, now: number): SentAction | null {
  const sent = readAll(storage)[agreementId];
  return sent !== undefined && now - sent.at < SENT_WAIT_MS ? sent : null;
}

/** Keep it, dropping the expired ones of other agreements. */
export function saveSent(storage: PendingStorage, agreementId: string, sent: SentAction): void {
  const live = Object.entries(readAll(storage)).filter(([, s]) => sent.at - s.at < SENT_WAIT_MS);
  writeAll(storage, { ...Object.fromEntries(live), [agreementId]: sent });
}

export function dropSent(storage: PendingStorage, agreementId: string): void {
  const { [agreementId]: _, ...rest } = readAll(storage);
  writeAll(storage, rest);
}
