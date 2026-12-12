import type { BuiltTx, UTxO } from "@meshsdk/core";

import { type ChainProvider, fetchChainTip } from "./chain";
import type { Network, ProviderSettings } from "./config";
import type { CofiDeployment, DemoTreasury } from "./deployment";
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

/** The cofi contract of the deployment, paid by the connected wallet. */
export async function cofiContract(ctx: ActionContext): Promise<CofiContract> {
  const ref = ctx.deployment.referenceScript;
  let referenceScript: UTxO | undefined;
  if (ref !== undefined) {
    referenceScript = (await ctx.provider.fetchUTxOs(ref.txHash, ref.outputIndex)).find(
      (u) => u.input.outputIndex === ref.outputIndex,
    );
  }
  return new CofiContract({
    provider: ctx.provider,
    network: ctx.network,
    wallet: ctx.api,
    settings: ctx.deployment.settings,
    blueprint: appBlueprint,
    referenceScript,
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
    const deployment = action.treasury.wallet;
    if (deployment === undefined) throw new Error(t({
      es: "Esta tesorería no está completa en el despliegue.",
      en: "This treasury is incomplete in the deployment.",
      pt: "Esta tesouraria está incompleta na implantação.",
      fr: "Cette trésorerie est incomplète dans le déploiement.",
      it: "Questa tesoreria è incompleta nel deployment.",
    }));
    const wallet = new OrgWallet({ provider: ctx.provider, network: ctx.network, wallet: ctx.api, deployment });
    if (wallet.identity.policyId !== action.treasury.policyId) {
      throw new Error(t({
        es: "El despliegue no coincide con la tesorería del acuerdo.",
        en: "The deployment does not match the agreement's treasury.",
        pt: "A implantação não corresponde à tesouraria do acordo.",
        fr: "Le déploiement ne correspond pas à la trésorerie de l'accord.",
        it: "Il deployment non corrisponde alla tesoreria dell'accordo.",
      }));
    }
    built = await contract.deposit(agreementId, action.partyIx, { wallet, signers: [action.signer] }, now);
  } else if (action.kind === "settle") {
    built = await contract.settle(agreementId, now);
  } else {
    built = await contract.refund(agreementId, now);
  }
  return signAndSend(built, onPhase);
}
