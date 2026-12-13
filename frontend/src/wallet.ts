import { BrowserWallet, deserializeAddress } from "@meshsdk/core";
import { numberFormat, t } from "./i18n";

// The person's own wallet, through CIP-30 (Eternl, Lace…). The app asks it for
// the network, an address, the balance and the payment keys it holds: those
// keys are what makes a person a member of an organization (./organizations.ts).
//
// The state lives in a store outside React, so connecting, disconnecting and
// switching networks never reload the page, and the tests can drive it.

export type InstalledWallet = {
  /** The key under `window.cardano`. */
  id: string;
  name: string;
  /** A data URI or URL given by the extension. */
  icon: string;
};

/**
 * What the app reads from a connected wallet, and how it signs. Mesh's
 * BrowserWallet fits it, and it is the payer of the app's transactions.
 */
export type WalletApi = Pick<
  BrowserWallet,
  | "getNetworkId"
  | "getChangeAddress"
  | "getUsedAddresses"
  | "getUnusedAddresses"
  | "getLovelace"
  | "getUtxos"
  | "signTx"
>;

export type WalletAccount = {
  /** Bech32, where the wallet wants its change. */
  address: string;
  lovelace: bigint;
  /** Bech32: the change address and those it has used. */
  addresses: string[];
  /** Payment key hashes of the wallet's addresses, hex. */
  keyHashes: string[];
  /** Transactions that created some of its UTxOs: which chain knows them tells the testnet. */
  fundingTxs: string[];
};

export type WalletState =
  | { kind: "disconnected"; error?: string }
  | { kind: "connecting"; wallet: InstalledWallet }
  /** On mainnet: the app reads nothing else from it until it changes network. */
  | { kind: "mainnet"; wallet: InstalledWallet; api: WalletApi }
  | {
      kind: "connected";
      wallet: InstalledWallet;
      api: WalletApi;
      account: WalletAccount;
      /** The wallet stopped answering (locked, for example): the account is the last one read. */
      stale: boolean;
    };

/** CIP-30's network id of every test network. It does not tell preprod from preview. */
const TESTNET_ID = 0;

const FUNDING_TXS = 3;

/** Read the account, or null if the wallet is not on a test network. */
export async function readAccount(api: WalletApi): Promise<WalletAccount | null> {
  if ((await api.getNetworkId()) !== TESTNET_ID) return null;
  const [address, used, unused, lovelace, utxos] = await Promise.all([
    api.getChangeAddress(),
    api.getUsedAddresses(),
    api.getUnusedAddresses(),
    api.getLovelace(),
    api.getUtxos(),
  ]);
  const keyHashes = [address, ...used, ...unused].map((a) => deserializeAddress(a).pubKeyHash);
  return {
    address,
    lovelace: BigInt(lovelace),
    addresses: [...new Set([address, ...used])],
    keyHashes: [...new Set(keyHashes)].filter((hash) => hash !== ""),
    fundingTxs: [...new Set(utxos.map((u) => u.input.txHash))].slice(0, FUNDING_TXS),
  };
}

// ---------------------------------------------------------------------------
// Errors

/** CIP-30's APIErrorCode values the app tells apart. */
const REFUSED = -3;
const ACCOUNT_CHANGE = -4;

/**
 * The CIP-30 code of a wallet error. Wallets throw `{ code, info }`; Mesh wraps
 * the ones from `enable` in an Error whose message holds that object as JSON.
 */
export function walletErrorCode(error: unknown): number | undefined {
  const code = (error as { code?: unknown } | null | undefined)?.code;
  if (typeof code === "number") return code;
  const inMessage = error instanceof Error ? /"code":\s*(-?\d+)/.exec(error.message)?.[1] : undefined;
  return inMessage === undefined ? undefined : Number(inMessage);
}

export function describeWalletError(error: unknown, walletName: string): string {
  if (walletErrorCode(error) === REFUSED) {
    return t({
      es: `${walletName} no autorizó la conexión. Volvé a conectar y aprobala en la wallet.`,
      en: `${walletName} did not authorise the connection. Connect again and approve it in the wallet.`,
      pt: `${walletName} não autorizou a conexão. Conecte de novo e aprove na carteira.`,
      fr: `${walletName} n'a pas autorisé la connexion. Reconnectez-vous et approuvez-la dans le portefeuille.`,
      it: `${walletName} non ha autorizzato la connessione. Ricollegati e approvala nel wallet.`,
    });
  }
  return t({
    es: `No se pudo conectar con ${walletName}. Abrila, desbloqueala, revisá que tenga una cuenta y probá de nuevo.`,
    en: `Could not connect to ${walletName}. Open it, unlock it, check it has an account and try again.`,
    pt: `Não foi possível conectar com ${walletName}. Abra, desbloqueie, confira se tem uma conta e tente de novo.`,
    fr: `Impossible de se connecter à ${walletName}. Ouvrez-le, déverrouillez-le, vérifiez qu'il a un compte et réessayez.`,
    it: `Impossibile collegarsi a ${walletName}. Aprilo, sbloccalo, controlla che abbia un account e riprova.`,
  });
}

// ---------------------------------------------------------------------------
// Store

/** The browser side of the store. The tests pass their own. */
export type WalletBrowser = {
  installed(): InstalledWallet[];
  /** Ask the wallet for access. It prompts the person unless the site already has it. */
  enable(id: string): Promise<WalletApi>;
  /** Whether the site already has access, so `enable` will not prompt. */
  isEnabled(id: string): Promise<boolean>;
  /** The wallet to reconnect on the next visit. */
  remembered: { get(): string | null; set(id: string | null): void };
};

export class WalletStore {
  private state: WalletState = { kind: "disconnected" };
  private readonly listeners = new Set<() => void>();
  /** Grows on every connect and disconnect: an answer to an older one is dropped. */
  private attempt = 0;

  constructor(private readonly browser: WalletBrowser) {}

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  getSnapshot = (): WalletState => this.state;

  private set(state: WalletState): void {
    this.state = state;
    for (const listener of this.listeners) listener();
  }

  connect = async (wallet: InstalledWallet): Promise<void> => {
    const attempt = ++this.attempt;
    this.set({ kind: "connecting", wallet });
    try {
      const api = await this.browser.enable(wallet.id);
      const account = await readAccount(api);
      if (attempt !== this.attempt) return;
      this.browser.remembered.set(wallet.id);
      this.set(
        account === null
          ? { kind: "mainnet", wallet, api }
          : { kind: "connected", wallet, api, account, stale: false },
      );
    } catch (error) {
      if (attempt !== this.attempt) return;
      this.browser.remembered.set(null);
      this.set({ kind: "disconnected", error: describeWalletError(error, wallet.name) });
    }
  };

  /**
   * Forget the wallet, or stop waiting for it. CIP-30 has no call to give the
   * access back, so the wallet keeps the site in its own list of allowed apps.
   */
  disconnect = (): void => {
    this.attempt++;
    this.browser.remembered.set(null);
    this.set({ kind: "disconnected" });
  };

  /** Read the wallet again: its balance, and whether it changed network or account. */
  refresh = async (): Promise<void> => {
    const state = this.state;
    if (state.kind !== "connected" && state.kind !== "mainnet") return;
    const { wallet, api } = state;
    const attempt = this.attempt;
    try {
      const account = await readAccount(api);
      if (attempt !== this.attempt) return;
      this.set(
        account === null
          ? { kind: "mainnet", wallet, api }
          : { kind: "connected", wallet, api, account, stale: false },
      );
    } catch (error) {
      if (attempt !== this.attempt) return;
      if (walletErrorCode(error) === ACCOUNT_CHANGE) {
        // The old access died with the old account. Never prompt from a timer:
        // reconnect only if the wallet already allows the new account.
        if (await this.allowed(wallet.id)) {
          if (attempt === this.attempt) await this.connect(wallet);
        } else if (attempt === this.attempt) {
          this.attempt++;
          this.browser.remembered.set(null);
          this.set({
            kind: "disconnected",
            error: t({
              es: `Cambiaste de cuenta en ${wallet.name}. Conectala de nuevo.`,
              en: `You switched accounts in ${wallet.name}. Connect it again.`,
              pt: `Você trocou de conta em ${wallet.name}. Conecte de novo.`,
              fr: `Vous avez changé de compte dans ${wallet.name}. Reconnectez-le.`,
              it: `Hai cambiato account in ${wallet.name}. Ricollegalo.`,
            }),
          });
        }
      } else if (this.state.kind === "connected") {
        this.set({ ...this.state, stale: true });
      }
    }
  };

  /**
   * Reconnect the wallet of the last visit if it still allows the site. Returns
   * false while its extension has not shown up yet, to try again.
   */
  resume = async (): Promise<boolean> => {
    const id = this.browser.remembered.get();
    if (id === null || this.state.kind !== "disconnected") return true;
    const wallet = this.browser.installed().find((w) => w.id === id);
    if (wallet === undefined) return false;
    const attempt = this.attempt;
    const allowed = await this.allowed(id);
    if (allowed && attempt === this.attempt) await this.connect(wallet);
    return true;
  };

  private async allowed(id: string): Promise<boolean> {
    try {
      return await this.browser.isEnabled(id);
    } catch {
      return false;
    }
  }
}

// ---------------------------------------------------------------------------
// The real browser

/** The wallets the project is tested with come first. */
const PREFERRED = ["eternl", "lace"];

export function sortWallets(wallets: InstalledWallet[]): InstalledWallet[] {
  const rank = (w: InstalledWallet) => {
    const i = PREFERRED.indexOf(w.id.toLowerCase());
    return i === -1 ? PREFERRED.length : i;
  };
  return [...wallets].sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name));
}

const REMEMBERED_KEY = "cofi.wallet";

export const browserWallets: WalletBrowser = {
  installed: () =>
    sortWallets(BrowserWallet.getInstalledWallets().map(({ id, name, icon }) => ({ id, name, icon }))),
  enable: (id) => BrowserWallet.enable(id),
  isEnabled: async (id) => {
    // CIP-30 has it; Mesh's typings leave it out.
    const wallet = window.cardano?.[id] as { isEnabled?: () => Promise<boolean> } | undefined;
    return (await wallet?.isEnabled?.()) ?? false;
  },
  remembered: {
    get: () => localStorage.getItem(REMEMBERED_KEY),
    set: (id) =>
      id === null ? localStorage.removeItem(REMEMBERED_KEY) : localStorage.setItem(REMEMBERED_KEY, id),
  },
};

// ---------------------------------------------------------------------------
// Display

/** Lovelace as ADA with two decimals, rounded down: never more than there is. */
export function formatAda(lovelace: bigint): string {
  return `${numberFormat({ minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(Number(lovelace / 10_000n) / 100)} ADA`;
}

/** The start and the end of a bech32 address, enough to recognise it. */
export function shortAddress(address: string): string {
  return `${address.slice(0, 13)}…${address.slice(-6)}`;
}
