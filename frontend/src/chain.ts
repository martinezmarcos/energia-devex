import { BlockfrostProvider, KoiosProvider } from "@meshsdk/core";

import { KOIOS_PROXY_PATH, type ProviderSettings } from "./config";
import { t } from "./i18n";

// How the app reads the chain. Both Mesh providers serve the later screens
// (UTxOs, transactions, submission); here they also answer where the chain is.

export type ChainProvider = BlockfrostProvider | KoiosProvider;

/** How often the app reads the chain and the wallet again. */
export const REFRESH_MS = 20_000;

export function createProvider(settings: ProviderSettings): ChainProvider {
  if (settings.kind === "demeter") return new BlockfrostProvider(settings.url);
  // Koios sends no CORS headers, so the browser goes through the app server's
  // proxy. Mesh takes a URL and sends its second argument as the bearer token
  // (its typings list only the URL); the proxy drops an empty one, which
  // Koios would refuse.
  const KoiosAt = KoiosProvider as unknown as new (baseUrl: string, token: string) => KoiosProvider;
  return new KoiosAt(new URL(KOIOS_PROXY_PATH, window.location.origin).href, settings.token);
}

/** The latest block the provider knows of, and the network it serves. */
export type ChainTip = {
  networkMagic: number;
  epoch: number;
  slot: number;
  height: number;
  /** POSIX milliseconds. */
  time: number;
};

/** A provider answer the app cannot read; its message is already for the person. */
class UnexpectedAnswer extends Error {}

const num = (value: unknown, what: string): number => {
  const n = typeof value === "string" ? Number(value) : value;
  if (typeof n !== "number" || !Number.isFinite(n)) {
    throw new UnexpectedAnswer(
      t({
        es: `Respuesta inesperada del proveedor: ${what} = ${JSON.stringify(value)}`,
        en: `Unexpected answer from the provider: ${what} = ${JSON.stringify(value)}`,
        pt: `Resposta inesperada do provedor: ${what} = ${JSON.stringify(value)}`,
        fr: `Réponse inattendue du fournisseur : ${what} = ${JSON.stringify(value)}`,
        it: `Risposta inattesa dal provider: ${what} = ${JSON.stringify(value)}`,
      }),
    );
  }
  return n;
};

/** From Blockfrost's (Demeter's) `genesis` and `blocks/latest`. */
export function blockfrostTip(genesis: unknown, block: unknown): ChainTip {
  const g = genesis as { network_magic?: unknown };
  const b = block as { epoch?: unknown; slot?: unknown; height?: unknown; time?: unknown };
  return {
    networkMagic: num(g.network_magic, "network_magic"),
    epoch: num(b.epoch, "epoch"),
    slot: num(b.slot, "slot"),
    height: num(b.height, "height"),
    time: num(b.time, "time") * 1000,
  };
}

/** From Koios's `genesis` and `tip`, each a one-row array. */
export function koiosTip(genesis: unknown, tip: unknown): ChainTip {
  const g = (Array.isArray(genesis) ? genesis[0] : undefined) as { networkmagic?: unknown } | undefined;
  const t = (Array.isArray(tip) ? tip[0] : undefined) as
    | { epoch_no?: unknown; abs_slot?: unknown; block_height?: unknown; block_time?: unknown }
    | undefined;
  return {
    networkMagic: num(g?.networkmagic, "networkmagic"),
    epoch: num(t?.epoch_no, "epoch_no"),
    slot: num(t?.abs_slot, "abs_slot"),
    height: num(t?.block_height, "block_height"),
    time: num(t?.block_time, "block_time") * 1000,
  };
}

export async function fetchChainTip(
  provider: ChainProvider,
  kind: ProviderSettings["kind"],
): Promise<ChainTip> {
  if (kind === "demeter") {
    const [genesis, block] = await Promise.all([provider.get("genesis"), provider.get("blocks/latest")]);
    return blockfrostTip(genesis, block);
  }
  const [genesis, tip] = await Promise.all([provider.get("genesis"), provider.get("tip")]);
  return koiosTip(genesis, tip);
}

/** The status of an HTTP error, which Mesh throws as a JSON string. */
function httpStatus(error: unknown): number | undefined {
  if (typeof error !== "string") return undefined;
  try {
    const { status } = JSON.parse(error) as { status?: unknown };
    return typeof status === "number" ? status : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Whether the provider's network knows any of these transactions. A wallet's
 * UTxOs come from its own network, so this tells preprod from another testnet,
 * which CIP-30 does not. Null if there is nothing to look up.
 */
export async function knowsAnyTx(
  provider: Pick<ChainProvider, "get" | "post">,
  kind: ProviderSettings["kind"],
  txHashes: string[],
): Promise<boolean | null> {
  if (txHashes.length === 0) return null;
  if (kind === "koios") {
    const rows: unknown = await provider.post("tx_status", { _tx_hashes: txHashes });
    if (!Array.isArray(rows)) throw new Error(t({
      es: "Respuesta inesperada del proveedor: tx_status",
      en: "Unexpected answer from the provider: tx_status",
      pt: "Resposta inesperada do provedor: tx_status",
      fr: "Réponse inattendue du fournisseur : tx_status",
      it: "Risposta inattesa dal provider: tx_status",
    }));
    return rows.some((row: { num_confirmations?: unknown }) => typeof row.num_confirmations === "number");
  }
  for (const hash of txHashes) {
    try {
      await provider.get(`txs/${hash}`);
      return true;
    } catch (error) {
      if (httpStatus(error) !== 404) throw error;
    }
  }
  return false;
}

/** What went wrong reaching the provider, in words for the person running the app. */
export function describeChainError(error: unknown, providerName: string): string {
  const status = httpStatus(error);
  if (status === 401 || status === 403) {
    return t({
      es: `${providerName} rechazó la clave (HTTP ${status}). Revisá que sea de la red configurada y que esté completa.`,
      en: `${providerName} refused the key (HTTP ${status}). Check that it is for the configured network and complete.`,
      pt: `${providerName} recusou a chave (HTTP ${status}). Confira se ela é da rede configurada e se está completa.`,
      fr: `${providerName} a refusé la clé (HTTP ${status}). Vérifiez qu'elle correspond au réseau configuré et qu'elle est complète.`,
      it: `${providerName} ha rifiutato la chiave (HTTP ${status}). Controlla che sia della rete configurata e che sia completa.`,
    });
  }
  if (status === 429) {
    return t({
      es: `${providerName} limitó los pedidos por un rato (HTTP 429). La app vuelve a probar sola.`,
      en: `${providerName} is limiting requests for a while (HTTP 429). The app tries again by itself.`,
      pt: `${providerName} limitou as requisições por um tempo (HTTP 429). O app tenta de novo sozinho.`,
      fr: `${providerName} limite les requêtes pour un moment (HTTP 429). L'application réessaie toute seule.`,
      it: `${providerName} sta limitando le richieste per un po' (HTTP 429). L'app riprova da sola.`,
    });
  }
  if (status !== undefined) {
    return t({
      es: `${providerName} respondió con un error (HTTP ${status}).`,
      en: `${providerName} answered with an error (HTTP ${status}).`,
      pt: `${providerName} respondeu com um erro (HTTP ${status}).`,
      fr: `${providerName} a répondu par une erreur (HTTP ${status}).`,
      it: `${providerName} ha risposto con un errore (HTTP ${status}).`,
    });
  }
  if (error instanceof UnexpectedAnswer) return error.message;
  return t({
    es: `No se pudo conectar con ${providerName}. Revisá la URL y la conexión a internet.`,
    en: `Could not reach ${providerName}. Check the URL and the internet connection.`,
    pt: `Não foi possível conectar com ${providerName}. Confira a URL e a conexão com a internet.`,
    fr: `Impossible de joindre ${providerName}. Vérifiez l'URL et la connexion internet.`,
    it: `Impossibile raggiungere ${providerName}. Controlla l'URL e la connessione a internet.`,
  });
}
