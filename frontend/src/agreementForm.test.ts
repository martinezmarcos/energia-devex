import { pubKeyAddress, scriptAddress, serializeAddressObj } from "@meshsdk/core";
import { describe, expect, it } from "vitest";

import {
  addressProblem,
  type AgreementDraft,
  checkDraft,
  emptyParty,
  type FormContext,
  OTHER_WALLET,
  previewFor,
  toDateTimeLocal,
} from "./agreementForm";
import { ADA_INFO, type CurrencyInfo } from "./amounts";
import type { CofiParams } from "./protocol/cofi";

const testnet = (hash: string) => serializeAddressObj(pubKeyAddress(hash), 0);
const SUPPLIER = testnet("a".repeat(56));
const REFUND_A = testnet("b".repeat(56));
const REFUND_B = testnet("c".repeat(56));
const SPONSOR = { role: "sponsor", policyId: "1".repeat(56), nftName: "57414c4c4554", refundTo: REFUND_A };
const COMMUNITY = { role: "community", policyId: "2".repeat(56), nftName: "57414c4c4554", refundTo: REFUND_B };
const TUSD: CurrencyInfo = { currency: { policy: "3".repeat(56), name: "74555344" }, label: "tUSD", decimals: 6 };

const NOW = Date.UTC(2026, 11, 11, 12);
const DAY = 86_400_000;

const params: CofiParams = {
  feeBps: 25,
  feeAddress: { paymentCredential: { type: "key", hash: "d".repeat(56) }, stakeCredential: null },
  maxDuration: 90 * DAY,
  currencies: [
    { currency: ADA_INFO.currency, feeMin: 2_000_000n },
    { currency: TUSD.currency, feeMin: 1_000_000n },
  ],
};

const ctx: FormContext = {
  params,
  currencies: [ADA_INFO, TUSD],
  treasuries: [SPONSOR, COMMUNITY],
  now: NOW,
  networkId: 0,
};

const draft = (patch: Partial<AgreementDraft> = {}): AgreementDraft => ({
  supplier: SUPPLIER,
  currency: "lovelace",
  parties: [
    { ...emptyParty("sponsor"), amount: "800", refundTo: REFUND_A },
    { ...emptyParty("community"), amount: "200", refundTo: REFUND_B },
  ],
  deadline: toDateTimeLocal(NOW + DAY),
  invoice: { name: "factura.pdf", size: 10, sha256: "e".repeat(64) },
  ...patch,
});

describe("checkDraft", () => {
  it("turns a complete draft into the builder's terms", () => {
    const result = checkDraft(draft(), ctx);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.terms).toEqual({
      invoiceHash: "e".repeat(64),
      supplier: SUPPLIER,
      currency: { policy: "", name: "" },
      parties: [
        { wallet: { policyId: SPONSOR.policyId, nftName: SPONSOR.nftName }, amount: 800_000_000n, refundTo: REFUND_A },
        { wallet: { policyId: COMMUNITY.policyId, nftName: COMMUNITY.nftName }, amount: 200_000_000n, refundTo: REFUND_B },
      ],
      deadline: new Date(toDateTimeLocal(NOW + DAY)).getTime(),
    });
  });

  it("previews the fee and each deposit as the validator computes them", () => {
    const result = checkDraft(draft(), ctx);
    // 0.25 % of 1000 ADA is 2.5 ADA, above the 2 ADA minimum; split 80/20.
    expect(result.preview).toMatchObject({
      total: 1_000_000_000n,
      fee: 2_500_000n,
      parties: [
        { amount: 800_000_000n, fee: 2_000_000n, deposit: 802_000_000n },
        { amount: 200_000_000n, fee: 500_000n, deposit: 200_500_000n },
      ],
    });
  });

  it("applies the currency's minimum fee", () => {
    const result = checkDraft(
      draft({
        currency: TUSD.currency.policy + TUSD.currency.name,
        parties: [
          { ...emptyParty("sponsor"), amount: "10", refundTo: REFUND_A },
          { ...emptyParty("community"), amount: "30,5", refundTo: REFUND_B },
        ],
      }),
      ctx,
    );
    expect(result.ok).toBe(true);
    expect(result.preview?.fee).toBe(1_000_000n);
    // The first party absorbs the rounding.
    expect(result.preview?.parties.map((p) => p.fee)).toEqual([246_914n, 753_086n]);
  });

  it("names every field to fix", () => {
    const result = checkDraft(
      draft({
        supplier: "addr1qy…",
        parties: [
          { ...emptyParty("sponsor"), amount: "", refundTo: REFUND_A },
          { ...emptyParty("sponsor"), amount: "1,1234567", refundTo: "nope" },
        ],
        deadline: toDateTimeLocal(NOW + 60_000),
        invoice: null,
      }),
      ctx,
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(Object.keys(result.errors).sort()).toEqual([
      "deadline",
      "invoice",
      "party.0.amount",
      "party.1.amount",
      "party.1.refundTo",
      "party.1.wallet",
      "supplier",
    ]);
    expect(result.errors["party.1.wallet"]).toMatch(/misma tesorería que la parte A/);
    expect(result.preview).toBeNull();
  });

  it("keeps the deadline within the protocol's longest term", () => {
    const result = checkDraft(draft({ deadline: toDateTimeLocal(NOW + 91 * DAY) }), ctx);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors.deadline).toMatch(/90 días/);
  });

  it("refuses a currency the protocol does not accept", () => {
    const result = checkDraft(draft({ currency: "4".repeat(56) }), ctx);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors.currency).toBeDefined();
  });

  it("takes 2 to 5 parties", () => {
    const one = checkDraft(draft({ parties: [draft().parties[0]!] }), ctx);
    expect(one.ok).toBe(false);
    if (!one.ok) expect(one.errors.parties).toMatch(/de 2 a 5/);
  });

  it("takes a Smart Wallet typed by hand, but not its own address as refund", () => {
    const policyId = "5".repeat(56);
    const other = { ...emptyParty(OTHER_WALLET), policyId, nftName: "57414c4c4554", amount: "5" };
    const ok = checkDraft(draft({ parties: [draft().parties[0]!, { ...other, refundTo: REFUND_B }] }), ctx);
    expect(ok.ok).toBe(true);

    const own = serializeAddressObj(scriptAddress(policyId), 0);
    const lost = checkDraft(draft({ parties: [draft().parties[0]!, { ...other, refundTo: own }] }), ctx);
    expect(lost.ok).toBe(false);
    if (!lost.ok) expect(lost.errors["party.1.refundTo"]).toMatch(/inmovilizado/);

    const bad = checkDraft(draft({ parties: [draft().parties[0]!, { ...other, policyId: "xyz" }] }), ctx);
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.errors["party.1.wallet"]).toBeDefined();
  });
});

describe("Smart Wallet addresses", () => {
  const walletAddress = (policyId: string) => serializeAddressObj(scriptAddress(policyId), 0);

  it("refuses another party's Smart Wallet as a refund address", () => {
    const base = draft();
    const result = checkDraft(
      draft({ parties: [base.parties[0]!, { ...base.parties[1]!, refundTo: walletAddress(SPONSOR.policyId) }] }),
      ctx,
    );
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors["party.1.refundTo"]).toMatch(/Smart Wallet/);
  });

  it("refuses a Smart Wallet as the supplier, a party's or one of the deployment's", () => {
    for (const policyId of [SPONSOR.policyId, COMMUNITY.policyId]) {
      const result = checkDraft(draft({ supplier: walletAddress(policyId) }), ctx);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.errors.supplier).toMatch(/inmovilizado/);
    }
    const other = { ...emptyParty(OTHER_WALLET), policyId: "6".repeat(56), nftName: "01", amount: "1", refundTo: REFUND_B };
    const typed = checkDraft(
      draft({ supplier: walletAddress("6".repeat(56)), parties: [draft().parties[0]!, other] }),
      ctx,
    );
    expect(typed.ok).toBe(false);
    if (!typed.ok) expect(typed.errors.supplier).toBeDefined();
  });

  it("still takes an ordinary script address as the supplier", () => {
    expect(checkDraft(draft({ supplier: walletAddress("7".repeat(56)) }), ctx).ok).toBe(true);
  });
});

describe("addressProblem", () => {
  it("accepts a testnet address and names what is wrong otherwise", () => {
    expect(addressProblem(SUPPLIER, 0)).toBeNull();
    expect(addressProblem("", 0)).toMatch(/Falta/);
    expect(addressProblem(serializeAddressObj(pubKeyAddress("a".repeat(56)), 1), 0)).toMatch(/addr_test1/);
    expect(addressProblem("addr_test1qqqq", 0)).toMatch(/no es una dirección/i);
  });
});

describe("previewFor", () => {
  it("waits for positive amounts", () => {
    expect(previewFor([1n, 0n], ADA_INFO, params)).toBeNull();
    expect(previewFor([], ADA_INFO, params)).toBeNull();
  });
});
