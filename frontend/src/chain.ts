import { BlockfrostProvider, KoiosProvider } from "@meshsdk/core";

import { KOIOS_PROXY_PATH, type ProviderSettings } from "./config";

// How the app reads the chain. Both Mesh providers serve the later screens
// (UTxOs, transactions, submission); here they also answer where the chain is.

export type ChainProvider = BlockfrostProvider | KoiosProvider;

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

const num = (value: unknown, what: string): number => {
  const n = typeof value === "string" ? Number(value) : value;
  if (typeof n !== "number" || !Number.isFinite(n)) {
    throw new Error(`Respuesta inesperada del proveedor: ${what} = ${JSON.stringify(value)}`);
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

/**
 * What went wrong reaching the provider, in words for the person running the
 * app. Mesh throws its HTTP errors as JSON strings with a `status`.
 */
export function describeChainError(error: unknown, providerName: string): string {
  let status: number | undefined;
  if (typeof error === "string") {
    try {
      const parsed = JSON.parse(error) as { status?: unknown };
      if (typeof parsed.status === "number") status = parsed.status;
    } catch {
      // not one of Mesh's HTTP errors
    }
  }
  if (status === 401 || status === 403) {
    return `${providerName} rechazó la clave (HTTP ${status}). Revisá que sea de la red configurada y que esté completa.`;
  }
  if (status === 429) {
    return `${providerName} limitó los pedidos por un rato (HTTP 429). La app vuelve a probar sola.`;
  }
  if (status !== undefined) return `${providerName} respondió con un error (HTTP ${status}).`;
  if (error instanceof Error && error.message.startsWith("Respuesta inesperada")) return error.message;
  return `No se pudo conectar con ${providerName}. Revisá la URL y la conexión a internet.`;
}
