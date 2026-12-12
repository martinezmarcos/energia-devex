import type { IFetcher, UTxO } from "@meshsdk/core";

import { type ChainProvider, REFRESH_MS } from "./chain";
import type { Network, ProviderSettings } from "./config";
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
  t(
    "El proveedor no devolvió los UTxOs de la dirección. La app vuelve a probar sola.",
    "The provider did not return the address's UTxOs. The app tries again by itself.",
  );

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
        if (!Array.isArray(rows)) throw new Error("Respuesta inesperada del proveedor: address_info");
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
      t(
        "No se encontró el Settings del protocolo en la red. ¿Corrió el despliegue?",
        "The protocol's Settings was not found on the network. Did the deployment run?",
      ),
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
  failed: t("No se pudo crear el acuerdo", "The agreement could not be created"),
  lowFunds: t(
    "La wallet no tiene ADA suficiente para abrir el acuerdo: la transacción bloquea unos ADA que vuelven al liquidar o devolver, más la comisión de la red.",
    "The wallet does not have enough ADA to open the agreement: the transaction locks some ADA, which come back on settling or refunding, plus the network fee.",
  ),
});

export function describeTxError(error: unknown, walletName: string, context: TxErrorContext = opening()): string {
  const code = (error as { code?: unknown } | null)?.code;
  const message = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  if (code === "SIGN_DECLINED" || code === 2 || /declin|user.*(reject|cancel)/i.test(message)) {
    return t(`${walletName} no firmó la transacción. No se envió nada.`, `${walletName} did not sign the transaction. Nothing was sent.`);
  }
  if (code === "INSUFFICIENT_FUNDS" || code === "INSUFFICIENT_COLLATERAL" || /insufficient|not enough/i.test(message)) {
    return context.lowFunds;
  }
  if (code === "NETWORK_MISMATCH") {
    return t(`${walletName} está en otra red. Cambiala a la red de la app.`, `${walletName} is on another network. Switch it to the app's.`);
  }
  if (code === "SCRIPT_FAILED" || code === "EVALUATION_FAILED" || code === "SCRIPT") {
    return t(`El contrato rechazó la transacción antes de firmarla: ${message}`, `The contract rejected the transaction before signing: ${message}`);
  }
  if (code === "SUBMIT_FAILED" || code === "REJECTED") {
    return t(`La red rechazó la transacción: ${message}`, `The network rejected the transaction: ${message}`);
  }
  if (/No UTxOs found/i.test(message)) {
    return t(
      "La wallet no tiene fondos en esta red. Cargale ADA de prueba desde el faucet.",
      "The wallet has no funds on this network. Top it up with test ADA from the faucet.",
    );
  }
  const status = httpStatus(error);
  if (status === 429) {
    return t(
      "El proveedor limitó los pedidos por un rato (HTTP 429). Esperá un minuto y probá de nuevo.",
      "The provider is limiting requests for a while (HTTP 429). Wait a minute and try again.",
    );
  }
  if (status !== undefined) {
    return t(`El proveedor respondió con un error (HTTP ${status}). Probá de nuevo.`, `The provider answered with an error (HTTP ${status}). Try again.`);
  }
  return message === "" ? `${context.failed}.` : `${context.failed}: ${message}`;
}
