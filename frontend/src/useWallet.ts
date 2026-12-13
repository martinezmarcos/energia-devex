import { useEffect, useMemo, useState, useSyncExternalStore } from "react";

import { type ChainProvider, knowsAnyTx, REFRESH_MS } from "./chain";
import type { ProviderSettings } from "./config";
import { chainBalance, onSpent } from "./freshPayer";
import {
  fetchTreasuryRule,
  type Organization,
  type TreasuryRule,
} from "./organizations";
import { browserWallets, type WalletState, WalletStore } from "./wallet";

export const walletStore = new WalletStore(browserWallets);

/** Extensions add themselves to the page a moment after it loads. */
const INJECTION_POLL_MS = 250;
const INJECTION_TRIES = 16;

/** The connected wallet. Reconnects the one of the last visit and keeps it up to date. */
export function useWallet(): WalletState {
  const state = useSyncExternalStore(walletStore.subscribe, walletStore.getSnapshot);

  useEffect(() => {
    let tries = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let active = true;
    const resume = async () => {
      const done = await walletStore.resume();
      if (active && !done && ++tries < INJECTION_TRIES) timer = setTimeout(resume, INJECTION_POLL_MS);
    };
    void resume();
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, []);

  // Coming back to the page is when the person may have switched the wallet's
  // network or account.
  useEffect(() => {
    const refresh = () => void walletStore.refresh();
    const timer = setInterval(refresh, REFRESH_MS);
    window.addEventListener("focus", refresh);
    return () => {
      clearInterval(timer);
      window.removeEventListener("focus", refresh);
    };
  }, []);

  return state;
}

/** After sending, when the balance is read again: the block takes 20 s on average. */
const AFTER_SENDING_MS = [6_000, 12_000, 20_000, 30_000, 45_000, 60_000, 90_000, 120_000];

/**
 * The wallet with its balance as the chain has it: a browser wallet can take
 * minutes to show a transaction. Its own figure stays until the chain is read,
 * and for a wallet with too many addresses to read.
 */
export function useChainBalance(state: WalletState, provider: ChainProvider | null): WalletState {
  const key = state.kind === "connected" ? state.account.addresses.join() : "";
  const [read, setRead] = useState<{ key: string; lovelace: bigint } | null>(null);
  useEffect(() => {
    if (key === "" || provider === null) return;
    let active = true;
    let latest = 0;
    let timers: ReturnType<typeof setTimeout>[] = [];
    const load = async () => {
      const turn = ++latest;
      const lovelace = await chainBalance(provider, key.split(","));
      // A failed read keeps the last good one.
      if (active && turn === latest && lovelace !== null) setRead({ key, lovelace });
    };
    void load();
    const timer = setInterval(load, REFRESH_MS);
    const stop = onSpent(() => {
      timers.forEach(clearTimeout);
      timers = AFTER_SENDING_MS.map((ms) => setTimeout(load, ms));
    });
    return () => {
      active = false;
      clearInterval(timer);
      timers.forEach(clearTimeout);
      stop();
    };
  }, [provider, key]);
  return useMemo(
    () =>
      state.kind === "connected" && read !== null && read.key === key
        ? { ...state, account: { ...state.account, lovelace: read.lovelace } }
        : state,
    [state, read, key],
  );
}

/** True once the configured network turns out not to know the wallet's funds. */
export function useForeignFunds(
  provider: ChainProvider,
  kind: ProviderSettings["kind"],
  fundingTxs: string[],
): boolean {
  const [foreign, setForeign] = useState(false);
  const key = fundingTxs.join();
  useEffect(() => {
    let active = true;
    setForeign(false);
    knowsAnyTx(provider, kind, key === "" ? [] : key.split(","))
      .then((known) => active && setForeign(known === false))
      // The connection panel already reports a provider that does not answer.
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [provider, kind, key]);
  return foreign;
}

export type Treasury =
  | { kind: "loading" }
  | { kind: "unreadable" }
  | { kind: "ok"; rule: TreasuryRule };

/** Each organization's signing rule, read from the chain at the app's pace. */
export function useTreasuries(
  provider: ChainProvider,
  organizations: Organization[],
): Partial<Record<string, Treasury>> {
  const [treasuries, setTreasuries] = useState<Partial<Record<string, Treasury>>>({});
  useEffect(() => {
    let active = true;
    const read = (organization: Organization) =>
      fetchTreasuryRule(provider, organization)
        .catch(() => null)
        .then((rule) => {
          if (!active) return;
          setTreasuries((all) => {
            // A failed read does not erase the last good one.
            if (rule === null && all[organization.role]?.kind === "ok") return all;
            return { ...all, [organization.role]: rule ? { kind: "ok", rule } : { kind: "unreadable" } };
          });
        });
    const readAll = () => organizations.forEach((organization) => void read(organization));
    setTreasuries(Object.fromEntries(organizations.map((o) => [o.role, { kind: "loading" }])));
    readAll();
    const timer = setInterval(readAll, REFRESH_MS);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [provider, organizations]);
  return treasuries;
}
