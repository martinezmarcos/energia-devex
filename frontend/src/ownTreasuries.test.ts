import { describe, expect, it, vi } from "vitest";

import {
  depositProblem,
  type OwnTreasury,
  ownOrganization,
  ownTreasuryEntry,
  ownTreasuryKey,
  ownTreasuryRole,
  OwnTreasuryStore,
  readOwnTreasury,
  treasuryNameProblem,
} from "./ownTreasuries";
import { DEFAULT_WALLET_TOKEN_NAME, walletIdentity, walletSettingsRef } from "./protocol/wallets";

const ADA = 1_000_000n;
const KEY = "1684607c5ebabeac30c6f713db04f8b8a616622e8e85460c572f32ac";
const ADDRESS =
  "addr_test1qqtggcrut6at4tpscmm38kcylzu2v9nz968g23svtuhn9tq2w5r2ll3wjvv5vfqtlw2hhfs2mvwga8xxw8xrcejw6rgsx5ru7h";
const tx = (c: string) => c.repeat(64);

const settings = { seedUtxo: { txHash: tx("a"), outputIndex: 0 }, authKeyHash: KEY, applyDelay: 0 };
const started: OwnTreasury = {
  name: "Tesorería A",
  refundTo: ADDRESS,
  settings,
  settingsTx: tx("b"),
  createdAt: 1_000,
};
const ready: OwnTreasury = {
  ...started,
  wallet: {
    settings,
    seedUtxo: { txHash: tx("c"), outputIndex: 1 },
    adminKeyHash: KEY,
    walletTokenName: DEFAULT_WALLET_TOKEN_NAME,
  },
  walletTx: tx("d"),
};

/** A JSON round trip, as localStorage keeps a record. */
const stored = (record: unknown) => JSON.parse(JSON.stringify(record)) as unknown;

describe("a stored treasury record", () => {
  it("reads back a record before and after its wallet", () => {
    expect(readOwnTreasury(stored(started))).toEqual(started);
    expect(readOwnTreasury(stored(ready))).toEqual(ready);
  });

  it.each([
    ["no name", { ...started, name: "  " }],
    ["a name too long", { ...started, name: "x".repeat(41) }],
    ["a refund address that is not one", { ...started, refundTo: "addr_test1 nope" }],
    ["a malformed Settings tx", { ...started, settingsTx: "abc" }],
    ["a Settings seed without index", { ...started, settings: { ...settings, seedUtxo: { txHash: tx("a") } } }],
    ["a negative apply delay", { ...started, settings: { ...settings, applyDelay: -1 } }],
    ["a wallet without its tx", { ...ready, walletTx: undefined }],
    ["a wallet with a bad admin", { ...ready, wallet: { ...ready.wallet!, adminKeyHash: "zz" } }],
    [
      "a wallet built on another Settings",
      { ...ready, wallet: { ...ready.wallet!, settings: { ...settings, seedUtxo: { txHash: tx("e"), outputIndex: 0 } } } },
    ],
  ])("refuses %s", (_, record) => {
    expect(readOwnTreasury(stored(record))).toBeUndefined();
  });
});

describe("naming a new treasury", () => {
  it("takes a fresh name and refuses an empty, long or repeated one", () => {
    expect(treasuryNameProblem("Tesorería B", [started])).toBeNull();
    expect(treasuryNameProblem("   ", [])).toMatch(/nombre/);
    expect(treasuryNameProblem("x".repeat(41), [])).toMatch(/40/);
    expect(treasuryNameProblem(" tesorería a ", [started])).toMatch(/Ya tenés/);
  });
});

describe("a deposit amount", () => {
  it("needs a positive amount the wallet can pay and still keep fees", () => {
    expect(depositProblem(null, null, true)).toMatch(/monto/);
    expect(depositProblem(ADA / 2n, null, true)).toMatch(/al menos 1 ADA: sin fondos/);
    expect(depositProblem(ADA / 2n, null, false)).toBe("Depositá al menos 1 ADA.");
    expect(depositProblem(95n * ADA, 100n * ADA, true)).toMatch(/dejá unos 10 ADA/);
    expect(depositProblem(90n * ADA, 100n * ADA, true)).toBeNull();
    expect(depositProblem(150n * ADA, null, true)).toBeNull();
  });
});

describe("a treasury made here, in the agreement screens", () => {
  it("is offered only once its wallet exists, under its own name and refund address", () => {
    expect(ownTreasuryEntry(started, 0)).toBeUndefined();
    expect(ownOrganization(started, 0)).toBeUndefined();

    const identity = walletIdentity(ready.wallet!, 0);
    expect(ownTreasuryEntry(ready, 0)).toEqual({
      role: ownTreasuryRole(ready),
      name: "Tesorería A",
      policyId: identity.policyId,
      nftName: DEFAULT_WALLET_TOKEN_NAME,
      refundTo: ADDRESS,
      wallet: ready.wallet,
    });
    expect(ownOrganization(ready, 0)).toEqual({
      role: ownTreasuryRole(ready),
      policyId: identity.policyId,
      nftName: DEFAULT_WALLET_TOKEN_NAME,
      settings: walletSettingsRef(settings, 0),
    });
  });

  it("is keyed by the seed its Settings spent, apart from the demo's roles", () => {
    expect(ownTreasuryKey(started)).toBe(`${tx("a")}#0`);
    expect(ownTreasuryRole(started)).toBe(`own:${tx("a")}#0`);
  });
});

function memoryStorage(initial: Record<string, string> = {}) {
  const items = new Map(Object.entries(initial));
  return {
    getItem: (key: string) => items.get(key) ?? null,
    setItem: vi.fn((key: string, value: string) => void items.set(key, value)),
    items,
  };
}

describe("the browser's record of treasuries", () => {
  it("starts empty, saves, replaces by key, keeps the oldest first and tells its listeners", () => {
    const storage = memoryStorage();
    const store = new OwnTreasuryStore(storage, "preprod");
    const listener = vi.fn();
    store.subscribe(listener);
    expect(store.getSnapshot()).toEqual([]);

    const other: OwnTreasury = {
      ...started,
      name: "Tesorería B",
      settings: { ...settings, seedUtxo: { txHash: tx("f"), outputIndex: 2 } },
      createdAt: 500,
    };
    store.save(started);
    store.save(other);
    store.save(ready);
    expect(store.getSnapshot()).toEqual([other, ready]);
    expect(listener).toHaveBeenCalledTimes(3);
    expect(JSON.parse(storage.items.get("cofi.treasuries.preprod")!)).toHaveLength(2);

    // Another store on the same storage (a reload) reads the same records.
    expect(new OwnTreasuryStore(storage, "preprod").getSnapshot()).toEqual([other, ready]);
    expect(new OwnTreasuryStore(storage, "preview").getSnapshot()).toEqual([]);
  });

  it("says when the browser cannot keep a record, and still lists it", () => {
    const storage = memoryStorage();
    storage.setItem.mockImplementation(() => {
      throw new DOMException("full", "QuotaExceededError");
    });
    const store = new OwnTreasuryStore(storage, "preprod");
    const listener = vi.fn();
    store.subscribe(listener);
    expect(() => store.save(started)).toThrow(/no pudo guardar/);
    expect(store.getSnapshot()).toEqual([started]);
    expect(listener).toHaveBeenCalledOnce();
  });

  it("skips what it cannot read instead of failing", () => {
    const broken = new OwnTreasuryStore(memoryStorage({ "cofi.treasuries.preprod": "{not json" }), "preprod");
    expect(broken.getSnapshot()).toEqual([]);
    const mixed = new OwnTreasuryStore(
      memoryStorage({ "cofi.treasuries.preprod": JSON.stringify([started, { name: "x" }, 7]) }),
      "preprod",
    );
    expect(mixed.getSnapshot()).toEqual([started]);
  });
});
