import type { NetworkInput } from "@meshsdk/core";
import { networkConfig } from "@meshsdk/core";
import { useEffect, useState, useSyncExternalStore } from "react";

import { type ChainProvider, REFRESH_MS } from "./chain";
import type { TreasuryRule } from "./organizations";
import { type OwnTreasury, ownTreasuryKey, OwnTreasuryStore } from "./ownTreasuries";
import { findSettingsUtxo } from "./protocol/settings";
import { decodeWalletConfig, OrgWallet, walletSettingsRef } from "./protocol/wallets";

const stores = new Map<string, OwnTreasuryStore>();

/** The browser's record of the treasuries made on `network`. */
export function ownTreasuryStore(network: string): OwnTreasuryStore {
  let store = stores.get(network);
  if (store === undefined) {
    store = new OwnTreasuryStore(window.localStorage, network);
    stores.set(network, store);
  }
  return store;
}

/** The treasuries made in this browser on `network`, kept up to date. */
export function useOwnTreasuries(network: string): OwnTreasury[] {
  const store = ownTreasuryStore(network);
  return useSyncExternalStore(store.subscribe, store.getSnapshot);
}

/** How far a treasury made here got, as the chain shows it. */
export type OwnTreasuryState =
  | { kind: "loading" }
  /** Its Settings was sent and is not on chain yet. */
  | { kind: "settings-pending" }
  /** Its Settings is on chain; the wallet is still to be made. */
  | { kind: "needs-wallet"; rule: TreasuryRule }
  /** Its wallet was sent and is not on chain yet. */
  | { kind: "wallet-pending" }
  | { kind: "ready"; lovelace: bigint; rule: TreasuryRule };

async function readState(provider: ChainProvider, network: NetworkInput, t: OwnTreasury): Promise<OwnTreasuryState> {
  if (t.wallet === undefined) {
    const ref = walletSettingsRef(t.settings, networkConfig(network).networkId);
    const datum = (await findSettingsUtxo(provider, ref))?.output.plutusData;
    return datum === undefined
      ? { kind: "settings-pending" }
      : { kind: "needs-wallet", rule: decodeWalletConfig(datum) };
  }
  // A placeholder payer: reading the wallet never signs.
  const org = new OrgWallet({ provider, network, wallet: undefined as never, deployment: t.wallet });
  try {
    const { walletUtxo, config } = await org.fetch();
    const lovelace = walletUtxo.output.amount.find((a) => a.unit === "lovelace")?.quantity ?? "0";
    return { kind: "ready", lovelace: BigInt(lovelace), rule: config };
  } catch {
    return { kind: "wallet-pending" };
  }
}

/** Each record's state on chain, read at the app's pace and again when `version` changes. */
export function useOwnTreasuryStates(
  provider: ChainProvider,
  network: NetworkInput,
  records: OwnTreasury[],
  version = 0,
): Record<string, OwnTreasuryState> {
  const [states, setStates] = useState<Record<string, OwnTreasuryState>>({});
  useEffect(() => {
    let active = true;
    const readAll = () =>
      records.forEach((t) => {
        void readState(provider, network, t)
          .catch((): OwnTreasuryState | null => null)
          .then((state) => {
            // A failed read keeps the last answer.
            if (active && state !== null) setStates((all) => ({ ...all, [ownTreasuryKey(t)]: state }));
          });
      });
    readAll();
    const timer = setInterval(readAll, REFRESH_MS);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [provider, network, records, version]);
  return states;
}
