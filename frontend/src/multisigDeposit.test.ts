import {
  type Asset,
  deserializeAddress,
  MeshWallet,
  pubKeyAddress,
  serializeAddressObj,
  serializeData,
} from "@meshsdk/core";
import { settingsDatumToData, walletConfigToData, walletDatumToData } from "@contracts-library/meshjs";
import { beforeAll, describe, expect, it } from "vitest";

import { decodeRequest, requiredSignersOf } from "./multisig";
import { MULTISIG_TTL_MS, signDepositRequest } from "./multisigDeposit";
import type { TreasuryRule } from "./organizations";
import { pendingState } from "./pendingSignatures";
import { type Agreement, agreementFromUtxo, plutusAddressFromBech32 } from "./protocol/agreements";
import { testBlueprint } from "./protocol/blueprint.fixture";
import { ADA, CofiContract, type CofiParams, cofiParamsToData } from "./protocol/cofi";
import { settingsRefFor } from "./protocol/settings";
import {
  DEFAULT_WALLET_TOKEN_NAME,
  OrgWallet,
  type SmartWalletDeployment,
  walletIdentity,
  walletSettingsRef,
} from "./protocol/wallets";
import type { Phase } from "./sendTx";
import { MemoryChain } from "./testing/memory-chain";

// The initiator's side of a 2-of-3 treasury's deposit, against an in-memory
// chain (the real scripts run on the build), with a MeshWallet from a fresh
// test mnemonic standing in for the connected CIP-30 wallet. Nothing is
// submitted. The cofi script comes from blueprint/plutus.json: these tests
// skip without it.

const NETWORK = "preview";
const HOUR = 3_600_000;
const NOW = Date.UTC(2026, 0, 1);
const DEADLINE = NOW + 48 * HOUR;
const ADA_1 = 1_000_000n;

const addr = (keyHash: string) => serializeAddressObj(pubKeyAddress(keyHash), 0);
const lovelace = (amount: bigint): Asset => ({ unit: "lovelace", quantity: amount.toString() });
const OPENER = addr("01".repeat(28));
const SETTINGS_REF = settingsRefFor(
  { seedUtxo: { txHash: "ee".repeat(32), outputIndex: 0 }, authKeyHash: "0e".repeat(28), applyDelay: 0 },
  0,
);
const PARAMS: CofiParams = {
  feeBps: 25,
  feeAddress: plutusAddressFromBech32(addr("03".repeat(28))),
  maxDuration: 30 * 24 * HOUR,
  currencies: [{ currency: ADA, feeMin: ADA_1 }],
};

type Signer = { wallet: MeshWallet; keyHash: string; address: string };

async function signer(): Promise<Signer> {
  const brewed = MeshWallet.brew();
  const words = Array.isArray(brewed) ? brewed : String(brewed).split(" ");
  const wallet = new MeshWallet({ networkId: 0, key: { type: "mnemonic", words } });
  await wallet.init();
  const address = await wallet.getChangeAddress();
  return { wallet, address, keyHash: deserializeAddress(address).pubKeyHash };
}

let members: [Signer, Signer, Signer];
let outsider: Signer;
let rule: TreasuryRule;

beforeAll(async () => {
  members = [await signer(), await signer(), await signer()];
  outsider = await signer();
  rule = { members: members.map((m) => m.keyHash), threshold: 2 };
});

function putTreasury(chain: MemoryChain, tag: string, treasuryRule: TreasuryRule) {
  const deployment: SmartWalletDeployment = {
    settings: { seedUtxo: { txHash: tag.repeat(32), outputIndex: 0 }, authKeyHash: treasuryRule.members[0]!, applyDelay: 0 },
    seedUtxo: { txHash: tag.repeat(32), outputIndex: 1 },
    adminKeyHash: treasuryRule.members[0]!,
    walletTokenName: DEFAULT_WALLET_TOKEN_NAME,
  };
  const identity = walletIdentity(deployment, 0);
  const settings = walletSettingsRef(deployment.settings, 0);
  chain.put(
    settings.address,
    [lovelace(2n * ADA_1), { unit: settings.policyId + settings.tokenName, quantity: "1" }],
    serializeData(settingsDatumToData({ current: walletConfigToData(treasuryRule), next: null, nextApply: null })),
  );
  chain.put(
    identity.address,
    [lovelace(200n * ADA_1), { unit: identity.policyId + identity.nftName, quantity: "1" }],
    serializeData(walletDatumToData({ spenders: [], depositors: [] })),
  );
  return { identity, wallet: new OrgWallet({ provider: chain, wallet: undefined as never, network: NETWORK, deployment }) };
}

/** A live agreement whose party A is the 2-of-3 treasury; `payer` funded. */
async function setup(payer: Signer) {
  const chain = new MemoryChain();
  chain.put(
    SETTINGS_REF.address,
    [lovelace(2n * ADA_1), { unit: SETTINGS_REF.policyId + SETTINGS_REF.tokenName, quantity: "1" }],
    serializeData(settingsDatumToData({ current: cofiParamsToData(PARAMS), next: null, nextApply: null })),
  );
  chain.put(OPENER, [lovelace(100n * ADA_1)]);
  chain.put(payer.address, [lovelace(100n * ADA_1)]);
  chain.put(payer.address, [lovelace(10n * ADA_1)]);
  const treasury = putTreasury(chain, "a1", rule);
  const other = putTreasury(chain, "b2", { members: ["0b".repeat(28)], threshold: 1 });
  const contract = (wallet: string, ttlMs?: number) =>
    new CofiContract({ provider: chain, network: NETWORK, wallet, settings: SETTINGS_REF, blueprint: testBlueprint, ttlMs });
  const opened = await contract(OPENER).openAgreement(
    {
      invoiceHash: "ab".repeat(32),
      supplier: addr("02".repeat(28)),
      currency: ADA,
      parties: [
        { wallet: treasury.identity, amount: 80n * ADA_1, refundTo: OPENER },
        { wallet: other.identity, amount: 20n * ADA_1, refundTo: OPENER },
      ],
      deadline: DEADLINE,
    },
    NOW,
  );
  chain.apply(opened.built);
  const agreement = (): Agreement =>
    chain
      .at(contract(OPENER).script.address)
      .map((u) => agreementFromUtxo(u, contract(OPENER).script.policyId))
      .find((a): a is Agreement => a !== null)!;
  return { chain, opened, treasury, agreement, multisigContract: contract(payer.address, MULTISIG_TTL_MS) };
}

const run = async (
  ctx: Awaited<ReturnType<typeof setup>>,
  api: Signer,
  signerKey: string,
  coSigners: string[],
  phases: Phase[] = [],
) =>
  signDepositRequest(
    { contract: ctx.multisigContract, wallet: ctx.treasury.wallet, api: api.wallet, network: NETWORK, now: NOW + HOUR },
    ctx.opened.agreementId,
    0,
    signerKey,
    coSigners,
    (phase) => phases.push(phase),
  );

(testBlueprint !== null ? describe : describe.skip)("the initiator of a 2-of-3 deposit", () => {
  it("signs without sending and makes the co-signers' request", async () => {
    const ctx = await setup(members[0]);
    const phases: Phase[] = [];
    const result = await run(ctx, members[0], members[0].keyHash, [members[2].keyHash], phases);
    expect(phases).toEqual(["building", "signing"]);

    expect(decodeRequest(result.payload)).toEqual(result.request);
    expect(result.request).toMatchObject({ v: 1, network: NETWORK, agreementId: ctx.opened.agreementId, partyIx: 0, threshold: 2 });
    // Exactly the threshold: the initiator and the one co-signer chosen.
    expect([...requiredSignersOf(result.request.tx)].sort()).toEqual([members[0].keyHash, members[2].keyHash].sort());
    // The screen judges the request by the agreement it spends, not by an older list.
    expect(result.agreement.utxo.input).toEqual(ctx.agreement().utxo.input);
    expect(result.status).toMatchObject({ signed: [members[0].keyHash], pending: [members[2].keyHash], missing: 1, payerPending: [], ready: false });
    // Valid for 12 hours from the chain's time, as a co-signer's screen reads it.
    expect(result.summary.validUntil).toBe(NOW + HOUR + MULTISIG_TTL_MS);
    expect(result.summary.payerKeyHashes).toEqual([members[0].keyHash]);
    // Nothing was sent: the agreement still waits for party A.
    expect(ctx.agreement().datum.parties[0]!.deposited).toBe(false);
  });

  it("caps the validity at the deadline", async () => {
    const ctx = await setup(members[0]);
    const result = await signDepositRequest(
      { contract: ctx.multisigContract, wallet: ctx.treasury.wallet, api: members[0].wallet, network: NETWORK, now: DEADLINE - HOUR },
      ctx.opened.agreementId, 0, members[0].keyHash, [members[1].keyHash], () => {},
    );
    expect(result.summary.validUntil).toBeLessThanOrEqual(DEADLINE);
    expect(result.summary.validUntil).toBeGreaterThan(DEADLINE - 2_000);
  });

  it("asks for exactly threshold - 1 distinct co-signers, all members", async () => {
    const ctx = await setup(members[0]);
    for (const coSigners of [
      [],
      [members[1].keyHash, members[2].keyHash],
      [members[0].keyHash],
      [outsider.keyHash],
    ]) {
      await expect(run(ctx, members[0], members[0].keyHash, coSigners)).rejects.toThrow(/exactamente 1 miembros/);
    }
  });

  it("refuses when the wallet does not sign with the member's key", async () => {
    // The connected wallet pays, but the member key named is not one of its own.
    const ctx = await setup(outsider);
    await expect(run(ctx, outsider, members[0].keyHash, [members[1].keyHash])).rejects.toThrow(/clave de miembro/);
  });

  it("refuses when the wallet does not sign as the payer", async () => {
    // Member 1 signs, but the deposit is paid from another wallet's funds.
    const ctx = await setup(outsider);
    await expect(run(ctx, members[0], members[0].keyHash, [members[1].keyHash])).rejects.toThrow(/no firmó todo lo que paga/);
  });

  it("keeps a request on screen only while it can still be signed", async () => {
    const ctx = await setup(members[0]);
    const { payload } = await run(ctx, members[0], members[0].keyHash, [members[1].keyHash]);
    const pending = { payload, createdAt: NOW + HOUR };
    const at = { network: NETWORK, agreement: ctx.agreement(), partyIx: 0, now: NOW + 2 * HOUR } as const;

    const valid = pendingState(pending, at);
    expect(valid.kind === "valid" ? valid.validUntil : null).toBe(NOW + HOUR + MULTISIG_TTL_MS);
    expect(pendingState(pending, { ...at, now: NOW + HOUR + MULTISIG_TTL_MS })).toEqual({ kind: "stale", reason: "expired" });
    expect(pendingState(pending, { ...at, partyIx: 1 })).toEqual({ kind: "stale", reason: "other-agreement" });
    expect(pendingState(pending, { ...at, network: "preprod" })).toEqual({ kind: "stale", reason: "other-agreement" });
    expect(pendingState({ ...pending, payload: "garbage!" }, at)).toEqual({ kind: "stale", reason: "corrupt" });
    // Another reservation spent the agreement UTxO: a new one stands in its place.
    const moved = { ...at.agreement, utxo: { ...at.agreement.utxo, input: { txHash: "cd".repeat(32), outputIndex: 0 } } };
    expect(pendingState(pending, { ...at, agreement: moved })).toEqual({ kind: "stale", reason: "agreement-changed" });
    const deposited = {
      ...at.agreement,
      datum: { ...at.agreement.datum, parties: at.agreement.datum.parties.map((p, i) => (i === 0 ? { ...p, deposited: true } : p)) },
    };
    expect(pendingState(pending, { ...at, agreement: deposited })).toEqual({ kind: "stale", reason: "agreement-changed" });
  });
});
