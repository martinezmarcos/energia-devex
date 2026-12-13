import type { BuiltTx, UTxO } from "@meshsdk/core";

import { type ChainProvider, fetchChainTip } from "./chain";
import type { Network, ProviderSettings } from "./config";
import type { CofiDeployment, DemoTreasury } from "./deployment";
import { MULTISIG_TTL_MS, type SignedRequest, signDepositRequest } from "./multisigDeposit";
import { freshPayer } from "./freshPayer";
import { appBlueprint } from "./protocol/app-blueprint";
import { CofiContract } from "./protocol/cofi";
import { OrgWallet } from "./protocol/wallets";
import { type Phase, signAndSend } from "./sendTx";
import type { WalletApi } from "./wallet";
import { t } from "./i18n";

// The transactions the screens send, with the connected wallet as the payer:
// it pays the network fee and the collateral, gets the change and signs.

export type ActionContext = {
  provider: ChainProvider;
  providerKind: ProviderSettings["kind"];
  network: Network;
  deployment: CofiDeployment;
  api: WalletApi;
};

/**
 * The cofi contract of the deployment, paid by the connected wallet. It waits
 * for the wallet to catch up with the chain if it has to, so read `chainNow`
 * after it: a transaction is valid for minutes from then.
 */
export async function cofiContract(ctx: ActionContext, ttlMs?: number): Promise<CofiContract> {
  const ref = ctx.deployment.referenceScript;
  let referenceScript: UTxO | undefined;
  if (ref !== undefined) {
    referenceScript = (await ctx.provider.fetchUTxOs(ref.txHash, ref.outputIndex)).find(
      (u) => u.input.outputIndex === ref.outputIndex,
    );
  }
  const payer = freshPayer(ctx.api, ctx.provider);
  await payer.getUtxos();
  return new CofiContract({
    provider: ctx.provider,
    network: ctx.network,
    wallet: payer,
    settings: ctx.deployment.settings,
    blueprint: appBlueprint,
    referenceScript,
    ttlMs,
  });
}

/** The chain's time: validity ranges start there, not at the browser's clock. */
export const chainNow = async (ctx: Pick<ActionContext, "provider" | "providerKind">): Promise<number> =>
  (await fetchChainTip(ctx.provider, ctx.providerKind)).time;

export { type Phase, signAndSend } from "./sendTx";

export type ScreenAction =
  | { kind: "deposit"; partyIx: number; treasury: DemoTreasury; signer: string }
  | { kind: "settle" }
  | { kind: "refund" };

/** The party's treasury as a Smart Wallet the deposit spends, after checking it is the agreement's. */
function treasuryWallet(ctx: ActionContext, treasury: DemoTreasury): OrgWallet {
  const deployment = treasury.wallet;
  if (deployment === undefined) throw new Error(t({
    es: "Esta tesorería no está completa en el despliegue.",
    en: "This treasury is incomplete in the deployment.",
    pt: "Esta tesouraria está incompleta na implantação.",
    fr: "Cette trésorerie est incomplète dans le déploiement.",
    it: "Questa tesoreria è incompleta nel deployment.",
  }));
  const wallet = new OrgWallet({ provider: ctx.provider, network: ctx.network, wallet: ctx.api, deployment });
  if (wallet.identity.policyId !== treasury.policyId) {
    throw new Error(t({
      es: "El despliegue no coincide con la tesorería del acuerdo.",
      en: "The deployment does not match the agreement's treasury.",
      pt: "A implantação não corresponde à tesouraria do acordo.",
      fr: "Le déploiement ne correspond pas à la trésorerie de l'accord.",
      it: "Il deployment non corrisponde alla tesoreria dell'accordo.",
    }));
  }
  return wallet;
}

/**
 * Build, sign and send an action on a live agreement. A deposit pays the
 * party's share from its Smart Wallet; the connected wallet signs both as the
 * payer and as the treasury member `signer`.
 */
export async function runAction(
  ctx: ActionContext,
  agreementId: string,
  action: ScreenAction,
  onPhase: (phase: Phase) => void,
): Promise<string> {
  onPhase("building");
  const contract = await cofiContract(ctx);
  const now = await chainNow(ctx);
  let built: BuiltTx;
  if (action.kind === "deposit") {
    const wallet = treasuryWallet(ctx, action.treasury);
    built = await contract.deposit(agreementId, action.partyIx, { wallet, signers: [action.signer] }, now);
  } else if (action.kind === "settle") {
    built = await contract.settle(agreementId, now);
  } else {
    built = await contract.refund(agreementId, now);
  }
  return signAndSend(built, onPhase);
}

// ---------------------------------------------------------------------------
// A deposit for a treasury that needs several signatures (SCRUM-57)

export { MULTISIG_TTL_MS, type SignedRequest } from "./multisigDeposit";

export type MultisigDeposit = { partyIx: number; treasury: DemoTreasury; signer: string; coSigners: string[] };

/** `signDepositRequest` with the connected wallet, the deployment and the chain's time. */
export async function prepareMultisigDeposit(
  ctx: ActionContext,
  agreementId: string,
  deposit: MultisigDeposit,
  onPhase: (phase: Phase) => void,
): Promise<SignedRequest> {
  onPhase("building");
  const wallet = treasuryWallet(ctx, deposit.treasury);
  const contract = await cofiContract(ctx, MULTISIG_TTL_MS);
  const now = await chainNow(ctx);
  return signDepositRequest(
    { contract, wallet, api: ctx.api, network: ctx.network, now },
    agreementId,
    deposit.partyIx,
    deposit.signer,
    deposit.coSigners,
    onPhase,
  );
}
