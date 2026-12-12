// The app's configuration, read from the VITE_ variables of frontend/.env
// (see .env.example). Pure: the app passes `import.meta.env`, the tests a
// plain object.

import { t } from "./i18n";

export type Network = "preprod" | "preview";

/** Network magic of each test network, as the provider's genesis reports it. */
export const NETWORK_MAGIC: Record<Network, number> = { preprod: 1, preview: 2 };

export type ProviderSettings =
  /** Demeter's Blockfrost-compatible API. `url` carries the key in its hostname. */
  | { kind: "demeter"; url: string }
  /**
   * Koios at `upstream`, which sends no CORS headers: the browser reaches it
   * through the app server's proxy at KOIOS_PROXY_PATH (../vite.config.ts).
   * `token` is empty for the public instances, which need none.
   */
  | { kind: "koios"; upstream: string; token: string };

/** Where the app server proxies Koios. */
export const KOIOS_PROXY_PATH = "/koios";

export type AppConfig = { network: Network; provider: ProviderSettings };

/** A variable to fill in or fix, and what is wrong with it. */
export type ConfigProblem = { variable: string; message: string };

export type ConfigResult =
  | { ok: true; config: AppConfig }
  | { ok: false; network: Network; provider: "demeter" | "koios"; problems: ConfigProblem[] };

type Env = Record<string, string | boolean | undefined>;

const read = (env: Env, name: string): string => {
  const value = env[name];
  return typeof value === "string" ? value.trim() : "";
};

const trimSlash = (url: string) => url.replace(/\/+$/, "");

/** Demeter authenticates by the key in the hostname: https://<key>.<host>/api/v0. */
export function demeterUrl(baseUrl: string, key: string): string {
  const url = new URL(baseUrl);
  return `${url.protocol}//${key}.${url.host}${trimSlash(url.pathname)}`;
}

const isHttpUrl = (url: string): boolean => {
  try {
    return ["http:", "https:"].includes(new URL(url).protocol);
  } catch {
    return false;
  }
};

export function readConfig(env: Env): ConfigResult {
  const problems: ConfigProblem[] = [];

  const networkName = read(env, "VITE_NETWORK") || "preprod";
  let network: Network = "preprod";
  if (networkName === "preprod" || networkName === "preview") {
    network = networkName;
  } else if (networkName === "mainnet") {
    problems.push({
      variable: "VITE_NETWORK",
      message: t(
        "Esta app solo corre en redes de prueba: usá preprod o preview.",
        "This app runs on test networks only: use preprod or preview.",
      ),
    });
  } else {
    problems.push({
      variable: "VITE_NETWORK",
      message: t(`"${networkName}" no es una red: usá preprod o preview.`, `"${networkName}" is not a network: use preprod or preview.`),
    });
  }

  const providerName = read(env, "VITE_PROVIDER") || "demeter";
  if (providerName !== "demeter" && providerName !== "koios") {
    problems.push({
      variable: "VITE_PROVIDER",
      message: t(
        `"${providerName}" no es un proveedor: usá demeter o koios.`,
        `"${providerName}" is not a provider: use demeter or koios.`,
      ),
    });
    return { ok: false, network, provider: "demeter", problems };
  }

  let provider: ProviderSettings | null = null;
  if (providerName === "demeter") {
    const base =
      read(env, "VITE_DEMETER_URL") || `https://cardano-${network}.blockfrost-m1.dmtr.host/api/v0`;
    const key = read(env, "VITE_DEMETER_KEY");
    if (!isHttpUrl(base)) {
      problems.push({ variable: "VITE_DEMETER_URL", message: t(`"${base}" no es una URL.`, `"${base}" is not a URL.`) });
    }
    if (key === "") {
      problems.push({
        variable: "VITE_DEMETER_KEY",
        message: t("está vacía.", "is empty."),
      });
    } else if (!/^[A-Za-z0-9_-]+$/.test(key)) {
      problems.push({
        variable: "VITE_DEMETER_KEY",
        message: t(
          "La clave tiene caracteres que no van en una clave de Demeter. Copiala de nuevo.",
          "The key has characters a Demeter key does not have. Copy it again.",
        ),
      });
    }
    if (problems.length === 0) provider = { kind: "demeter", url: demeterUrl(base, key) };
  } else {
    const upstream = trimSlash(read(env, "VITE_KOIOS_URL") || `https://${network}.koios.rest/api/v1`);
    if (!isHttpUrl(upstream)) {
      problems.push({ variable: "VITE_KOIOS_URL", message: t(`"${upstream}" no es una URL.`, `"${upstream}" is not a URL.`) });
    }
    if (problems.length === 0) {
      provider = { kind: "koios", upstream, token: read(env, "VITE_KOIOS_TOKEN") };
    }
  }

  if (provider === null) return { ok: false, network, provider: providerName, problems };
  return { ok: true, config: { network, provider } };
}

/** The provider's name, as the app shows it. */
export function providerLabel(provider: ProviderSettings["kind"]): string {
  return provider === "demeter" ? "Demeter" : "Koios";
}
