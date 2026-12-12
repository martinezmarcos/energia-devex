import { describe, expect, it } from "vitest";

import { receiptOf } from "./detailView";
import {
  addressToBech32,
  type AgreementDatum,
  type AgreementHistory,
  type PlutusAddress,
} from "./protocol/agreements";
import { plainAmount, receiptCsv, receiptFileName } from "./reconcile";

const key = (c: string): PlutusAddress => ({ paymentCredential: { type: "key", hash: c.repeat(56) }, stakeCredential: null });
const ID = "9".repeat(56);
const T0 = Date.UTC(2026, 11, 11, 12, 0, 0);

const terms = (deposited: [boolean, boolean]): AgreementDatum => ({
  agreementId: ID,
  invoiceHash: "e".repeat(64),
  supplier: key("5"),
  currency: { policy: "", name: "" },
  parties: [
    { walletPolicy: "1".repeat(56), walletNft: "01", amount: 800_000_000n, fee: 2_000_000n, refundTo: key("6"), deposited: deposited[0] },
    { walletPolicy: "2".repeat(56), walletNft: "02", amount: 200_000_000n, fee: 500_000n, refundTo: key("7"), deposited: deposited[1] },
  ],
  deadline: T0 + 86_400_000,
  feeBps: 25,
  feeMin: 2_000_000n,
  feeAddress: key("8"),
  openerRefund: key("9"),
});

const tx = (txHash: string, blockTime: number) => ({ txHash, blockHeight: 1, blockTime });
const ada = (c: string, lovelace: bigint) => ({
  outputIndex: 0,
  address: addressToBech32(key(c), 0),
  amount: [{ unit: "lovelace", quantity: lovelace.toString() }],
});

const paid: AgreementHistory = {
  agreementId: ID,
  unit: "x",
  terms: terms([true, true]),
  outcome: "paid",
  events: [
    { ...tx("a1", T0), kind: "open", datum: terms([false, false]) },
    { ...tx("a2", T0 + 60_000), kind: "deposit", partyIx: 0, datum: terms([true, false]) },
    { ...tx("a3", T0 + 120_000), kind: "deposit", partyIx: 1, datum: terms([true, true]) },
    { ...tx("a4", T0 + 180_000), kind: "settle", payouts: [ada("5", 1_000_000_000n), ada("8", 2_500_000n)] },
  ],
};

const csvOf = (history: AgreementHistory) =>
  receiptCsv({
    history,
    receipt: receiptOf(history, 0)!,
    info: { label: "ADA", decimals: 6 },
    partyName: (i) => ["Sponsor, Inc.", "Comunidad"][i]!,
    address: (a) => addressToBech32(a, 0),
    txUrl: (h) => `https://preprod.cardanoscan.io/transaction/${h}`,
  });

describe("the receipt for the books", () => {
  it("writes amounts with a point and no grouping, whatever the language", () => {
    expect(plainAmount(1_234_500_000n, 6)).toBe("1234.5");
    expect(plainAmount(2_000_000n, 6)).toBe("2");
    expect(plainAmount(1n, 6)).toBe("0.000001");
    expect(plainAmount(42n, 0)).toBe("42");
  });

  it("lists the opening, each share reserved and each payout, with date and transaction", () => {
    const lines = csvOf(paid).trimEnd().split("\r\n");
    expect(lines[0]).toBe(`Acuerdo,${ID}`);
    expect(lines[1]).toBe(`Factura (huella SHA-256),${"e".repeat(64)}`);
    expect(lines[2]).toBe("Resultado,Factura pagada");
    expect(lines[3]).toBe("Pagos verificados en la cadena,Sí");
    expect(lines[4]).toBe("Moneda,ADA");
    expect(lines[5]).toBe("");
    expect(lines[6]).toBe("Fecha (UTC),Movimiento,Parte,Dirección,Monto,Transacción,Explorador");
    const rows = lines.slice(7);
    expect(rows).toHaveLength(5);
    expect(rows[0]).toMatch(/^2026-12-11 12:00:00,Apertura del acuerdo,,,,a1,https:\/\/preprod\.cardanoscan\.io\/transaction\/a1$/);
    // A name with a comma is quoted; the deposit includes the party's fee.
    expect(rows[1]).toBe(
      '2026-12-11 12:01:00,Reserva de la parte (con su comisión),"A · Sponsor, Inc.",,802,a2,https://preprod.cardanoscan.io/transaction/a2',
    );
    expect(rows[2]).toContain(",B · Comunidad,,200.5,a3,");
    expect(rows[3]).toContain(`Proveedor: total de la factura,,${addressToBech32(key("5"), 0)},1000,a4,`);
    expect(rows[4]).toContain(`Comisión del protocolo,,${addressToBech32(key("8"), 0)},2.5,a4,`);
  });

  it("says when the closing payments could not be verified", () => {
    const unverified: AgreementHistory = {
      ...paid,
      events: [...paid.events.slice(0, 3), { ...tx("a4", T0 + 180_000), kind: "settle", payouts: [] }],
    };
    expect(csvOf(unverified).split("\r\n")[3]).toBe("Pagos verificados en la cadena,No");
  });

  it("records the closing when nobody had reserved, as verified", () => {
    const empty: AgreementHistory = {
      ...paid,
      terms: terms([false, false]),
      outcome: "refunded",
      events: [paid.events[0]!, { ...tx("b9", T0 + 86_400_000), kind: "refund", payouts: [] }],
    };
    const lines = csvOf(empty).trimEnd().split("\r\n");
    expect(lines[2]).toBe("Resultado,Cerrado sin reservas");
    expect(lines[3]).toBe("Pagos verificados en la cadena,Sí");
    expect(lines.slice(7)).toHaveLength(2);
    expect(lines[8]).toMatch(/^2026-12-12 12:00:00,Cierre sin reservas que devolver,,,,b9,/);
  });

  it("names the file after the agreement", () => {
    expect(receiptFileName(ID)).toBe("confi-99999999.csv");
  });
});
