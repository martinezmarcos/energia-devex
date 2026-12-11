import type { DemoTreasury } from "./deployment";
import type { TreasuryRule } from "./organizations";
import {
  type AgreementDatum,
  type AgreementHistory,
  type AgreementStatus,
  agreementStatus,
  partyLetter,
  type PlutusAddress,
} from "./protocol/agreements";
import { protocolFee } from "./protocol/cofi";

// The detail screen, apart from React: what an agreement shows (progress, each
// party, the countdown), who may reserve, what a failed transaction means, and
// the receipt once the agreement is closed. Pure.

const TREASURY_NAMES: Record<string, string> = { sponsor: "Patrocinador", community: "Comunidad" };

/** How the app names a treasury of the deployment. */
export const treasuryName = (role: string): string => TREASURY_NAMES[role] ?? role;

export type PartyView = {
  index: number;
  letter: string;
  /** The deployment's treasury paying this share, if it is one. */
  treasury: DemoTreasury | undefined;
  name: string;
  amount: bigint;
  fee: bigint;
  /** What the party deposits: `amount + fee`. */
  deposit: bigint;
  deposited: boolean;
};

export type AgreementView = {
  status: AgreementStatus;
  /** The invoice total: what the supplier is paid on Settle. */
  total: bigint;
  /** The part of the total already reserved (the shares deposited, fees apart). */
  reserved: bigint;
  fee: bigint;
  parties: PartyView[];
  /** Until the deadline, in ms; 0 or less once it has passed. */
  remainingMs: number;
};

export function agreementView(datum: AgreementDatum, treasuries: DemoTreasury[], now: number): AgreementView {
  const parties = datum.parties.map((p, index): PartyView => {
    const treasury = treasuries.find((t) => t.policyId === p.walletPolicy && t.nftName === p.walletNft);
    return {
      index,
      letter: partyLetter(index),
      treasury,
      name: treasury === undefined ? "Smart Wallet" : treasuryName(treasury.role),
      amount: p.amount,
      fee: p.fee,
      deposit: p.amount + p.fee,
      deposited: p.deposited,
    };
  });
  const total = parties.reduce((sum, p) => sum + p.amount, 0n);
  return {
    status: agreementStatus(datum, now),
    total,
    reserved: parties.reduce((sum, p) => sum + (p.deposited ? p.amount : 0n), 0n),
    fee: protocolFee(total, datum.feeBps, datum.feeMin),
    parties,
    remainingMs: datum.deadline - now,
  };
}

/** "2 d 03:04:05", "03:04:05", or "00:00:00" once the time is up. */
export function formatCountdown(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const days = Math.floor(total / 86_400);
  const pad = (n: number) => String(n).padStart(2, "0");
  const clock = `${pad(Math.floor((total % 86_400) / 3600))}:${pad(Math.floor((total % 3600) / 60))}:${pad(total % 60)}`;
  return days > 0 ? `${days} d ${clock}` : clock;
}

/** Whether the connected wallet can reserve a share, and with which key; or why not. */
export type ReserveAccess =
  | { ok: true; signer: string }
  | { ok: false; reason: string };

/**
 * Reserving pays from the party's Smart Wallet, so it needs that treasury's
 * signature. The app signs with one key, the connected wallet's: it is enough
 * for a treasury that needs one signature (the demo's are 1-of-1).
 */
export function reserveAccess(
  party: Pick<PartyView, "treasury">,
  rule: TreasuryRule | "loading" | "unreadable" | undefined,
  keyHashes: string[] | null,
): ReserveAccess {
  if (keyHashes === null) return { ok: false, reason: "Conectá la wallet de un miembro de esta tesorería." };
  if (party.treasury?.wallet === undefined) {
    return { ok: false, reason: "Esta tesorería no está en el despliegue: reservá desde su propia herramienta." };
  }
  if (rule === undefined || rule === "loading") return { ok: false, reason: "Verificando los miembros de la tesorería…" };
  if (rule === "unreadable") return { ok: false, reason: "No se pudo leer la tesorería en la red. La app vuelve a probar sola." };
  const signer = keyHashes.find((k) => rule.members.includes(k));
  if (signer === undefined) return { ok: false, reason: "Tu wallet no es miembro de esta tesorería." };
  if (rule.threshold > 1) {
    return { ok: false, reason: `Esta tesorería pide ${rule.threshold} firmas; desde la app se firma con una sola.` };
  }
  return { ok: true, signer };
}

/**
 * Whether a failed transaction lost a race: someone else spent the agreement
 * UTxO first (a reservation, a settlement, a refund), so the state it was built
 * from is gone.
 */
export function isContention(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  if (code === "UTXO_NOT_FOUND") return true;
  const message =
    error instanceof Error ? error.message : typeof error === "string" ? error : JSON.stringify(error ?? "");
  return /BadInputsUTxO|is not live|has already deposited|already (been )?spent|UTxO.*not found|cannot settle/i.test(
    message,
  );
}

// ---------------------------------------------------------------------------
// Receipt

export type ReceiptLine = {
  label: string;
  /** The datum's address; the screen turns it into bech32. */
  address: PlutusAddress;
  quantity: bigint;
  /** For a refund: the party's part of the fee, returned with its share. */
  fee?: bigint;
};

export type Receipt = {
  kind: "paid" | "refunded";
  txHash: string;
  /** POSIX ms. */
  blockTime: number;
  terms: AgreementDatum;
  lines: ReceiptLine[];
};

/**
 * The receipt of a closed agreement, from its history: on Settle the supplier
 * gets the invoice total and the fee address the fee; on Refund each party
 * that deposited gets `amount + fee_i` back. Null while it is live.
 */
export function receiptOf(history: AgreementHistory): Receipt | null {
  const close = history.events.at(-1);
  if (history.outcome === "live" || close === undefined || (close.kind !== "settle" && close.kind !== "refund")) {
    return null;
  }
  const { terms } = history;
  const total = terms.parties.reduce((sum, p) => sum + p.amount, 0n);
  const fee = protocolFee(total, terms.feeBps, terms.feeMin);
  const lines: ReceiptLine[] =
    history.outcome === "paid"
      ? [
          { label: "Proveedor: total de la factura", address: terms.supplier, quantity: total },
          ...(fee > 0n ? [{ label: "Comisión del protocolo", address: terms.feeAddress, quantity: fee }] : []),
        ]
      : terms.parties.flatMap((p, i) =>
          p.deposited
            ? [{ label: `Devolución a la parte ${partyLetter(i)}`, address: p.refundTo, quantity: p.amount + p.fee, fee: p.fee }]
            : [],
        );
  return { kind: history.outcome, txHash: close.txHash, blockTime: close.blockTime, terms, lines };
}
