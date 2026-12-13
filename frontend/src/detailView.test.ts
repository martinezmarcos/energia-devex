import { describe, expect, it } from "vitest";

import { hashOf, signingUrl, viewOf } from "./routes";
import {
  agreementView,
  formatCountdown,
  historyMatches,
  historyWanted,
  isContention,
  lagDelay,
  receiptOf,
  reserveAccess,
} from "./detailView";
import {
  addressToBech32,
  type AgreementDatum,
  type AgreementHistory,
  type Payout,
  type PlutusAddress,
} from "./protocol/agreements";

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

  it("lets a member of a treasury of several signatures start, naming the others", () => {
    const three = { members: ["c".repeat(56), "d".repeat(56), "e".repeat(56)], threshold: 2 };
    expect(reserveAccess(party, three, ["d".repeat(56)])).toEqual({
      ok: true,
      signer: "d".repeat(56),
      multisig: { threshold: 2, others: ["c".repeat(56), "e".repeat(56)] },
    });
    // 2 of 2: the one other member is the only choice.
    expect(reserveAccess(party, { ...rule, threshold: 2 }, ["c".repeat(56)])).toEqual({
      ok: true,
      signer: "c".repeat(56),
      multisig: { threshold: 2, others: ["d".repeat(56)] },
    });
    // A member listed twice is still one signer.
    const repeated = { members: ["c".repeat(56), "c".repeat(56)], threshold: 2 };
    expect(reserveAccess(party, repeated, ["c".repeat(56)]).ok).toBe(false);
  });

  it("says why not otherwise", () => {
    const reason = (r: ReturnType<typeof reserveAccess>) => (r.ok ? "" : r.reason);
    expect(reason(reserveAccess(party, rule, null))).toMatch(/Conectá/);
    expect(reason(reserveAccess(party, rule, ["0".repeat(56)]))).toMatch(/no es miembro/);
    expect(reason(reserveAccess(party, { ...rule, threshold: 3 }, ["c".repeat(56)]))).toMatch(/3 firmas pero tiene 2 miembros/);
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
    // What a node says of a transaction it already took, or whose inputs are all gone.
    expect(
      isContention('{"status":400,"data":"All inputs are spent. Transaction has probably already been included"}'),
    ).toBe(true);
    expect(isContention({ code: "SIGN_DECLINED" })).toBe(false);
    expect(isContention(new Error("insufficient funds"))).toBe(false);
  });
});

describe("receiptOf", () => {
  const tx = (txHash: string, blockTime: number) => ({ txHash, blockHeight: 1, blockTime });
  const bech = (c: string) => addressToBech32(key(c), 0);
  const ada = (address: string, lovelace: bigint, outputIndex = 0): Payout => ({
    outputIndex,
    address,
    amount: [{ unit: "lovelace", quantity: lovelace.toString() }],
  });
  const history = (outcome: AgreementHistory["outcome"], terms: AgreementDatum, payouts: Payout[] = []): AgreementHistory => ({
    agreementId: ID,
    unit: "x",
    terms,
    outcome,
    events: [
      { ...tx("01", NOW), kind: "open", datum: terms },
      ...(outcome === "live"
        ? []
        : [{ ...tx("02", NOW + 1), kind: outcome === "paid" ? ("settle" as const) : ("refund" as const), payouts }]),
    ],
  });
  const SETTLE_PAYOUTS = [ada(bech("5"), 1_000_000_000n), ada(bech("8"), 2_500_000n, 1), ada(bech("9"), 3_000_000n, 2)];

  it("pays the supplier the total and the fee address the fee, as the closing outputs show", () => {
    const receipt = receiptOf(history("paid", datum([true, true]), SETTLE_PAYOUTS), 0);
    expect(receipt?.kind).toBe("paid");
    expect(receipt?.txHash).toBe("02");
    expect(receipt?.verified).toBe(true);
    expect(receipt?.lines.map((l) => [l.label, l.quantity, l.verified])).toEqual([
      ["Proveedor: total de la factura", 1_000_000_000n, true],
      ["Comisión del protocolo", 2_500_000n, true],
    ]);
  });

  it("does not vouch for payments the closing transaction does not show", () => {
    const none = receiptOf(history("paid", datum([true, true]), []), 0);
    expect(none?.verified).toBe(false);
    expect(none?.lines.every((l) => !l.verified)).toBe(true);

    const short = receiptOf(history("paid", datum([true, true]), [ada(bech("5"), 999_999_999n), SETTLE_PAYOUTS[1]!]), 0);
    expect(short?.verified).toBe(false);
    expect(short?.lines.map((l) => l.verified)).toEqual([false, true]);

    // A token agreement is paid in its token, not in lovelace.
    const tusd = { policy: "3".repeat(56), name: "74555344" };
    const inLovelace = receiptOf(history("paid", { ...datum([true, true]), currency: tusd }, SETTLE_PAYOUTS), 0);
    expect(inLovelace?.verified).toBe(false);
  });

  it("adds up lines to the same address", () => {
    const terms = { ...datum([true, true]), feeAddress: key("5") };
    const once = receiptOf(history("paid", terms, [ada(bech("5"), 1_000_000_000n)]), 0);
    expect(once?.verified).toBe(false);
    const both = receiptOf(history("paid", terms, [ada(bech("5"), 1_002_500_000n)]), 0);
    expect(both?.verified).toBe(true);
  });

  it("returns each deposited share with its fee", () => {
    const receipt = receiptOf(history("refunded", datum([true, false]), [ada(bech("6"), 802_000_000n)]), 0);
    expect(receipt?.verified).toBe(true);
    expect(receipt?.lines).toEqual([
      { label: "Devolución a la parte A", address: key("6"), quantity: 802_000_000n, fee: 2_000_000n, verified: true },
    ]);
  });

  it("has none while the agreement is live", () => {
    expect(receiptOf(history("live", datum([false, false])), 0)).toBeNull();
  });
});

describe("history lag", () => {
  const live = (flags: [boolean, boolean]): AgreementHistory => ({
    agreementId: ID,
    unit: "x",
    terms: datum(flags),
    outcome: "live",
    events: [],
  });

  it("wants the state the list shows", () => {
    expect(historyWanted(false, undefined)).toBe("any");
    expect(historyWanted(true, undefined)).toBe("closed");
    expect(historyWanted(true, datum([true, false]))).toBe("10");
  });

  it("reads again a history behind the list", () => {
    expect(historyMatches(live([true, true]), "closed")).toBe(false);
    expect(historyMatches({ ...live([true, true]), outcome: "paid" }, "closed")).toBe(true);
    expect(historyMatches(live([true, false]), "11")).toBe(false);
    expect(historyMatches(live([true, true]), "11")).toBe(true);
    expect(historyMatches(live([false, false]), "any")).toBe(true);
  });

  it("waits 5 s, doubling, at most a minute", () => {
    expect([0, 1, 2, 3, 4, 10].map(lagDelay)).toEqual([5_000, 10_000, 20_000, 40_000, 60_000, 60_000]);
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

  it("keep a signing request's payload as written (base64url is case-sensitive)", () => {
    const payload = "hgFncHJlcHJvZFgc_-Ab9";
    expect(viewOf(`#/firmar/${payload}`)).toEqual({ kind: "sign", payload });
    expect(hashOf({ kind: "sign", payload })).toBe(`#/firmar/${payload}`);
    expect(viewOf("#/firmar/")).toEqual({ kind: "list" });
    // One a chat added to or changed stays a signing link, whose screen says it is damaged.
    expect(viewOf("#/firmar/abc def")).toEqual({ kind: "sign", payload: "abc def" });
    expect(viewOf("#/firmar/abc).")).toEqual({ kind: "sign", payload: "abc)." });
  });

  it("build the co-signers' link from the page's own address", () => {
    expect(signingUrl({ origin: "https://confi.site", pathname: "/" }, "AbC_-9")).toBe(
      "https://confi.site/#/firmar/AbC_-9",
    );
    expect(signingUrl({ origin: "http://localhost:5173", pathname: "/app/" }, "x")).toBe(
      "http://localhost:5173/app/#/firmar/x",
    );
  });
});
