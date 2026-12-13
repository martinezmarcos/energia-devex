import type { IFetcher, UTxO } from "@meshsdk/core";

import { type ChainProvider, REFRESH_MS } from "./chain";
import type { Network, ProviderSettings } from "./config";
import { WalletBehindError } from "./freshPayer";
import { type CofiParams, decodeCofiSettings } from "./protocol/cofi";
import { findSettingsUtxo, type SettingsRef } from "./protocol/settings";
import { t } from "./i18n";

// How the agreement screens read cofi from the chain, through the app's
// provider (Demeter or Koios), and how they report what went wrong.

/** The status of an HTTP error, which Mesh throws as a JSON string. */
export function httpStatus(error: unknown): number | undefined {
  if (typeof error !== "string") return undefined;
  try {
    const { status } = JSON.parse(error) as { status?: unknown };
    return typeof status === "number" ? status : undefined;
  } catch {
    return undefined;
  }
}

const unread = () =>
  t({
    es: "El proveedor no devolvió los UTxOs de la dirección. La app vuelve a probar sola.",
    en: "The provider did not return the address's UTxOs. The app tries again by itself.",
    pt: "O provedor não devolveu os UTxOs do endereço. O app tenta de novo sozinho.",
    fr: "Le fournisseur n'a pas renvoyé les UTxO de l'adresse. L'application réessaie toute seule.",
    it: "Il provider non ha restituito gli UTxO dell'indirizzo. L'app riprova da sola.",
  });

type KoiosUtxo = { asset_list?: { policy_id?: unknown; asset_name?: unknown }[] | null };

/** Whether Koios's `address_info` rows list a UTxO (holding `asset`, when given). */
export function koiosHolds(rows: unknown[], asset?: string): boolean {
  const utxos = rows.flatMap((row) => {
    const set = (row as { utxo_set?: unknown } | null)?.utxo_set;
    return Array.isArray(set) ? (set as KoiosUtxo[]) : [];
  });
  if (asset === undefined) return utxos.length > 0;
  return utxos.some((u) =>
    (u.asset_list ?? []).some((a) => `${String(a.policy_id)}${String(a.asset_name ?? "")}` === asset),
  );
}

/**
 * Mesh's providers answer an empty list when reading an address fails (a 429
 * from Demeter, for one). An empty answer is confirmed with a direct request,
 * which throws on failure: an empty list then really means no UTxOs. Answers
 * with UTxOs need no confirmation.
 */
export function checkedFetcher(
  provider: Pick<ChainProvider, "fetchAddressUTxOs" | "get" | "post">,
  kind: ProviderSettings["kind"],
): Pick<IFetcher, "fetchAddressUTxOs"> {
  return {
    async fetchAddressUTxOs(address: string, asset?: string): Promise<UTxO[]> {
      const utxos = await provider.fetchAddressUTxOs(address, asset);
      if (utxos.length > 0) return utxos;
      if (kind === "koios") {
        const rows: unknown = await provider.post("address_info", { _addresses: [address] });
        if (!Array.isArray(rows)) throw new Error(t({
          es: "Respuesta inesperada del proveedor: address_info",
          en: "Unexpected answer from the provider: address_info",
          pt: "Resposta inesperada do provedor: address_info",
          fr: "Réponse inattendue du fournisseur : address_info",
          it: "Risposta inattesa dal provider: address_info",
        }));
        if (koiosHolds(rows, asset)) throw new Error(unread());
        return utxos;
      }
      try {
        const filter = asset === undefined ? "" : `/${asset}`;
        const page: unknown = await provider.get(`addresses/${address}/utxos${filter}?count=1&page=1`);
        if (Array.isArray(page) && page.length > 0) throw new Error(unread());
      } catch (error) {
        // Blockfrost answers 404 for an address that never held anything.
        if (httpStatus(error) !== 404) throw error;
      }
      return utxos;
    },
  };
}

/** The protocol's active terms (fee, allowlist, longest term), from its Settings UTxO. */
export async function readProtocolParams(
  fetcher: Pick<IFetcher, "fetchAddressUTxOs">,
  settings: SettingsRef,
): Promise<CofiParams> {
  const utxo = await findSettingsUtxo(fetcher as IFetcher, settings);
  if (utxo === undefined) {
    throw new Error(
      t({
        es: "No se encontró el Settings del protocolo en la red. ¿Corrió el despliegue?",
        en: "The protocol's Settings was not found on the network. Did the deployment run?",
        pt: "O Settings do protocolo não foi encontrado na rede. A implantação foi feita?",
        fr: "Le Settings du protocole est introuvable sur le réseau. Le déploiement a-t-il eu lieu ?",
        it: "Il Settings del protocollo non è stato trovato sulla rete. Il deployment è stato eseguito?",
      }),
    );
  }
  return decodeCofiSettings(utxo.output.plutusData!);
}

/** Longest wait between reads after errors: Demeter's 429 says nothing of when to retry. */
export const MAX_BACKOFF_MS = 8 * REFRESH_MS;

/** How long to wait before the next read: the app's pace, doubled after each failure in a row. */
export function nextReadDelay(failures: number): number {
  return Math.min(REFRESH_MS * 2 ** Math.max(0, failures), MAX_BACKOFF_MS);
}

/** A transaction on the network's explorer. */
export function explorerTxUrl(network: Network, txHash: string): string {
  return `https://${network}.cardanoscan.io/transaction/${txHash}`;
}

/** What went wrong building, signing or sending a transaction, in words for the person. */
/** What a failed transaction was for, in the words the screen uses. */
export type TxErrorContext = { failed: string; lowFunds: string };

const opening = (): TxErrorContext => ({
  failed: t({
    es: "No se pudo crear el acuerdo",
    en: "The agreement could not be created",
    pt: "Não foi possível criar o acordo",
    fr: "Impossible de créer l'accord",
    it: "Impossibile creare l'accordo",
  }),
  lowFunds: t({
    es: "La wallet no tiene ADA suficiente para abrir el acuerdo: la transacción bloquea unos ADA que vuelven al liquidar o devolver, más la comisión de la red.",
    en: "The wallet does not have enough ADA to open the agreement: the transaction locks some ADA, which come back on settling or refunding, plus the network fee.",
    pt: "A carteira não tem ADA suficiente para abrir o acordo: a transação bloqueia alguns ADA, que voltam ao liquidar ou devolver, mais a taxa da rede.",
    fr: "Le portefeuille n'a pas assez d'ADA pour ouvrir l'accord : la transaction bloque quelques ADA, rendus au règlement ou au remboursement, plus les frais de réseau.",
    it: "Il wallet non ha abbastanza ADA per aprire l'accordo: la transazione blocca alcuni ADA, che tornano alla liquidazione o al rimborso, più la commissione di rete.",
  }),
});

/** Everything an error says, with what caused it: Mesh keeps the ledger's reason there. */
function fullText(error: unknown, depth = 0): string {
  if (error === null || error === undefined || depth > 5) return "";
  if (typeof error === "string") return error;
  if (!(error instanceof Error)) {
    try {
      return JSON.stringify(error) ?? "";
    } catch {
      return "";
    }
  }
  return `${error.message}\n${fullText(error.cause, depth + 1)}`;
}

/** Why the network did not take a transaction, in words for the person. */
function describeRejection(error: unknown, walletName: string): string {
  const text = fullText(error);
  if (/BadInputsUTxO|inputs are spent|already been included|ValueNotConserved/i.test(text)) {
    return t({
      es: `La red no aceptó la transacción: usaba fondos que ya se habían gastado. O ${walletName} todavía no se actualizó, o alguien movió el acuerdo antes. No se gastó nada: esperá unos segundos y probá de nuevo.`,
      en: `The network did not accept the transaction: it used funds that were already spent. Either ${walletName} has not caught up yet, or someone moved the agreement first. Nothing was spent: wait a few seconds and try again.`,
      pt: `A rede não aceitou a transação: ela usava fundos que já tinham sido gastos. Ou ${walletName} ainda não se atualizou, ou alguém moveu o acordo antes. Nada foi gasto: espere alguns segundos e tente de novo.`,
      fr: `Le réseau n'a pas accepté la transaction : elle utilisait des fonds déjà dépensés. Soit ${walletName} n'est pas encore à jour, soit quelqu'un a modifié l'accord avant. Rien n'a été dépensé : attendez quelques secondes et réessayez.`,
      it: `La rete non ha accettato la transazione: usava fondi già spesi. O ${walletName} non si è ancora aggiornato, o qualcuno ha modificato prima l'accordo. Non è stato speso nulla: aspetta qualche secondo e riprova.`,
    });
  }
  if (/OutsideValidityInterval|OutsideOfValidityInterval/i.test(text)) {
    return t({
      es: "Pasó demasiado tiempo entre que se preparó la transacción y se firmó (vale 3 minutos). No se gastó nada: probá de nuevo.",
      en: "Too long passed between preparing the transaction and signing it (it is valid for 3 minutes). Nothing was spent: try again.",
      pt: "Passou tempo demais entre preparar a transação e assiná-la (ela vale 3 minutos). Nada foi gasto: tente de novo.",
      fr: "Trop de temps s'est écoulé entre la préparation de la transaction et sa signature (elle est valable 3 minutes). Rien n'a été dépensé : réessayez.",
      it: "È passato troppo tempo tra la preparazione della transazione e la firma (vale 3 minuti). Non è stato speso nulla: riprova.",
    });
  }
  return t({
    es: "La red no aceptó la transacción. Esperá un minuto, revisá si el estado cambió y, si no, probá de nuevo.",
    en: "The network did not accept the transaction. Wait a minute, check whether the state changed and, if not, try again.",
    pt: "A rede não aceitou a transação. Espere um minuto, veja se o estado mudou e, se não, tente de novo.",
    fr: "Le réseau n'a pas accepté la transaction. Attendez une minute, vérifiez si l'état a changé et, sinon, réessayez.",
    it: "La rete non ha accettato la transazione. Aspetta un minuto, controlla se lo stato è cambiato e, se no, riprova.",
  });
}

const isWalletBehind = (error: unknown, depth = 0): boolean =>
  error instanceof Error && depth <= 5 && (error instanceof WalletBehindError || isWalletBehind(error.cause, depth + 1));

export function describeTxError(error: unknown, walletName: string, context: TxErrorContext = opening()): string {
  const code = (error as { code?: unknown } | null)?.code;
  const message = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  if (code === "SIGN_DECLINED" || code === 2 || /declin|user.*(reject|cancel)/i.test(message)) {
    return t({
      es: `${walletName} no firmó la transacción. No se envió nada.`,
      en: `${walletName} did not sign the transaction. Nothing was sent.`,
      pt: `${walletName} não assinou a transação. Nada foi enviado.`,
      fr: `${walletName} n'a pas signé la transaction. Rien n'a été envoyé.`,
      it: `${walletName} non ha firmato la transazione. Non è stato inviato nulla.`,
    });
  }
  if (isWalletBehind(error)) {
    return t({
      es: `${walletName} todavía no muestra tu última transacción. No se envió nada: esperá un minuto y probá de nuevo.`,
      en: `${walletName} does not show your last transaction yet. Nothing was sent: wait a minute and try again.`,
      pt: `${walletName} ainda não mostra sua última transação. Nada foi enviado: espere um minuto e tente de novo.`,
      fr: `${walletName} n'affiche pas encore votre dernière transaction. Rien n'a été envoyé : attendez une minute et réessayez.`,
      it: `${walletName} non mostra ancora la tua ultima transazione. Non è stato inviato nulla: aspetta un minuto e riprova.`,
    });
  }
  if (code === "INSUFFICIENT_FUNDS" || code === "INSUFFICIENT_COLLATERAL" || /insufficient|not enough/i.test(message)) {
    return context.lowFunds;
  }
  if (code === "NETWORK_MISMATCH") {
    return t({
      es: `${walletName} está en otra red. Cambiala a la red de la app.`,
      en: `${walletName} is on another network. Switch it to the app's.`,
      pt: `${walletName} está em outra rede. Mude para a rede do app.`,
      fr: `${walletName} est sur un autre réseau. Passez-le sur celui de l'application.`,
      it: `${walletName} è su un'altra rete. Passalo a quella dell'app.`,
    });
  }
  if (code === "SCRIPT_FAILED" || code === "EVALUATION_FAILED" || code === "SCRIPT") {
    return t({
      es: `El contrato rechazó la transacción antes de firmarla: ${message}`,
      en: `The contract rejected the transaction before signing: ${message}`,
      pt: `O contrato rejeitou a transação antes da assinatura: ${message}`,
      fr: `Le contrat a rejeté la transaction avant la signature : ${message}`,
      it: `Il contratto ha rifiutato la transazione prima della firma: ${message}`,
    });
  }
  if (code === "SUBMIT_FAILED" || code === "REJECTED") return describeRejection(error, walletName);
  if (/No UTxOs found/i.test(message)) {
    return t({
      es: "La wallet no tiene fondos en esta red. Cargale ADA de prueba desde el faucet.",
      en: "The wallet has no funds on this network. Top it up with test ADA from the faucet.",
      pt: "A carteira não tem fundos nesta rede. Coloque ADA de teste pelo faucet.",
      fr: "Le portefeuille n'a pas de fonds sur ce réseau. Alimentez-le en ADA de test via le faucet.",
      it: "Il wallet non ha fondi su questa rete. Ricaricalo con ADA di test dal faucet.",
    });
  }
  const status = httpStatus(error);
  if (status === 429) {
    return t({
      es: "El proveedor limitó los pedidos por un rato (HTTP 429). Esperá un minuto y probá de nuevo.",
      en: "The provider is limiting requests for a while (HTTP 429). Wait a minute and try again.",
      pt: "O provedor limitou as requisições por um tempo (HTTP 429). Espere um minuto e tente de novo.",
      fr: "Le fournisseur limite les requêtes pour un moment (HTTP 429). Attendez une minute et réessayez.",
      it: "Il provider sta limitando le richieste per un po' (HTTP 429). Aspetta un minuto e riprova.",
    });
  }
  if (status !== undefined) {
    return t({
      es: `El proveedor respondió con un error (HTTP ${status}). Probá de nuevo.`,
      en: `The provider answered with an error (HTTP ${status}). Try again.`,
      pt: `O provedor respondeu com um erro (HTTP ${status}). Tente de novo.`,
      fr: `Le fournisseur a répondu par une erreur (HTTP ${status}). Réessayez.`,
      it: `Il provider ha risposto con un errore (HTTP ${status}). Riprova.`,
    });
  }
  return message === "" ? `${context.failed}.` : `${context.failed}: ${message}`;
}
