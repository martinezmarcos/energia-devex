import {
  type Data,
  deserializeAddress,
  mConStr0,
  mConStr1,
  serializeData,
  type UTxO,
} from "@meshsdk/core";
import { describe, expect, it, vi } from "vitest";

import {
  actionLabel,
  addressToBech32,
  type AgreementDatum,
  agreementFromUtxo,
  agreementHistory,
  agreementStatus,
  type AssetTx,
  blockfrostAssetTxs,
  cofiScript,
  decodeAgreementDatum,
  koiosAssetTxs,
  listAgreements,
  STATE_LABELS,
} from "./agreements";
import { testBlueprint } from "./blueprint.fixture";

// Offline: decoding, state and history run on hand-built datums and fake
// providers. Only `cofiScript` and the blueprint check need the bundled
// blueprint.
const bundled = testBlueprint !== null;

const POLICY = "c0".repeat(28);
const ID = "1d".repeat(28);
const UNIT = POLICY + ID;
const COFI_ADDRESS = "addr_test1cofi";
const DEADLINE = 1_800_000_000_000;
const hash = (byte: string) => byte.repeat(28);

const FALSE = mConStr0([]);
const TRUE = mConStr1([]);
const keyAddress = (h: string) => mConStr0([mConStr0([h]), mConStr1([])]);

type Spec = {
  deposited: boolean[];
  deadline?: number;
  agreementId?: string;
  currency?: [string, string];
  amount?: bigint;
};

function datumData(spec: Spec): Data {
  const [policy, name] = spec.currency ?? ["", ""];
  return mConStr0([
    spec.agreementId ?? ID,
    "ab".repeat(32),
    keyAddress(hash("51")),
    mConStr0([policy, name]),
    spec.deposited.map((d, i) =>
      mConStr0([
        hash(`a${i}`),
        "57414c4c4554",
        spec.amount ?? 800n,
        2n,
        keyAddress(hash(`e${i}`)),
        d ? TRUE : FALSE,
      ]),
    ),
    spec.deadline ?? DEADLINE,
    25n,
    1_000_000n,
    keyAddress(hash("fe")),
    keyAddress(hash("0e")),
  ]);
}

const cbor = (data: Data) => serializeData(data, "Mesh");
const terms = (spec: Spec) => decodeAgreementDatum(cbor(datumData(spec)));

function utxo(
  txHash: string,
  outputIndex: number,
  amount: [string, bigint][],
  plutusData?: string,
  address = COFI_ADDRESS,
): UTxO {
  return {
    input: { txHash, outputIndex },
    output: {
      address,
      amount: amount.map(([unit, q]) => ({ unit, quantity: q.toString() })),
      plutusData,
    },
  };
}

/** An agreement UTxO: base lovelace, the token, and the datum. */
const agreementUtxo = (txHash: string, spec: Spec) =>
  utxo(txHash, 0, [["lovelace", 3_000_000n], [UNIT, 1n]], cbor(datumData(spec)));

/** A payout tagged with the agreement id. */
const tagged = (txHash: string, ix: number, address: string, lovelace: bigint) =>
  utxo(txHash, ix, [["lovelace", lovelace]], cbor(ID), address);

describe("AgreementDatum decoder", () => {
  it("decodes every field", () => {
    const stakedScript = mConStr0([
      mConStr1([hash("5c")]),
      mConStr0([mConStr0([mConStr0([hash("5e")])])]),
    ]);
    const data = mConStr0([
      ID,
      "ab".repeat(32),
      stakedScript,
      mConStr0([hash("70"), "55534478"]),
      [
        mConStr0([hash("a0"), "57414c4c4554", 2n ** 70n, 3n, keyAddress(hash("e0")), TRUE]),
        mConStr0([hash("a1"), "57414c4c4554", 200n, 0n, keyAddress(hash("e1")), FALSE]),
      ],
      DEADLINE,
      25n,
      1_000_000n,
      keyAddress(hash("fe")),
      keyAddress(hash("0e")),
    ]);

    expect(decodeAgreementDatum(cbor(data))).toEqual({
      agreementId: ID,
      invoiceHash: "ab".repeat(32),
      supplier: {
        paymentCredential: { type: "script", hash: hash("5c") },
        stakeCredential: { type: "inline", credential: { type: "key", hash: hash("5e") } },
      },
      currency: { policy: hash("70"), name: "55534478" },
      parties: [
        {
          walletPolicy: hash("a0"),
          walletNft: "57414c4c4554",
          amount: 2n ** 70n,
          fee: 3n,
          refundTo: { paymentCredential: { type: "key", hash: hash("e0") }, stakeCredential: null },
          deposited: true,
        },
        {
          walletPolicy: hash("a1"),
          walletNft: "57414c4c4554",
          amount: 200n,
          fee: 0n,
          refundTo: { paymentCredential: { type: "key", hash: hash("e1") }, stakeCredential: null },
          deposited: false,
        },
      ],
      deadline: DEADLINE,
      feeBps: 25,
      feeMin: 1_000_000n,
      feeAddress: { paymentCredential: { type: "key", hash: hash("fe") }, stakeCredential: null },
      openerRefund: { paymentCredential: { type: "key", hash: hash("0e") }, stakeCredential: null },
    } satisfies AgreementDatum);
  });

  it("decodes ADA as the empty currency", () => {
    expect(terms({ deposited: [false, false] }).currency).toEqual({ policy: "", name: "" });
  });

  it.each([
    ["a datum that is not a record", mConStr1([])],
    ["a datum with a missing field", mConStr0([ID, "ab".repeat(32)])],
    ["an integer where bytes go", mConStr0([5n, ...Array<bigint>(9).fill(0n)])],
  ])("rejects %s", (_name, data) => {
    expect(() => decodeAgreementDatum(cbor(data))).toThrow(/Not an AgreementDatum/);
  });

  it("rejects a deposited flag that is not a Bool", () => {
    const data = datumData({ deposited: [false, false] }) as { fields: Data[] };
    const parties = data.fields[4] as { fields: Data[] }[];
    parties[1]!.fields[5] = mConStr0([mConStr0([2n])]);
    expect(() => decodeAgreementDatum(cbor(data as Data))).toThrow(
      /datum\.parties\[1\]\.deposited is not a Bool/,
    );
  });

  it("converts datum addresses to bech32", () => {
    const d = terms({ deposited: [false, false] });
    const bech32 = addressToBech32(d.supplier, 0);
    expect(bech32.startsWith("addr_test1v")).toBe(true);
    expect(deserializeAddress(bech32).pubKeyHash).toBe(hash("51"));
    expect(addressToBech32(d.supplier, 1).startsWith("addr1v")).toBe(true);
  });

  // The decoder names the fields after the blueprint, in camelCase and in
  // order. If the on-chain types change, this fails until the decoder follows.
  it.runIf(bundled)("follows the blueprint's field order", () => {
    const defs = testBlueprint!.definitions as Record<
      string,
      { anyOf: { fields: { title: string }[] }[] }
    >;
    const titles = (name: string) =>
      defs[name]!.anyOf[0]!.fields.map((f) => f.title.replace(/_([a-z])/g, (_, c) => c.toUpperCase()));
    const d = terms({ deposited: [true, false], currency: [hash("70"), "55"] });

    expect(Object.keys(d)).toEqual(titles("cofi/types/AgreementDatum"));
    expect(Object.keys(d.parties[0]!)).toEqual(titles("cofi/types/Party"));
    expect(Object.keys(d.currency)).toEqual(titles("cofi/types/Currency"));
    expect(Object.keys(d.supplier)).toEqual(titles("cardano/address/Address"));

    const spend = testBlueprint!.validators.find((v) => v.title === "cofi.cofi.spend") as unknown as {
      datum: { schema: { $ref: string } };
    };
    expect(spend.datum.schema.$ref).toBe("#/definitions/cofi~1types~1AgreementDatum");
  });
});

describe("agreementStatus", () => {
  const actions = (flags: boolean[], now: number) =>
    agreementStatus(terms({ deposited: flags }), now).actions.map(actionLabel);

  // Each live state, one millisecond before the deadline, at it and after it.
  it.each([
    { flags: [false, false], before: "open", allowed: ["Reservar A", "Reservar B"] },
    { flags: [true, false], before: "partial", allowed: ["Reservar B"] },
    { flags: [false, true], before: "partial", allowed: ["Reservar A"] },
    { flags: [true, true], before: "ready", allowed: ["Liquidar"] },
    {
      flags: [true, false, true, false, false],
      before: "partial",
      allowed: ["Reservar B", "Reservar D", "Reservar E"],
    },
    { flags: [true, true, true, true, true], before: "ready", allowed: ["Liquidar"] },
  ])("$before with $flags: before, at and after the deadline", ({ flags, before, allowed }) => {
    const d = terms({ deposited: flags });
    const deposited = flags.filter(Boolean).length;

    expect(agreementStatus(d, DEADLINE - 1)).toMatchObject({ state: before, deposited });
    expect(actions(flags, DEADLINE - 1)).toEqual(allowed);
    expect(actions(flags, DEADLINE - 86_400_000)).toEqual(allowed);

    for (const now of [DEADLINE, DEADLINE + 1]) {
      expect(agreementStatus(d, now)).toEqual({
        state: "expired",
        deposited,
        actions: [{ kind: "refund" }],
      });
    }
  });

  it("lists deposits by party index", () => {
    expect(agreementStatus(terms({ deposited: [false, true, false] }), 0).actions).toEqual([
      { kind: "deposit", partyIx: 0 },
      { kind: "deposit", partyIx: 2 },
    ]);
  });

  it("labels the states for the frontend", () => {
    expect(STATE_LABELS).toEqual({
      open: "Abierto",
      partial: "Parcial",
      ready: "Listo",
      expired: "Vencido",
    });
    expect(actionLabel({ kind: "refund" })).toBe("Devolver");
  });
});

describe("cofiScript", () => {
  const SETTINGS = { policyId: hash("5e"), tokenName: "73657474696e6773" };

  it.runIf(bundled)("derives the agreement policy and an address without stake", () => {
    const cofi = cofiScript(SETTINGS, 0, testBlueprint);
    expect(cofi.policyId).toMatch(/^[0-9a-f]{56}$/);
    const addr = deserializeAddress(cofi.address);
    expect(addr.scriptHash).toBe(cofi.policyId);
    expect(addr.stakeCredentialHash).toBe("");
    expect(addr.stakeScriptCredentialHash).toBe("");
    expect(cofi.address.startsWith("addr_test1w")).toBe(true);
    expect(cofiScript(SETTINGS, 1, testBlueprint).address.startsWith("addr1w")).toBe(true);
  });

  it.runIf(bundled)("binds the script to the protocol Settings NFT", () => {
    const other = cofiScript({ ...SETTINGS, policyId: hash("5f") }, 0, testBlueprint);
    expect(other.policyId).not.toBe(cofiScript(SETTINGS, 0, testBlueprint).policyId);
  });

  it("asks for an on-chain build when there is no blueprint", () => {
    expect(() => cofiScript(SETTINGS, 0, null)).toThrow(/There is no blueprint/);
  });
});

describe("listAgreements", () => {
  it("keeps the agreements and skips stray UTxOs", async () => {
    const good = agreementUtxo("aa".repeat(32), { deposited: [true, false] });
    const datum = cbor(datumData({ deposited: [false, false] }));
    const otherId = "2e".repeat(28);
    const stray = [
      utxo("b1".repeat(32), 0, [["lovelace", 5_000_000n]]),
      utxo("b2".repeat(32), 0, [["lovelace", 2_000_000n], [UNIT, 1n]]),
      utxo("b3".repeat(32), 0, [["lovelace", 2_000_000n], [UNIT, 1n]], "d87980"),
      utxo("b4".repeat(32), 0, [["lovelace", 2_000_000n], [POLICY + otherId, 1n]], datum),
      utxo("b5".repeat(32), 0, [["lovelace", 2_000_000n], [hash("d0") + ID, 1n]], datum),
      utxo("b6".repeat(32), 0, [["lovelace", 2_000_000n], [UNIT, 2n]], datum),
      utxo(
        "b7".repeat(32),
        0,
        [["lovelace", 2_000_000n], [UNIT, 1n], [POLICY + otherId, 1n]],
        datum,
      ),
    ];
    const fetchAddressUTxOs = vi.fn(async () => [stray[0]!, good, ...stray.slice(1)]);

    const agreements = await listAgreements(
      { fetchAddressUTxOs },
      { policyId: POLICY, address: COFI_ADDRESS },
    );

    expect(fetchAddressUTxOs).toHaveBeenCalledWith(COFI_ADDRESS);
    expect(agreements).toHaveLength(1);
    expect(agreements[0]).toMatchObject({ utxo: good, unit: UNIT });
    expect(agreements[0]!.datum.parties.map((p) => p.deposited)).toEqual([true, false]);
  });

  it("reads one agreement from a UTxO", () => {
    expect(agreementFromUtxo(agreementUtxo("aa".repeat(32), { deposited: [false, false] }), POLICY))
      .not.toBeNull();
    expect(agreementFromUtxo(utxo("aa".repeat(32), 0, [["lovelace", 1n]]), POLICY)).toBeNull();
  });
});

describe("agreementHistory", () => {
  const SUPPLIER = "addr_test1supplier";
  const FEE = "addr_test1fee";
  const OPENER = "addr_test1opener";
  const REFUND_A = "addr_test1refundA";
  const tx = (n: number, blockTime: number): AssetTx => ({
    txHash: n.toString(16).padStart(64, "0"),
    blockHeight: 100 + n,
    blockTime,
  });
  const T1 = tx(1, DEADLINE - 50_000);
  const T2 = tx(2, DEADLINE - 40_000);
  const T3 = tx(3, DEADLINE - 30_000);

  function source(steps: [AssetTx, UTxO[]][]) {
    const outputs = new Map(steps.map(([t, o]) => [t.txHash, o]));
    return {
      // Indexers may list them in any order: shuffle them.
      assetTxs: vi.fn(async () => [...steps.map(([t]) => t)].reverse()),
      fetchUTxOs: vi.fn(async (h: string) => outputs.get(h) ?? []),
    };
  }

  const change = (t: AssetTx, ix: number) =>
    utxo(t.txHash, ix, [["lovelace", 9_000_000n]], undefined, "addr_test1change");

  it("rebuilds a paid agreement and its receipt", async () => {
    const close = tx(4, DEADLINE - 1);
    const src = source([
      [T1, [agreementUtxo(T1.txHash, { deposited: [false, false] }), change(T1, 1)]],
      [T2, [agreementUtxo(T2.txHash, { deposited: [false, true] }), change(T2, 1)]],
      [T3, [agreementUtxo(T3.txHash, { deposited: [true, true] })]],
      [
        close,
        [
          tagged(close.txHash, 0, SUPPLIER, 1_600n),
          tagged(close.txHash, 1, FEE, 4n),
          tagged(close.txHash, 2, OPENER, 3_000_000n),
          change(close, 3),
          utxo(close.txHash, 4, [["lovelace", 1n]], cbor("ff".repeat(28)), SUPPLIER),
        ],
      ],
    ]);

    const history = await agreementHistory(src, POLICY, ID.toUpperCase());

    expect(src.assetTxs).toHaveBeenCalledWith(UNIT);
    expect(history.outcome).toBe("paid");
    expect(history.unit).toBe(UNIT);
    expect(history.terms.parties.map((p) => p.deposited)).toEqual([true, true]);
    expect(history.events.map((e) => [e.kind, e.txHash])).toEqual([
      ["open", T1.txHash],
      ["deposit", T2.txHash],
      ["deposit", T3.txHash],
      ["settle", close.txHash],
    ]);
    expect(history.events[1]).toMatchObject({ partyIx: 1, blockTime: T2.blockTime });
    expect(history.events[2]).toMatchObject({ partyIx: 0 });
    expect(history.events[3]).toMatchObject({
      blockHeight: close.blockHeight,
      payouts: [
        { outputIndex: 0, address: SUPPLIER, amount: [{ unit: "lovelace", quantity: "1600" }] },
        { outputIndex: 1, address: FEE, amount: [{ unit: "lovelace", quantity: "4" }] },
        { outputIndex: 2, address: OPENER, amount: [{ unit: "lovelace", quantity: "3000000" }] },
      ],
    });
  });

  // The closing transaction is Settle strictly before the deadline and Refund
  // from the deadline on: the validity ranges force it.
  it.each([
    [DEADLINE - 1, "settle", "paid"],
    [DEADLINE, "refund", "refunded"],
    [DEADLINE + 1, "refund", "refunded"],
  ])("classifies a burn at %i as %s", async (blockTime, kind, outcome) => {
    const close = tx(4, blockTime);
    const src = source([
      [T1, [agreementUtxo(T1.txHash, { deposited: [false, false] })]],
      [T2, [agreementUtxo(T2.txHash, { deposited: [true, false] })]],
      [T3, [agreementUtxo(T3.txHash, { deposited: [true, true] })]],
      [close, [tagged(close.txHash, 0, SUPPLIER, 1_600n)]],
    ]);
    const history = await agreementHistory(src, POLICY, ID);
    expect(history.outcome).toBe(outcome);
    expect(history.events.at(-1)?.kind).toBe(kind);
  });

  it("rebuilds a refunded agreement and its receipt", async () => {
    const close = tx(3, DEADLINE + 20_000);
    const history = await agreementHistory(
      source([
        [T1, [agreementUtxo(T1.txHash, { deposited: [false, false] })]],
        [T2, [agreementUtxo(T2.txHash, { deposited: [true, false] })]],
        [
          close,
          [
            tagged(close.txHash, 0, REFUND_A, 802n),
            tagged(close.txHash, 1, OPENER, 3_000_000n),
            change(close, 2),
          ],
        ],
      ]),
      POLICY,
      ID,
    );
    expect(history.outcome).toBe("refunded");
    expect(history.events.map((e) => e.kind)).toEqual(["open", "deposit", "refund"]);
    expect(history.events[2]).toMatchObject({
      payouts: [{ address: REFUND_A }, { address: OPENER }],
    });
  });

  it("refunds an agreement nobody deposited into", async () => {
    const close = tx(2, DEADLINE);
    const history = await agreementHistory(
      source([
        [T1, [agreementUtxo(T1.txHash, { deposited: [false, false] })]],
        [close, [tagged(close.txHash, 0, OPENER, 3_000_000n)]],
      ]),
      POLICY,
      ID,
    );
    expect(history.outcome).toBe("refunded");
    expect(history.events.map((e) => e.kind)).toEqual(["open", "refund"]);
  });

  it("reports a live agreement with its current terms", async () => {
    const history = await agreementHistory(
      source([
        [T1, [agreementUtxo(T1.txHash, { deposited: [false, false, false] })]],
        [T2, [agreementUtxo(T2.txHash, { deposited: [false, false, true] })]],
      ]),
      POLICY,
      ID,
    );
    expect(history.outcome).toBe("live");
    expect(history.events.map((e) => e.kind)).toEqual(["open", "deposit"]);
    expect(history.events[1]).toMatchObject({ partyIx: 2 });
    expect(history.terms.parties.map((p) => p.deposited)).toEqual([false, false, true]);
  });

  it("refuses a history that misses a transaction", async () => {
    const src = source([
      [T1, [agreementUtxo(T1.txHash, { deposited: [false, false] })]],
      [T3, [agreementUtxo(T3.txHash, { deposited: [true, true] })]],
    ]);
    await expect(agreementHistory(src, POLICY, ID)).rejects.toThrow(/Incomplete history/);
  });

  it("refuses an agreement with no transactions", async () => {
    await expect(agreementHistory(source([]), POLICY, ID)).rejects.toThrow(/No open transaction/);
  });
});

describe("asset transaction sources", () => {
  it("pages through the Blockfrost-compatible API, oldest first", async () => {
    const row = (n: number) => ({
      tx_hash: `${n}`.repeat(64),
      tx_index: 0,
      block_height: 10 + n,
      block_time: 1_700_000_000 + n,
    });
    const pages = [[row(1), row(2)], [row(3)]];
    const get = vi.fn(async (url: string) => (url.includes("/history") ? [] : (pages.shift() ?? [])));

    const txs = await blockfrostAssetTxs({ get }, 2)(UNIT);

    expect(get.mock.calls.map(([url]) => url)).toEqual([
      `assets/${UNIT}/transactions?count=2&page=1&order=asc`,
      `assets/${UNIT}/transactions?count=2&page=2&order=asc`,
      `assets/${UNIT}/history?count=2&page=1&order=asc`,
    ]);
    expect(txs).toEqual([1, 2, 3].map((n) => ({
      txHash: `${n}`.repeat(64),
      blockHeight: 10 + n,
      blockTime: (1_700_000_000 + n) * 1000,
    })));
  });

  it("adds the burn from the asset's history, which Yaci Store leaves out of its transactions", async () => {
    // Yaci Store: the transactions list only outputs that hold the token; the
    // history rows (newest first) carry block_number and block_time.
    const open = { tx_hash: "aa".repeat(32), block_height: 176, block_time: 1_796_939_630 };
    const history = [
      { tx_hash: "cc".repeat(32), block_number: 183, block_time: 1_796_939_637, quantity: -1, mint_type: "BURN" },
      { tx_hash: open.tx_hash, block_number: 176, block_time: 1_796_939_630, quantity: 1, mint_type: "MINT" },
    ];
    const get = vi.fn(async (url: string) => (url.includes("/history") ? history : [open]));

    const txs = await blockfrostAssetTxs({ get })(UNIT);

    expect(get).toHaveBeenCalledTimes(2);
    expect(txs).toEqual([
      { txHash: "aa".repeat(32), blockHeight: 176, blockTime: 1_796_939_630_000 },
      { txHash: "cc".repeat(32), blockHeight: 183, blockTime: 1_796_939_637_000 },
    ]);
  });

  it("reads the block of a Blockfrost history row from its transaction", async () => {
    const burn = "cc".repeat(32);
    const get = vi.fn(async (url: string) => {
      if (url.includes("/history")) return [{ tx_hash: burn, action: "burned", amount: "1" }];
      if (url === `txs/${burn}`) return { hash: burn, block_height: 99, block_time: 1_700_000_099 };
      return [];
    });

    expect(await blockfrostAssetTxs({ get })(UNIT)).toEqual([
      { txHash: burn, blockHeight: 99, blockTime: 1_700_000_099_000 },
    ]);
  });

  it("reads Koios asset_txs with the policy and the name apart", async () => {
    const get = vi.fn(async (_url: string) => [
      { tx_hash: "ab".repeat(32), epoch_no: 73, block_height: 1007370, block_time: 1685738547 },
    ]);

    const txs = await koiosAssetTxs({ get })(UNIT);

    expect(get).toHaveBeenCalledWith(
      `asset_txs?_asset_policy=${POLICY}&_asset_name=${ID}&_history=true`,
    );
    expect(txs).toEqual([
      { txHash: "ab".repeat(32), blockHeight: 1007370, blockTime: 1685738547000 },
    ]);
  });

  it("rejects an answer it does not understand", async () => {
    const get = vi.fn(async () => [{ hash: "x" }]);
    await expect(koiosAssetTxs({ get })(UNIT)).rejects.toThrow(/Unexpected Koios/);
  });
});
