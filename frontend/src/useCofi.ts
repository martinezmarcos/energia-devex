import type { IFetcher } from "@meshsdk/core";
import { useCallback, useEffect, useRef, useState } from "react";

import { describeChainError } from "./chain";
import { t } from "./i18n";
import { httpStatus, nextReadDelay, readProtocolParams } from "./cofiChain";
import { historyMatches, type HistoryWanted, lagDelay } from "./detailView";
import {
  type Agreement,
  type AgreementHistory,
  agreementHistory,
  type CofiScript,
  type HistorySource,
  listAgreements,
} from "./protocol/agreements";
import type { CofiParams } from "./protocol/cofi";
import type { SettingsRef } from "./protocol/settings";

type Fetcher = Pick<IFetcher, "fetchAddressUTxOs">;

export type Reading<T> =
  | { kind: "loading" }
  | {
      kind: "ok";
      value: T;
      /** POSIX ms of the last good read. */
      readAt: number;
      /** Set while the reads after it fail: the value shown is the last good one. */
      error?: string;
    }
  | { kind: "error"; message: string };

/**
 * Read something from the chain now and then at the app's pace, waiting longer
 * after each failure in a row (Demeter's 429 does not say when to retry). A
 * failed read keeps the last good value. `refresh` reads again at once.
 */
function usePolling<T>(
  read: (() => Promise<T>) | null,
  providerName: string,
): { state: Reading<T>; refresh: () => void } {
  const [state, setState] = useState<Reading<T>>({ kind: "loading" });
  const kick = useRef<() => void>(() => {});

  useEffect(() => {
    if (read === null) return;
    let active = true;
    let failures = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let running = false;

    const run = async () => {
      if (running) return;
      running = true;
      clearTimeout(timer);
      try {
        const value = await read();
        if (!active) return;
        failures = 0;
        setState({ kind: "ok", value, readAt: Date.now() });
      } catch (error) {
        if (!active) return;
        failures++;
        const message =
          error instanceof Error && httpStatus(error) === undefined
            ? error.message
            : describeChainError(error, providerName);
        setState((previous) =>
          previous.kind === "ok" ? { ...previous, error: message } : { kind: "error", message },
        );
      } finally {
        running = false;
        if (active) timer = setTimeout(run, nextReadDelay(failures));
      }
    };
    kick.current = () => void run();
    setState({ kind: "loading" });
    void run();
    return () => {
      active = false;
      clearTimeout(timer);
      kick.current = () => {};
    };
  }, [read, providerName]);

  const refresh = useCallback(() => kick.current(), []);
  return { state, refresh };
}

/** Every live agreement, read every 20 seconds. */
export function useAgreements(fetcher: Fetcher, script: CofiScript | null, providerName: string) {
  const read = useCallback(
    async (): Promise<Agreement[]> => (script === null ? [] : listAgreements(fetcher, script)),
    [fetcher, script],
  );
  return usePolling(script === null ? null : read, providerName);
}

/** The protocol's terms, read from its Settings UTxO. They seldom change. */
export function useProtocolParams(fetcher: Fetcher, settings: SettingsRef | null, providerName: string) {
  const read = useCallback(
    (): Promise<CofiParams> => readProtocolParams(fetcher, settings!),
    [fetcher, settings],
  );
  return usePolling(settings === null ? null : read, providerName);
}

/** The local clock, refreshed every few seconds. */
export function useNow(everyMs = 5_000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), everyMs);
    return () => clearInterval(timer);
  }, [everyMs]);
  return now;
}

/**
 * An agreement's history (its transactions, and the receipt once closed),
 * read when the screen opens and again whenever `wanted` changes: the state
 * the list shows (see `historyWanted`). The indexer behind the history can
 * lag behind the list, so a read that does not show that state yet is kept
 * and read again until it does; a failed read retries with backoff.
 */
export function useAgreementHistory(
  source: HistorySource,
  policyId: string,
  agreementId: string,
  wanted: HistoryWanted,
): Reading<AgreementHistory> {
  const [state, setState] = useState<Reading<AgreementHistory>>({ kind: "loading" });
  useEffect(() => {
    let active = true;
    let failures = 0;
    let lagging = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const run = async () => {
      try {
        const value = await agreementHistory(source, policyId, agreementId);
        if (!active) return;
        failures = 0;
        setState({ kind: "ok", value, readAt: Date.now() });
        if (!historyMatches(value, wanted)) timer = setTimeout(run, lagDelay(lagging++));
      } catch (error) {
        if (!active) return;
        failures++;
        const message =
          error instanceof Error && httpStatus(error) === undefined ? error.message : describeChainError(error, t({
                es: "el proveedor",
                en: "the provider",
                pt: "o provedor",
                fr: "le fournisseur",
                it: "il provider",
              }));
        setState((previous) => (previous.kind === "ok" ? { ...previous, error: message } : { kind: "error", message }));
        timer = setTimeout(run, nextReadDelay(failures));
      }
    };
    void run();
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [source, policyId, agreementId, wanted]);
  return state;
}
