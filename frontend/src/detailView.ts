import type { DemoTreasury } from "./deployment";
import type { TreasuryRule } from "./organizations";
import {
  addressToBech32,
  type AgreementDatum,
  type AgreementHistory,
  type AgreementStatus,
  agreementStatus,
  partyLetter,
  type PlutusAddress,
} from "./protocol/agreements";
import { currencyUnit, protocolFee } from "./protocol/cofi";
import { t } from "./i18n";

// The detail screen, apart from React: what an agreement shows (progress, each
// party, the countdown), who may reserve, what a failed transaction means, and
// the receipt once the agreement is closed. Pure.

const treasuryNames = (): Record<string, string> => ({
  sponsor: t({
    es: "Patrocinador",
    en: "Sponsor",
    pt: "Patrocinador",
    fr: "Sponsor",
    it: "Sponsor",
  }),
  community: t({
    es: "Comunidad",
    en: "Community",
    pt: "Comunidade",
    fr: "Communauté",
    it: "Comunità",
  }),
});

/** How the app names a treasury of the deployment. */
export const treasuryName = (role: string): string => treasuryNames()[role] ?? role;

/** How the app names a treasury: the name given to it, or the demo's. */
export const treasuryLabel = (treasury: Pick<DemoTreasury, "role" | "name">): string =>
  treasury.name ?? treasuryName(treasury.role);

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
      name: treasury === undefined ? "Smart Wallet" : treasuryLabel(treasury),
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

/**
 * Whether the connected wallet can reserve a share, and with which key; or why
 * not. A treasury that needs more than one signature adds `multisig`: the
 * connected member signs first and chooses `threshold - 1` of `others` to
 * sign after it, through a link (./multisig.ts).
 */
export type ReserveAccess =
  | { ok: true; signer: string; multisig?: { threshold: number; others: string[] } }
  | { ok: false; reason: string };

/**
 * Reserving pays from the party's Smart Wallet, so it needs that treasury's
 * signature. A treasury that needs one is signed for at once with the
 * connected wallet's key (the demo's are 1-of-1); one that needs more gets
 * the other signatures through a link.
 */
export function reserveAccess(
  party: Pick<PartyView, "treasury">,
  rule: TreasuryRule | "loading" | "unreadable" | undefined,
  keyHashes: string[] | null,
): ReserveAccess {
  const no = (reason: string): ReserveAccess => ({ ok: false, reason });
  if (keyHashes === null) {
    return no(t({
      es: "Conectá la wallet de un miembro de esta tesorería.",
      en: "Connect the wallet of a member of this treasury.",
      pt: "Conecte a carteira de um membro desta tesouraria.",
      fr: "Connectez le portefeuille d'un membre de cette trésorerie.",
      it: "Collega il wallet di un membro di questa tesoreria.",
    }));
  }
  if (party.treasury?.wallet === undefined) {
    return no(
      t({
        es: "Esta tesorería no está en el despliegue: reservá desde su propia herramienta.",
        en: "This treasury is not in the deployment: reserve from its own tool.",
        pt: "Esta tesouraria não está na implantação: reserve pela ferramenta dela.",
        fr: "Cette trésorerie ne figure pas dans le déploiement : réservez depuis son propre outil.",
        it: "Questa tesoreria non è nel deployment: riserva dal suo strumento.",
      }),
    );
  }
  if (rule === undefined || rule === "loading") {
    return no(t({
      es: "Verificando los miembros de la tesorería…",
      en: "Checking the treasury's members…",
      pt: "Verificando os membros da tesouraria…",
      fr: "Vérification des membres de la trésorerie…",
      it: "Verifica dei membri della tesoreria…",
    }));
  }
  if (rule === "unreadable") {
    return no(
      t({
        es: "No se pudo leer la tesorería en la red. La app vuelve a probar sola.",
        en: "The treasury could not be read on the network. The app tries again by itself.",
        pt: "Não foi possível ler a tesouraria na rede. O app tenta de novo sozinho.",
        fr: "Impossible de lire la trésorerie sur le réseau. L'application réessaie toute seule.",
        it: "Impossibile leggere la tesoreria sulla rete. L'app riprova da sola.",
      }),
    );
  }
  const signer = keyHashes.find((k) => rule.members.includes(k));
  if (signer === undefined) return no(t({
    es: "Tu wallet no es miembro de esta tesorería.",
    en: "Your wallet is not a member of this treasury.",
    pt: "Sua carteira não é membro desta tesouraria.",
    fr: "Votre portefeuille n'est pas membre de cette trésorerie.",
    it: "Il tuo wallet non è membro di questa tesoreria.",
  }));
  if (rule.threshold <= 1) return { ok: true, signer };
  const others = [...new Set(rule.members)].filter((m) => m !== signer);
  if (others.length < rule.threshold - 1) {
    // A rule no set of members can meet: nothing to sign.
    return no(
      t({
        es: `Esta tesorería pide ${rule.threshold} firmas pero tiene ${others.length + 1} miembros: no se puede reservar.`,
        en: `This treasury needs ${rule.threshold} signatures but has ${others.length + 1} members: it cannot reserve.`,
        pt: `Esta tesouraria pede ${rule.threshold} assinaturas mas tem ${others.length + 1} membros: não é possível reservar.`,
        fr: `Cette trésorerie exige ${rule.threshold} signatures mais compte ${others.length + 1} membres : impossible de réserver.`,
        it: `Questa tesoreria richiede ${rule.threshold} firme ma ha ${others.length + 1} membri: non può riservare.`,
      }),
    );
  }
  return { ok: true, signer, multisig: { threshold: rule.threshold, others } };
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
  return /BadInputsUTxO|is not live|has already deposited|already (been )?spent|inputs are spent|already been included|UTxO.*not found|cannot settle/i.test(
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
  /** Whether the closing transaction's tagged outputs pay it. */
  verified: boolean;
};

export type Receipt = {
  kind: "paid" | "refunded";
  txHash: string;
  /** POSIX ms. */
  blockTime: number;
  terms: AgreementDatum;
  lines: ReceiptLine[];
  /**
   * Whether the closing transaction pays every line: its outputs tagged with
   * the agreement id hold, per address, at least what the lines add up to.
   * Only a verified receipt says the invoice was paid or the shares returned.
   * A refund with no lines (nobody had reserved) is verified: nothing was owed.
   */
  verified: boolean;
};

/**
 * The receipt of a closed agreement, from its history: on Settle the supplier
 * gets the invoice total and the fee address the fee; on Refund each party
 * that deposited gets `amount + fee_i` back. Null while it is live.
 */
export function receiptOf(history: AgreementHistory, networkId: number): Receipt | null {
  const close = history.events.at(-1);
  if (history.outcome === "live" || close === undefined || (close.kind !== "settle" && close.kind !== "refund")) {
    return null;
  }
  const { terms } = history;
  const total = terms.parties.reduce((sum, p) => sum + p.amount, 0n);
  const fee = protocolFee(total, terms.feeBps, terms.feeMin);
  const owed: Omit<ReceiptLine, "verified">[] =
    history.outcome === "paid"
      ? [
          { label: t({
            es: "Proveedor: total de la factura",
            en: "Supplier: invoice total",
            pt: "Fornecedor: total da fatura",
            fr: "Fournisseur : total de la facture",
            it: "Fornitore: totale della fattura",
          }), address: terms.supplier, quantity: total },
          ...(fee > 0n ? [{ label: t({
            es: "Comisión del protocolo",
            en: "Protocol fee",
            pt: "Taxa do protocolo",
            fr: "Commission du protocole",
            it: "Commissione del protocollo",
          }), address: terms.feeAddress, quantity: fee }] : []),
        ]
      : terms.parties.flatMap((p, i) =>
          p.deposited
            ? [
                {
                  label: t({
                    es: `Devolución a la parte ${partyLetter(i)}`,
                    en: `Refund to party ${partyLetter(i)}`,
                    pt: `Devolução à parte ${partyLetter(i)}`,
                    fr: `Remboursement à la partie ${partyLetter(i)}`,
                    it: `Rimborso alla parte ${partyLetter(i)}`,
                  }),
                  address: p.refundTo,
                  quantity: p.amount + p.fee,
                  fee: p.fee,
                },
              ]
            : [],
        );

  // What the closing transaction paid each address, in the agreement's currency.
  const unit = currencyUnit(terms.currency);
  const paid = new Map<string, bigint>();
  for (const payout of close.payouts) {
    const quantity = BigInt(payout.amount.find((a) => a.unit === unit)?.quantity ?? "0");
    paid.set(payout.address, (paid.get(payout.address) ?? 0n) + quantity);
  }
  // Lines to one address (the supplier may also be the fee address) add up.
  const keyOf = (address: PlutusAddress): string | null => {
    try {
      return addressToBech32(address, networkId);
    } catch {
      return null;
    }
  };
  const required = new Map<string, bigint>();
  for (const line of owed) {
    const key = keyOf(line.address);
    if (key !== null) required.set(key, (required.get(key) ?? 0n) + line.quantity);
  }
  const lines = owed.map((line): ReceiptLine => {
    const key = keyOf(line.address);
    return { ...line, verified: key !== null && (paid.get(key) ?? 0n) >= required.get(key)! };
  });
  return {
    kind: history.outcome,
    txHash: close.txHash,
    blockTime: close.blockTime,
    terms,
    lines,
    // A refund after nobody reserved owes nothing: there is nothing to check.
    verified: owed.length === 0 ? history.outcome === "refunded" : lines.every((l) => l.verified),
  };
}

// ---------------------------------------------------------------------------
// History lag

/**
 * What the history must show to match the agreement as the list sees it:
 * "closed" once the agreement is gone from the list, its deposit flags ("10"
 * for A reserved and B not) while it is live, "any" while the list is loading.
 * The indexer behind the history can lag behind the UTxO listing.
 */
export type HistoryWanted = "any" | "closed" | string;

export function historyWanted(listLoaded: boolean, live: Pick<AgreementDatum, "parties"> | undefined): HistoryWanted {
  if (!listLoaded) return "any";
  return live === undefined ? "closed" : live.parties.map((p) => (p.deposited ? "1" : "0")).join("");
}

/** Whether a history read is as recent as `wanted`; if not, it is read again. */
export function historyMatches(history: AgreementHistory, wanted: HistoryWanted): boolean {
  if (wanted === "any") return true;
  if (wanted === "closed") return history.outcome !== "live";
  return history.outcome === "live" && history.terms.parties.map((p) => (p.deposited ? "1" : "0")).join("") === wanted;
}

/** Wait before reading a lagging history again: 5 s, doubling, at most a minute. */
export const lagDelay = (tries: number): number => Math.min(5_000 * 2 ** Math.max(0, tries), 60_000);
