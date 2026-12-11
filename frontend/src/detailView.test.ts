import { describe, expect, it } from "vitest";

import { hashOf, viewOf } from "./routes";
import { agreementView, formatCountdown, isContention, receiptOf, reserveAccess } from "./detailView";
import type { AgreementDatum, AgreementHistory, PlutusAddress } from "./protocol/agreements";

const key = (c: string): PlutusAddress => ({ paymentCredential: { type: "key", hash: c.repeat(56) }, stakeCredential: null });
const ID = "9".repeat(56);
const SPONSOR = {
  role: "sponsor",
  policyId: "1".repeat(56),
  nftName: "57414c4c4554",
  wallet: {
    settings: { seedUtxo: { txHash: "a".repeat(64), outputIndex: 0 }, authKeyHash: "a".repeat(56), applyDelay: 0 },
    seedUtxo: { txHash: "b".repeat(64), outputIndex: 1 },
    adminKeyHash: "a".repeat(56),
    walletTokenName: "57414c4c4554",
  },
};
const NOW = Date.UTC(2026, 11, 11, 12);

const datum = (deposited: [boolean, boolean], deadline = NOW + 3_600_000): AgreementDatum => ({
  agreementId: ID,
  invoiceHash: "e".repeat(64),
  supplier: key("5"),
  currency: { policy: "", name: "" },
  parties: [
    { walletPolicy: SPONSOR.policyId, walletNft: SPONSOR.nftName, amount: 800_000_000n, fee: 2_000_000n, refundTo: key("6"), deposited: deposited[0] },
    { walletPolicy: "2".repeat(56), walletNft: "01", amount: 200_000_000n, fee: 500_000n, refundTo: key("7"), deposited: deposited[1] },
  ],
  deadline,
  feeBps: 25,
  feeMin: 2_000_000n,
  feeAddress: key("8"),
  openerRefund: key("9"),
});

describe("agreementView", () => {
  it("shows what is reserved, each party's deposit and the time left", () => {
    const view = agreementView(datum([true, false]), [SPONSOR], NOW);
    expect(view.total).toBe(1_000_000_000n);
    expect(view.reserved).toBe(800_000_000n);
    expect(view.fee).toBe(2_500_000n);
    expect(view.remainingMs).toBe(3_600_000);
    expect(view.status.state).toBe("partial");
    expect(view.parties.map((p) => [p.letter, p.name, p.deposit, p.deposited])).toEqual([
      ["A", "Patrocinador", 802_000_000n, true],
      ["B", "Smart Wallet", 200_500_000n, false],
    ]);
  });
});

describe("formatCountdown", () => {
  it("counts down to the second", () => {
    expect(formatCountdown(3_723_000)).toBe("01:02:03");
    expect(formatCountdown(2 * 86_400_000 + 5_000)).toBe("2 d 00:00:05");
    expect(formatCountdown(-1)).toBe("00:00:00");
  });
});

describe("reserveAccess", () => {
  const party = { treasury: SPONSOR };
  const rule = { members: ["c".repeat(56), "d".repeat(56)], threshold: 1 };

  it("lets a member of a one-signature treasury reserve, with its key", () => {
    expect(reserveAccess(party, rule, ["0".repeat(56), "d".repeat(56)])).toEqual({ ok: true, signer: "d".repeat(56) });
  });

  it("says why not otherwise", () => {
    const reason = (r: ReturnType<typeof reserveAccess>) => (r.ok ? "" : r.reason);
    expect(reason(reserveAccess(party, rule, null))).toMatch(/Conectá/);
    expect(reason(reserveAccess(party, rule, ["0".repeat(56)]))).toMatch(/no es miembro/);
    expect(reason(reserveAccess(party, { ...rule, threshold: 2 }, ["c".repeat(56)]))).toMatch(/2 firmas/);
    expect(reason(reserveAccess(party, "loading", ["c".repeat(56)]))).toMatch(/Verificando/);
    expect(reason(reserveAccess(party, "unreadable", ["c".repeat(56)]))).toMatch(/No se pudo leer/);
    expect(reason(reserveAccess({ treasury: undefined }, rule, ["c".repeat(56)]))).toMatch(/no está en el despliegue/);
  });
});

describe("isContention", () => {
  it("recognises a lost race, and nothing else", () => {
    expect(isContention({ code: "UTXO_NOT_FOUND" })).toBe(true);
    expect(isContention(new Error(`Agreement ${ID} is not live at addr_test1…`))).toBe(true);
    expect(isContention(new Error("Party A has already deposited"))).toBe(true);
    expect(isContention('{"status":400,"data":"ConwayMempoolFailure (BadInputsUTxO …)"}')).toBe(true);
    expect(isContention({ code: "SIGN_DECLINED" })).toBe(false);
    expect(isContention(new Error("insufficient funds"))).toBe(false);
  });
});

describe("receiptOf", () => {
  const tx = (txHash: string, blockTime: number) => ({ txHash, blockHeight: 1, blockTime });
  const history = (outcome: AgreementHistory["outcome"], terms: AgreementDatum): AgreementHistory => ({
    agreementId: ID,
    unit: "x",
    terms,
    outcome,
    events: [
      { ...tx("01", NOW), kind: "open", datum: terms },
      ...(outcome === "live" ? [] : [{ ...tx("02", NOW + 1), kind: outcome === "paid" ? ("settle" as const) : ("refund" as const), payouts: [] }]),
    ],
  });

  it("pays the supplier the total and the fee address the fee", () => {
    const receipt = receiptOf(history("paid", datum([true, true])));
    expect(receipt?.kind).toBe("paid");
    expect(receipt?.txHash).toBe("02");
    expect(receipt?.lines.map((l) => [l.label, l.quantity])).toEqual([
      ["Proveedor: total de la factura", 1_000_000_000n],
      ["Comisión del protocolo", 2_500_000n],
    ]);
  });

  it("returns each deposited share with its fee", () => {
    const receipt = receiptOf(history("refunded", datum([true, false])));
    expect(receipt?.lines).toEqual([
      { label: "Devolución a la parte A", address: key("6"), quantity: 802_000_000n, fee: 2_000_000n },
    ]);
  });

  it("has none while the agreement is live", () => {
    expect(receiptOf(history("live", datum([false, false])))).toBeNull();
  });
});

describe("the page's routes", () => {
  it("round-trip through the URL hash", () => {
    expect(viewOf("")).toEqual({ kind: "list" });
    expect(viewOf("#/nuevo")).toEqual({ kind: "create" });
    expect(viewOf(`#/acuerdo/${ID}`)).toEqual({ kind: "detail", agreementId: ID });
    expect(viewOf("#/acuerdo/zz")).toEqual({ kind: "list" });
    expect(hashOf({ kind: "detail", agreementId: ID })).toBe(`#/acuerdo/${ID}`);
  });
});
