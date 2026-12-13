import { type NetworkInput, toMeshUtxo } from "@meshsdk/core";

import type { Network } from "./config";
import {
  collectWitnesses,
  type DepositSummary,
  encodeRequest,
  inspectDeposit,
  type SignatureStatus,
  type SigningRequest,
  signatureStatus,
} from "./multisig";
import type { TreasuryRule } from "./organizations";
import type { Agreement } from "./protocol/agreements";
import type { CofiContract } from "./protocol/cofi";
import type { OrgWallet } from "./protocol/wallets";
import type { Phase } from "./sendTx";
import type { WalletApi } from "./wallet";
import { t } from "./i18n";

// The first signature of a deposit for a treasury that needs several
// (SCRUM-57): build it, have the connected wallet sign it without sending
// it, check it as a co-signer will, and make the link's request. Apart from
// ./cofiActions.ts, which reads the bundled blueprint, so that the tests run
// it against an in-memory chain.

/**
 * How long a deposit waits for its co-signers, capped by the agreement's
 * deadline: a single-signature deposit keeps `TX_TTL_MS`. A validity bound
 * must stay within the network's forecast horizon (about a day and a half on
 * preprod and preview).
 */
export const MULTISIG_TTL_MS = 12 * 3_600_000;

/** A deposit signed by the member who started it, ready to hand to the co-signers. */
export type SignedRequest = {
  request: SigningRequest;
  /** The agreement it was built on, as the chain had it. */
  agreement: Agreement;
  /** What goes after `#/firmar/` (./routes.ts `signingUrl`). */
  payload: string;
  /** What the transaction does, as a co-signer's screen will check it. */
  summary: DepositSummary;
  status: SignatureStatus;
};

export type DepositRequestInput = {
  /** Paid by the connected wallet, with `MULTISIG_TTL_MS`. */
  contract: CofiContract;
  /** The party's treasury. */
  wallet: OrgWallet;
  /** The connected wallet: the payer and the first member to sign. */
  api: Pick<WalletApi, "signTx">;
  network: Network;
  /** The chain's slot clock, when it is not the network's own (a devnet). */
  clock?: NetworkInput;
  /** POSIX ms, the chain's. */
  now: number;
};

/**
 * Build the deposit of party `partyIx` for `signer` and the `coSigners` they
 * chose (exactly the treasury's threshold in all), have the connected wallet
 * sign it without sending it (CIP-30 `signTx(tx, true)`), and return the
 * request for the co-signers. Before handing it out, the transaction goes
 * through the same check a co-signer's screen runs (`inspectDeposit`), and
 * must hold the signer's member signature and the payer's.
 */
export async function signDepositRequest(
  input: DepositRequestInput,
  agreementId: string,
  partyIx: number,
  signer: string,
  coSigners: string[],
  onPhase: (phase: Phase) => void,
): Promise<SignedRequest> {
  const { contract, wallet, api, network, now, clock = network } = input;
  onPhase("building");
  const [agreement, { walletUtxo, config }] = await Promise.all([
    contract.fetchAgreement(agreementId),
    wallet.fetch(),
  ]);
  const rule: TreasuryRule = { members: config.members, threshold: config.threshold };
  const signers = [signer, ...coSigners];
  const members = new Set(rule.members);
  if (
    new Set(signers).size !== signers.length ||
    !signers.every((k) => members.has(k)) ||
    signers.length !== rule.threshold
  ) {
    throw new Error(t({
      es: `Elegí exactamente ${rule.threshold - 1} miembros distintos de vos para firmar después.`,
      en: `Choose exactly ${rule.threshold - 1} members other than you to sign next.`,
      pt: `Escolha exatamente ${rule.threshold - 1} membros diferentes de você para assinar depois.`,
      fr: `Choisissez exactement ${rule.threshold - 1} membres autres que vous pour signer ensuite.`,
      it: `Scegli esattamente ${rule.threshold - 1} membri diversi da te per firmare dopo.`,
    }));
  }
  const built = await contract.deposit(agreementId, partyIx, { wallet, signers }, now);

  onPhase("signing");
  const witnesses = await api.signTx(built.tx, true, false);
  // The keys the fee was priced for: the payer's inputs and the required signers.
  const { tx } = await collectWitnesses(built.tx, witnesses, built.signers.keyHashes);

  const inspection = inspectDeposit(tx, {
    network: clock,
    cofiAddress: contract.script.address,
    agreement,
    partyIx,
    walletUtxo,
    rule,
    spent: [...built.inputs, ...(built.collateral?.inputs ?? [])].map(toMeshUtxo),
    now,
  });
  if (!inspection.ok) {
    throw new Error(
      t({
        es: "La transacción preparada no pasó la verificación; no se generó el link. Volvé a intentar.",
        en: "The prepared transaction failed the check; no link was made. Try again.",
        pt: "A transação preparada não passou na verificação; o link não foi gerado. Tente de novo.",
        fr: "La transaction préparée n'a pas passé la vérification ; aucun lien n'a été créé. Réessayez.",
        it: "La transazione preparata non ha superato la verifica; il link non è stato creato. Riprova.",
      }) + ` (${inspection.problems.map((p) => p.code).join(", ")})`,
    );
  }
  const status = await signatureStatus(tx, rule, inspection.summary.payerKeyHashes);
  if (!status.signed.includes(signer)) {
    throw new Error(t({
      es: "Tu wallet firmó, pero no con la clave de miembro de la tesorería. Usá la cuenta de la wallet que es miembro.",
      en: "Your wallet signed, but not with the treasury member's key. Use the wallet account that is a member.",
      pt: "Sua carteira assinou, mas não com a chave de membro da tesouraria. Use a conta da carteira que é membro.",
      fr: "Votre portefeuille a signé, mais pas avec la clé de membre de la trésorerie. Utilisez le compte du portefeuille qui est membre.",
      it: "Il tuo wallet ha firmato, ma non con la chiave di membro della tesoreria. Usa l'account del wallet che è membro.",
    }));
  }
  if (status.payerPending.length > 0 || status.invalid.length > 0 || status.unexpected.length > 0) {
    throw new Error(t({
      es: "Tu wallet no firmó todo lo que paga (la comisión de la red y la garantía). Volvé a intentar.",
      en: "Your wallet did not sign everything it pays (the network fee and the collateral). Try again.",
      pt: "Sua carteira não assinou tudo o que paga (a taxa da rede e a garantia). Tente de novo.",
      fr: "Votre portefeuille n'a pas signé tout ce qu'il paie (les frais de réseau et la garantie). Réessayez.",
      it: "Il tuo wallet non ha firmato tutto ciò che paga (la commissione di rete e la garanzia). Riprova.",
    }));
  }
  const request: SigningRequest = { v: 1, network, agreementId, partyIx, threshold: rule.threshold, tx };
  return { request, agreement, payload: encodeRequest(request), summary: inspection.summary, status };
}

