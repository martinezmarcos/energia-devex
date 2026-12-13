import { networkConfig, TxBuilder } from "@meshsdk/core";

import { type OwnTreasury, type OwnTreasuryStore } from "./ownTreasuries";
import { findSettingsUtxo, paymentKeyHash, type SettingsInput } from "./protocol/settings";
import { fundWallet, launchWalletSettings, mintSmartWallet, OrgWallet, walletSettingsRef } from "./protocol/wallets";
import { signAndSend } from "./sendTx";
import type { CoSigners } from "./treasuryMembers";
import { t } from "./i18n";

// Making a treasury from the app and putting funds in it, with the connected
// wallet as the payer and a member of the treasury: its only one, unless the
// person names co-signers (./treasuryMembers.ts). The steps:
//
//   1. the wallet's Settings, holding its rule (this wallet, 1 of 1, by default);
//   2. the Smart Wallet, once the Settings is on chain (the mint checks it);
//   3. the first deposit, once the wallet is on chain.
//
// Each step waits for its own block, and for the browser wallet to see that
// block too: the next transaction must not take an input this one spent. The
// record is saved as soon as a step is sent, so a reload resumes the rest, and
// a resumed step first checks that the one before it is on chain.
//
// The connected wallet's key is also the authority of both scripts: alone, it
// may propose and apply another rule (with no delay), and close the treasury
// taking its funds. An M-of-N rule does not bind whoever made the treasury
// (spec/cofi.md §9.10).

/** The connected wallet, the chain and the network: what every step needs. */
export type TreasuryContext = SettingsInput;

export type TreasuryStep = "settings" | "wallet" | "deposit";
export type TreasuryPhase = "building" | "signing" | "sending" | "confirming";
export type TreasuryProgress = { step: TreasuryStep; phase: TreasuryPhase };

/** How long a step waits for its block, and how often it looks. */
export type Waiting = { timeoutMs: number; everyMs: number };
const WAITING: Waiting = { timeoutMs: 5 * 60_000, everyMs: 4_000 };

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(check: () => Promise<boolean>, waiting: Waiting): Promise<void> {
  const deadline = Date.now() + waiting.timeoutMs;
  for (;;) {
    // A provider error counts as "not yet": it is retried until the deadline.
    if (await check().catch(() => false)) return;
    if (Date.now() >= deadline) {
      throw new Error(
        t({
          es: "La red todavía no confirmó el paso anterior. Tu tesorería quedó guardada: continuala en un rato desde esta lista.",
          en: "The network has not confirmed the previous step yet. Your treasury is saved: continue it from this list in a while.",
          pt: "A rede ainda não confirmou a etapa anterior. Sua tesouraria ficou salva: continue daqui a pouco a partir desta lista.",
          fr: "Le réseau n'a pas encore confirmé l'étape précédente. Votre trésorerie est enregistrée : reprenez-la dans un moment depuis cette liste.",
          it: "La rete non ha ancora confermato il passaggio precedente. La tua tesoreria è salvata: riprendila tra poco da questo elenco.",
        }),
      );
    }
    await sleep(waiting.everyMs);
  }
}

/** Whether the paying wallet no longer offers this input, i.e. it has seen it spent. */
async function walletSpent(ctx: TreasuryContext, input: { txHash: string; outputIndex: number }): Promise<boolean> {
  const { utxos } = await new TxBuilder({ network: ctx.network, provider: ctx.provider }).readPayer(ctx.wallet);
  return !utxos.some((u) => u.txHash === input.txHash && u.outputIndex === input.outputIndex);
}

const networkIdOf = (ctx: TreasuryContext) => networkConfig(ctx.network).networkId;

/** How long to wait for the browser wallet to list a confirmed transaction's change. */
const WALLET_SYNC_MS = 60_000;

/**
 * Wait for a sent transaction's block, then for the paying wallet to list the
 * change it got back. A wallet that never lists it (no change) is waited for
 * a minute at most: the transaction is on chain either way.
 */
async function confirmed(
  ctx: TreasuryContext,
  txHash: string,
  step: TreasuryStep,
  onProgress: (progress: TreasuryProgress) => void,
  waiting: Waiting,
): Promise<void> {
  onProgress({ step, phase: "confirming" });
  await waitFor(async () => (await ctx.provider.fetchUTxOs(txHash)).length > 0, waiting);
  const payer = new TxBuilder({ network: ctx.network, provider: ctx.provider });
  await waitFor(async () => (await payer.readPayer(ctx.wallet)).utxos.some((u) => u.txHash === txHash), {
    ...waiting,
    timeoutMs: Math.min(WALLET_SYNC_MS, waiting.timeoutMs),
  }).catch(() => {});
}

/**
 * Step 1: send the treasury's Settings, keep the record, and wait for its
 * block. The connected wallet is its first member; alone (1 of 1) without
 * `coSigners`. The record does not hold the rule: it is read from the chain.
 */
export async function startTreasury(
  ctx: TreasuryContext,
  name: string,
  store: OwnTreasuryStore,
  onProgress: (progress: TreasuryProgress) => void,
  waiting: Waiting = WAITING,
  coSigners: CoSigners = { members: [], threshold: 1 },
): Promise<OwnTreasury> {
  onProgress({ step: "settings", phase: "building" });
  const { changeAddress } = await new TxBuilder({ network: ctx.network, provider: ctx.provider }).readPayer(ctx.wallet);
  const member = paymentKeyHash(changeAddress);
  const launch = await launchWalletSettings({
    ...ctx,
    config: { members: [member, ...coSigners.members], threshold: coSigners.threshold },
  });
  const txHash = await signAndSend(launch.built, (phase) => onProgress({ step: "settings", phase }));
  const record: OwnTreasury = {
    name: name.trim(),
    refundTo: changeAddress,
    settings: launch.settings,
    settingsTx: txHash,
    createdAt: Date.now(),
  };
  store.save(record);
  await confirmed(ctx, txHash, "settings", onProgress, waiting);
  return record;
}

/** Step 2, if not done: mint the Smart Wallet on the confirmed Settings, keep it, and wait for its block. */
export async function mintTreasury(
  ctx: TreasuryContext,
  record: OwnTreasury,
  store: OwnTreasuryStore,
  onProgress: (progress: TreasuryProgress) => void,
  waiting: Waiting = WAITING,
): Promise<OwnTreasury> {
  if (record.wallet !== undefined) return record;
  // A resumed record: its Settings may still be on its way.
  const ref = walletSettingsRef(record.settings, networkIdOf(ctx));
  if ((await findSettingsUtxo(ctx.provider, ref).catch(() => undefined)) === undefined) {
    onProgress({ step: "settings", phase: "confirming" });
    await waitFor(async () => (await findSettingsUtxo(ctx.provider, ref)) !== undefined, waiting);
  }
  await waitFor(() => walletSpent(ctx, record.settings.seedUtxo), waiting);

  onProgress({ step: "wallet", phase: "building" });
  const minted = await mintSmartWallet({ ...ctx, settings: record.settings });
  const txHash = await signAndSend(minted.built, (phase) => onProgress({ step: "wallet", phase }));
  const done: OwnTreasury = { ...record, wallet: minted.deployment, walletTx: txHash };
  store.save(done);
  await confirmed(ctx, txHash, "wallet", onProgress, waiting);
  return done;
}

/** Step 3, or any later deposit: put `lovelace` from the connected wallet into the treasury. */
export async function fundTreasury(
  ctx: TreasuryContext,
  record: OwnTreasury,
  lovelace: bigint,
  onProgress: (progress: TreasuryProgress) => void,
  waiting: Waiting = WAITING,
): Promise<string> {
  const deployment = record.wallet;
  if (deployment === undefined) throw new Error(t({
    es: "Esta tesorería todavía no tiene su wallet.",
    en: "This treasury does not have its wallet yet.",
    pt: "Esta tesouraria ainda não tem sua carteira.",
    fr: "Cette trésorerie n'a pas encore son portefeuille.",
    it: "Questa tesoreria non ha ancora il suo wallet.",
  }));
  if (lovelace <= 0n) throw new Error(t({
    es: "El monto tiene que ser mayor que cero.",
    en: "The amount has to be more than zero.",
    pt: "O valor tem que ser maior que zero.",
    fr: "Le montant doit être supérieur à zéro.",
    it: "L'importo deve essere maggiore di zero.",
  }));
  const org = new OrgWallet({ ...ctx, deployment });
  // A resumed record: its wallet may still be on its way.
  if ((await org.fetch().catch(() => undefined)) === undefined) {
    onProgress({ step: "wallet", phase: "confirming" });
    await waitFor(async () => (await org.fetch()) !== undefined, waiting);
  }
  await waitFor(() => walletSpent(ctx, deployment.seedUtxo), waiting);

  onProgress({ step: "deposit", phase: "building" });
  const built = await fundWallet({ ...ctx, org, assets: [{ unit: "lovelace", quantity: lovelace.toString() }] });
  const txHash = await signAndSend(built, (phase) => onProgress({ step: "deposit", phase }));
  await confirmed(ctx, txHash, "deposit", onProgress, waiting);
  return txHash;
}

/** Every step from where the record stands: the wallet if missing, then the first deposit if asked. */
export async function finishTreasury(
  ctx: TreasuryContext,
  record: OwnTreasury,
  firstDeposit: bigint,
  store: OwnTreasuryStore,
  onProgress: (progress: TreasuryProgress) => void,
  waiting: Waiting = WAITING,
): Promise<OwnTreasury> {
  const withWallet = await mintTreasury(ctx, record, store, onProgress, waiting);
  if (firstDeposit > 0n) await fundTreasury(ctx, withWallet, firstDeposit, onProgress, waiting);
  return withWallet;
}
