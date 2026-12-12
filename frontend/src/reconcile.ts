import type { CurrencyInfo } from "./amounts";
import type { Receipt } from "./detailView";
import { t } from "./i18n";
import type { AgreementDatum, AgreementHistory } from "./protocol/agreements";
import { partyLetter } from "./protocol/agreements";

// The receipt for the books: a closed agreement as a CSV an accountant can
// reconcile against the invoice. One row per movement (opening, each share
// reserved, each payout of the closing transaction) with its date, amount and
// transaction, above a short header naming the agreement and its invoice.

type Address = AgreementDatum["supplier"];

export type ReceiptCsvInput = {
  history: AgreementHistory;
  receipt: Receipt;
  info: Pick<CurrencyInfo, "label" | "decimals">;
  /** The party's name as the screen shows it (its treasury), by index. */
  partyName: (index: number) => string;
  /** An address as people read it (bech32). */
  address: (address: Address) => string;
  /** The explorer's page for a transaction. */
  txUrl: (txHash: string) => string;
};

/** A quantity in the currency's units, with a point and no grouping: "1234.5". */
export function plainAmount(quantity: bigint, decimals: number): string {
  const negative = quantity < 0n;
  const digits = (negative ? -quantity : quantity).toString().padStart(decimals + 1, "0");
  const whole = digits.slice(0, digits.length - decimals);
  const fraction = decimals === 0 ? "" : digits.slice(-decimals).replace(/0+$/, "");
  return `${negative ? "-" : ""}${whole}${fraction === "" ? "" : `.${fraction}`}`;
}

/** UTC, sortable and unambiguous in any spreadsheet: "2026-12-12 18:05:09". */
const utc = (time: number): string => new Date(time).toISOString().slice(0, 19).replace("T", " ");

const cell = (value: string): string => (/[",\r\n]/.test(value) ? `"${value.replace(/"/g, '""')}"` : value);
const row = (values: string[]): string => values.map(cell).join(",");

export function receiptCsv({ history, receipt, info, partyName, address, txUrl }: ReceiptCsvInput): string {
  const amount = (quantity: bigint) => plainAmount(quantity, info.decimals);
  const header = [
    [t({ es: "Acuerdo", en: "Agreement", pt: "Acordo", fr: "Accord", it: "Accordo" }), history.agreementId],
    [
      t({
        es: "Factura (huella SHA-256)",
        en: "Invoice (SHA-256 fingerprint)",
        pt: "Fatura (impressão digital SHA-256)",
        fr: "Facture (empreinte SHA-256)",
        it: "Fattura (impronta SHA-256)",
      }),
      history.terms.invoiceHash,
    ],
    [
      t({ es: "Resultado", en: "Outcome", pt: "Resultado", fr: "Résultat", it: "Esito" }),
      receipt.lines.length === 0
        ? t({
            es: "Cerrado sin reservas",
            en: "Closed with no reserves",
            pt: "Fechado sem reservas",
            fr: "Clôturé sans réserves",
            it: "Chiuso senza riserve",
          })
        : receipt.kind === "paid"
        ? t({ es: "Factura pagada", en: "Invoice paid", pt: "Fatura paga", fr: "Facture payée", it: "Fattura pagata" })
        : t({
            es: "Reservas devueltas",
            en: "Reserves refunded",
            pt: "Reservas devolvidas",
            fr: "Réserves remboursées",
            it: "Riserve rimborsate",
          }),
    ],
    [
      t({
        es: "Pagos verificados en la cadena",
        en: "Payments verified on chain",
        pt: "Pagamentos verificados na blockchain",
        fr: "Paiements vérifiés sur la chaîne",
        it: "Pagamenti verificati sulla catena",
      }),
      receipt.verified
        ? t({ es: "Sí", en: "Yes", pt: "Sim", fr: "Oui", it: "Sì" })
        : t({ es: "No", en: "No", pt: "Não", fr: "Non", it: "No" }),
    ],
    [t({ es: "Moneda", en: "Currency", pt: "Moeda", fr: "Devise", it: "Valuta" }), info.label],
  ];

  const columns = [
    t({ es: "Fecha (UTC)", en: "Date (UTC)", pt: "Data (UTC)", fr: "Date (UTC)", it: "Data (UTC)" }),
    t({ es: "Movimiento", en: "Movement", pt: "Movimento", fr: "Mouvement", it: "Movimento" }),
    t({ es: "Parte", en: "Party", pt: "Parte", fr: "Partie", it: "Parte" }),
    t({ es: "Dirección", en: "Address", pt: "Endereço", fr: "Adresse", it: "Indirizzo" }),
    t({ es: "Monto", en: "Amount", pt: "Valor", fr: "Montant", it: "Importo" }),
    t({ es: "Transacción", en: "Transaction", pt: "Transação", fr: "Transaction", it: "Transazione" }),
    t({ es: "Explorador", en: "Explorer", pt: "Explorador", fr: "Explorateur", it: "Explorer" }),
  ];

  const movements: string[][] = [];
  for (const event of history.events) {
    const when = utc(event.blockTime);
    if (event.kind === "open") {
      movements.push([
        when,
        t({
          es: "Apertura del acuerdo",
          en: "Agreement opened",
          pt: "Abertura do acordo",
          fr: "Ouverture de l'accord",
          it: "Apertura dell'accordo",
        }),
        "",
        "",
        "",
        event.txHash,
        txUrl(event.txHash),
      ]);
    } else if (event.kind === "deposit") {
      const party = event.datum.parties[event.partyIx];
      movements.push([
        when,
        t({
          es: "Reserva de la parte (con su comisión)",
          en: "Share reserved (with its fee)",
          pt: "Reserva da parte (com sua taxa)",
          fr: "Part réservée (avec sa commission)",
          it: "Quota riservata (con la sua commissione)",
        }),
        `${partyLetter(event.partyIx)} · ${partyName(event.partyIx)}`,
        "",
        party === undefined ? "" : amount(party.amount + party.fee),
        event.txHash,
        txUrl(event.txHash),
      ]);
    }
  }
  // The closing transaction's payouts, as the receipt states them; with none
  // (nobody had reserved), the closing itself.
  if (receipt.lines.length === 0) {
    movements.push([
      utc(receipt.blockTime),
      t({
        es: "Cierre sin reservas que devolver",
        en: "Closed with no reserves to refund",
        pt: "Fechamento sem reservas a devolver",
        fr: "Clôture sans réserves à rembourser",
        it: "Chiusura senza riserve da rimborsare",
      }),
      "",
      "",
      "",
      receipt.txHash,
      txUrl(receipt.txHash),
    ]);
  }
  for (const line of receipt.lines) {
    movements.push([
      utc(receipt.blockTime),
      line.label,
      "",
      address(line.address),
      amount(line.quantity),
      receipt.txHash,
      txUrl(receipt.txHash),
    ]);
  }

  return [...header.map(row), "", row(columns), ...movements.map(row)].join("\r\n") + "\r\n";
}

/** The file's name: "confi-<first 8 of the agreement id>.csv". */
export const receiptFileName = (agreementId: string): string => `confi-${agreementId.slice(0, 8)}.csv`;

/** Hand the CSV to the browser as a download. The BOM lets Excel read it as UTF-8. */
export function downloadCsv(csv: string, fileName: string): void {
  const url = URL.createObjectURL(new Blob(["﻿", csv], { type: "text/csv;charset=utf-8" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = fileName;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1_000);
}
