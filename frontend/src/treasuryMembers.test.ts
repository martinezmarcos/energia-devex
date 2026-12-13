import {
  deserializeAddress,
  MeshWallet,
  pubKeyAddress,
  scriptAddress,
  serializeAddressObj,
  serializeData,
  toMeshUtxo,
  TxBuilder,
} from "@meshsdk/core";
import { applyParts, proposeParts, settingsDatumToData, walletCloseParts, walletConfigToData } from "@contracts-library/meshjs";
import { describe, expect, it } from "vitest";

import { encodeRequest, MAX_PAYLOAD_LENGTH } from "./multisig";
import { OwnTreasuryStore, readOwnTreasury } from "./ownTreasuries";
import { plutusAddressFromBech32 } from "./protocol/agreements";
import { testBlueprint } from "./protocol/blueprint.fixture";
import { ADA, CofiContract, cofiParamsToData } from "./protocol/cofi";
import { settingsRefFor } from "./protocol/settings";
import { decodeWalletConfig, OrgWallet, walletIdentity, walletSettingsRef, walletSettingsScript } from "./protocol/wallets";
import { MemoryChain } from "./testing/memory-chain";
import { finishTreasury, startTreasury } from "./treasuryActions";
import { checkCoSigners, type CoSigners, MAX_MEMBERS, memberKeyOf } from "./treasuryMembers";

// Naming a treasury's co-signers, and the treasury the app launches with them:
// the screen's own steps against an in-memory chain that applies what is sent.

const key = (n: number) => n.toString(16).padStart(2, "0").repeat(28);
const STAKE = key(0x5a);
const addr = (keyHash: string, networkId = 0, stake?: string) =>
  serializeAddressObj(pubKeyAddress(keyHash, stake), networkId);
const OWN = key(1);

describe("the key behind a co-signer's address", () => {
  it("is the payment key, with or without a stake part", () => {
    expect(memberKeyOf(addr(key(2)))).toEqual({ ok: true, keyHash: key(2) });
    expect(memberKeyOf(`  ${addr(key(2), 0, STAKE)}\n`)).toEqual({ ok: true, keyHash: key(2) });
    expect(deserializeAddress(addr(key(2), 0, STAKE)).pubKeyHash).toBe(key(2));
  });

  it.each([
    ["text", "hola", "invalid"],
    ["a cut address", addr(key(2)).slice(0, -3), "invalid"],
    ["an address with a typo", addr(key(2)).replace(/.$/, (c) => (c === "q" ? "p" : "q")), "invalid"],
    ["a bare key hash", key(2), "invalid"],
    ["a mainnet address", addr(key(2), 1), "mainnet"],
    ["a script's address", serializeAddressObj(scriptAddress(key(2)), 0), "script"],
    ["a stake address", "stake_test1uqehkck0lajq8gr28t9uxnuvgcqrc6070x3k9r8048z8y5gssrtvn", "stake"],
  ])("refuses %s", (_, text, reason) => {
    expect(memberKeyOf(text)).toEqual({ ok: false, reason });
  });
});

describe("the co-signers typed in the form", () => {
  it("gives their keys in order once every row is fine", () => {
    expect(checkCoSigners([addr(key(2)), addr(key(3))], 2, [OWN])).toEqual({
      problems: [null, null],
      signers: { members: [key(2), key(3)], threshold: 2 },
    });
  });

  it("tells each row what is wrong with it", () => {
    const { problems, signers } = checkCoSigners(
      // The same key under another address is the same signer.
      ["", addr(key(2)), addr(key(2), 0, STAKE), addr(OWN, 0, STAKE), addr(key(4), 1), "x"],
      2,
      [OWN],
    );
    expect(signers).toBeNull();
    for (const [i, text] of [/Pegá/, null, /ya está en la lista/, /tu propia wallet/, /mainnet/, /No es una dirección válida/].entries()) {
      if (text === null) expect(problems[i]).toBeNull();
      else expect(problems[i]).toMatch(text);
    }
  });

  it("takes a threshold from 1 to everyone, and no more members than the most", () => {
    const rows = [addr(key(2)), addr(key(3))];
    for (const [threshold, ok] of [[0, false], [1, true], [3, true], [4, false], [1.5, false]] as const) {
      expect(checkCoSigners(rows, threshold, [OWN]).signers !== null, `${threshold}`).toBe(ok);
    }
    const many = (n: number) => Array.from({ length: n }, (_, i) => addr(key(i + 2)));
    expect(checkCoSigners(many(MAX_MEMBERS - 1), 2, [OWN]).signers).not.toBeNull();
    expect(checkCoSigners(many(MAX_MEMBERS), 2, [OWN]).signers).toBeNull();
  });
});

/** The network: what is sent is applied at once. */
class LiveChain extends MemoryChain {
  override async submitTx(tx?: string): Promise<string> {
    this.applyTx(tx!);
    return "";
  }
}

function memoryStorage() {
  const items = new Map<string, string>();
  return { getItem: (k: string) => items.get(k) ?? null, setItem: (k: string, v: string) => void items.set(k, v) };
}

const WAITING = { timeoutMs: 2_000, everyMs: 1 };

/** Make and fund a treasury as the screen does. */
async function make(coSigners?: CoSigners) {
  const chain = new LiveChain();
  const brewed = MeshWallet.brew();
  const words = Array.isArray(brewed) ? brewed : String(brewed).split(" ");
  const wallet = new MeshWallet({ networkId: 0, fetcher: chain, submitter: chain, key: { type: "mnemonic", words } });
  await wallet.init();
  const address = await wallet.getChangeAddress();
  for (const ada of [10, 900, 900, 900]) chain.put(address, [{ unit: "lovelace", quantity: `${ada}000000` }]);
  const ctx = { provider: chain, network: "preview", wallet } as const;
  const storage = memoryStorage();
  const store = new OwnTreasuryStore(storage, "preview");
  const started = await startTreasury(ctx, "Tesorería A", store, () => {}, WAITING, coSigners);
  // The tab closes here: another store on the same storage finishes it.
  const resumed = new OwnTreasuryStore(storage, "preview");
  expect(resumed.getSnapshot()).toEqual([started]);
  const record = await finishTreasury(ctx, resumed.getSnapshot()[0]!, 150_000_000n, resumed, () => {}, WAITING);
  const org = new OrgWallet({ ...ctx, deployment: record.wallet! });
  const settingsUtxo = chain.at(walletSettingsRef(record.settings, 0).address)[0]!;
  return { chain, ctx, address, member: deserializeAddress(address).pubKeyHash, record, org, settingsUtxo };
}

describe("the treasury the app launches", () => {
  it("is the wallet's alone by default, with the same Settings as before", async () => {
    const { org, member, settingsUtxo } = await make();
    expect((await org.fetch()).config).toEqual({ members: [member], threshold: 1 });
    expect(settingsUtxo.output.amount).toContainEqual({ unit: "lovelace", quantity: "1500000" });
  }, 60_000);

  it("holds its maker first, the co-signers and the threshold, resumed after a reload", async () => {
    const { org, member, record, settingsUtxo, address } = await make({ members: [key(2), key(3)], threshold: 2 });
    const rule = { members: [member, key(2), key(3)], threshold: 2 };
    const { config, walletUtxo } = await org.fetch();
    expect(config).toEqual(rule);
    // What the list shows while the wallet is still to be made.
    expect(decodeWalletConfig(settingsUtxo.output.plutusData!)).toEqual(rule);
    expect(BigInt(walletUtxo.output.amount.find((a) => a.unit === "lovelace")!.quantity)).toBeGreaterThan(150_000_000n);

    // The record keeps the shape of the ones browsers already hold.
    expect(Object.keys(record).sort()).toEqual(["createdAt", "name", "refundTo", "settings", "settingsTx", "wallet", "walletTx"]);
    expect(readOwnTreasury(JSON.parse(JSON.stringify(record)))).toEqual(record);
    // Its maker's key alone rules both scripts: the screen and the spec say so.
    expect(record.refundTo).toBe(address);
    expect(record.settings).toMatchObject({ authKeyHash: member, applyDelay: 0 });
    expect(record.wallet!.adminKeyHash).toBe(member);
  }, 60_000);

  // What the screen warns of: the contracts run when these are built, and the
  // only key they ask for is the maker's.
  it("leaves its maker able to change the rule or close it alone, whatever the threshold", async () => {
    const { chain, ctx, address, member, record, org, settingsUtxo } = await make({ members: [key(2), key(3)], threshold: 3 });
    const builder = () => new TxBuilder({ network: ctx.network, provider: chain });
    const auth = { kind: "key", hash: member } as const;
    const script = walletSettingsScript(record.settings);
    const { config: rule, walletUtxo } = await org.fetch();
    const validFrom = Date.UTC(2026, 0, 1);
    const proposed = await builder().build(
      proposeParts({
        script, settingsUtxo, validFrom, proposeAuth: auth, applyDelay: 0,
        datum: { current: walletConfigToData(rule), next: null, nextApply: null },
        newValue: walletConfigToData({ ...rule, threshold: 1 }),
      }),
      { payer: address },
    );
    expect(proposed.signers.keyHashes).toEqual([member]);
    chain.apply(proposed);
    const pending = proposed.outputs.map(toMeshUtxo).find((u) => u.output.address === settingsUtxo.output.address)!;
    const applied = await builder().build(
      applyParts({
        script, settingsUtxo: pending, validFrom: validFrom + 60_000, applyAuth: auth,
        datum: { current: walletConfigToData(rule), next: walletConfigToData({ ...rule, threshold: 1 }), nextApply: validFrom + 30_000 },
      }),
      { payer: address },
    );
    expect(applied.signers.keyHashes).toEqual([member]);
    chain.apply(applied);
    expect((await org.fetch()).config).toEqual({ ...rule, threshold: 1 });

    const closed = await builder().build(
      walletCloseParts({ script: org.script, walletTokenName: org.identity.nftName, walletUtxo, admin: auth }),
      { payer: address },
    );
    expect(closed.signers.keyHashes).toEqual([member]);
    chain.apply(closed);
    expect(chain.at(org.identity.address)).toEqual([]);
  }, 60_000);

  (testBlueprint !== null ? it : it.skip)("can still reserve when the most members must all sign", async () => {
    const others = Array.from({ length: MAX_MEMBERS - 1 }, (_, i) => key(i + 0x10));
    const { chain, ctx, address, member, record, org } = await make({ members: others, threshold: MAX_MEMBERS });
    const settings = settingsRefFor(
      { seedUtxo: { txHash: "ee".repeat(32), outputIndex: 0 }, authKeyHash: key(0x0e), applyDelay: 0 },
      0,
    );
    chain.put(
      settings.address,
      [{ unit: "lovelace", quantity: "2000000" }, { unit: settings.policyId + settings.tokenName, quantity: "1" }],
      serializeData(
        settingsDatumToData({
          current: cofiParamsToData({
            feeBps: 25,
            feeAddress: plutusAddressFromBech32(address),
            maxDuration: 30 * 86_400_000,
            currencies: [{ currency: ADA, feeMin: 1_000_000n }],
          }),
          next: null,
          nextApply: null,
        }),
      ),
    );
    const contract = new CofiContract({ ...ctx, settings, blueprint: testBlueprint });
    const now = Date.UTC(2026, 0, 1);
    const rest = [0, 1, 2, 3].map((outputIndex) =>
      walletIdentity({ ...record.wallet!, seedUtxo: { txHash: "cc".repeat(32), outputIndex } }, 0),
    );
    const opened = await contract.openAgreement(
      {
        invoiceHash: "ab".repeat(32),
        supplier: address,
        currency: ADA,
        parties: [org.identity, ...rest].map((wallet) => ({ wallet, amount: 50_000_000n, refundTo: address })),
        deadline: now + 86_400_000,
      },
      now,
    );
    chain.apply(opened.built);
    const built = await contract.deposit(opened.agreementId, 0, { wallet: org, signers: [member, ...others] }, now);
    // Each signature adds 32 + 64 bytes and 5 of CBOR.
    const signedBytes = built.tx.length / 2 + 101 * MAX_MEMBERS;
    expect(signedBytes).toBeLessThan(16_384);
    // The builder prices the fee for the witnesses of these keys.
    expect([...built.signers.keyHashes].sort()).toEqual([member, ...others].sort());
    const payload = encodeRequest({
      v: 1, network: "preview", agreementId: opened.agreementId, partyIx: 0, threshold: MAX_MEMBERS, tx: built.tx,
    });
    expect(payload.length + Math.ceil((101 * MAX_MEMBERS * 4) / 3)).toBeLessThan(MAX_PAYLOAD_LENGTH);
  }, 60_000);
});
