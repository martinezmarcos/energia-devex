import { useSyncExternalStore } from "react";

import { type Lang, lang, locale, numberFormat } from "./i18n";

/**
 * What ADA is worth right now in pesos, dollars, euros and reais, and the
 * currency the person reads it in. It is the price of mainnet ADA, shown for
 * reference: the tADA of the test networks the app runs on are worth nothing.
 *
 * The browser reads it from CoinGecko (one call for the four currencies; it
 * sends CORS headers, so no proxy is needed), or from Binance when CoinGecko
 * fails. Nothing about the person is sent. The price lives in a store outside
 * React, like the wallet: it is read while some screen shows it and the tab is
 * visible, every minute, and less often after errors.
 */

export type Fiat = "ARS" | "USD" | "EUR" | "BRL";

export const FIATS: readonly Fiat[] = ["ARS", "USD", "EUR", "BRL"];

export type AdaQuote = {
  /** One ADA in each currency. */
  prices: Record<Fiat, number>;
  source: "CoinGecko" | "Binance";
  /** When the source last updated the price (ms since the epoch). */
  at: number;
};

export const COINGECKO_URL =
  "https://api.coingecko.com/api/v3/simple/price?ids=cardano&vs_currencies=ars,usd,eur,brl&include_last_updated_at=true";

/** Binance has no ADA/ARS pair: pesos go through USDT, as do dollars. */
export const BINANCE_URL = `https://api.binance.com/api/v3/ticker/price?symbols=${encodeURIComponent(
  JSON.stringify(["ADAUSDT", "ADAEUR", "ADABRL", "USDTARS"]),
)}`;

function positive(value: unknown, what: string): number {
  const number = typeof value === "string" ? Number(value) : value;
  if (typeof number !== "number" || !Number.isFinite(number) || number <= 0) {
    throw new Error(`${what}: no price in the answer`);
  }
  return number;
}

/** CoinGecko's `simple/price` answer for cardano. */
export function parseCoinGecko(json: unknown, now: number): AdaQuote {
  const ada = (json as { cardano?: Record<string, unknown> } | null)?.cardano ?? {};
  const prices = Object.fromEntries(
    FIATS.map((fiat) => [fiat, positive(ada[fiat.toLowerCase()], `CoinGecko ${fiat}`)]),
  ) as Record<Fiat, number>;
  const updated = ada.last_updated_at;
  return { prices, source: "CoinGecko", at: typeof updated === "number" && updated > 0 ? updated * 1000 : now };
}

/** Binance's `ticker/price` answer for ADAUSDT, ADAEUR, ADABRL and USDTARS. */
export function parseBinance(json: unknown, now: number): AdaQuote {
  const bySymbol = new Map<string, unknown>(
    (Array.isArray(json) ? json : []).map((entry: { symbol?: unknown; price?: unknown }) => [String(entry?.symbol), entry?.price]),
  );
  const price = (symbol: string) => positive(bySymbol.get(symbol), `Binance ${symbol}`);
  const usd = price("ADAUSDT");
  return {
    prices: { ARS: usd * price("USDTARS"), USD: usd, EUR: price("ADAEUR"), BRL: price("ADABRL") },
    source: "Binance",
    at: now,
  };
}

async function getJson(fetchFn: typeof fetch, url: string): Promise<unknown> {
  const response = await fetchFn(url, { headers: { Accept: "application/json" }, signal: AbortSignal.timeout(8_000) });
  if (!response.ok) throw new Error(`${new URL(url).host} answered ${response.status}`);
  return response.json();
}

/** The price of the moment, from CoinGecko or else Binance. */
export async function fetchAdaQuote(fetchFn: typeof fetch = fetch, now: () => number = Date.now): Promise<AdaQuote> {
  try {
    return parseCoinGecko(await getJson(fetchFn, COINGECKO_URL), now());
  } catch (first) {
    try {
      return parseBinance(await getJson(fetchFn, BINANCE_URL), now());
    } catch (second) {
      throw new Error(`${(first as Error).message}; ${(second as Error).message}`);
    }
  }
}

/** An amount of lovelace in a currency, at a price per ADA. Approximate by nature. */
export function adaToFiat(lovelace: bigint, price: number): number {
  return (Number(lovelace) / 1_000_000) * price;
}

/**
 * A sum in a currency as people read it in the app's language: "$ 1.234,56"
 * and "US$ 0,126" in Spanish, "ARS 1,234.56" and "$0.126" in English. Below
 * one, three significant digits, so the price of one ADA still says something.
 */
export function formatFiat(value: number, fiat: Fiat): string {
  // "$" alone is pesos in Spanish and dollars in English: those two keep
  // their full symbol; € and R$ are the same in both.
  const currencyDisplay = fiat === "ARS" || fiat === "USD" ? "symbol" : "narrowSymbol";
  const digits: Intl.NumberFormatOptions =
    value !== 0 && Math.abs(value) < 1
      ? { maximumSignificantDigits: 3 }
      : { minimumFractionDigits: 2, maximumFractionDigits: 2 };
  return numberFormat({ style: "currency", currency: fiat, currencyDisplay, ...digits }).format(value);
}

/** The currency's name in the app's language: "Peso argentino", "US Dollar". */
export function fiatName(fiat: Fiat): string {
  const name = new Intl.DisplayNames(locale(), { type: "currency" }).of(fiat) ?? fiat;
  return name.charAt(0).toLocaleUpperCase(locale()) + name.slice(1);
}

// ---------------------------------------------------------------------------
// The price, read while it is shown.

export type QuoteState = {
  /** The last price read, kept while later reads fail. */
  quote: AdaQuote | null;
  /** Why the last read failed, until one succeeds. */
  error: string | null;
};

export const QUOTE_REFRESH_MS = 60_000;
const MAX_BACKOFF_MS = 10 * 60_000;

type Clock = {
  setTimeout: (callback: () => void, ms: number) => unknown;
  clearTimeout: (timer: unknown) => void;
  now: () => number;
};

/** True when the page is hidden, so nobody is looking at the price. */
const pageHidden = () => typeof document !== "undefined" && document.visibilityState === "hidden";

export function createQuoteStore(
  read: () => Promise<AdaQuote>,
  clock: Clock = {
    setTimeout: (callback, ms) => globalThis.setTimeout(callback, ms),
    clearTimeout: (timer) => globalThis.clearTimeout(timer as ReturnType<typeof setTimeout>),
    now: () => Date.now(),
  },
  hidden: () => boolean = pageHidden,
) {
  let state: QuoteState = { quote: null, error: null };
  const listeners = new Set<() => void>();
  let timer: unknown = null;
  let reading = false;
  let failures = 0;
  /** When the last read ended; null before the first. */
  let readAt: number | null = null;

  const backoff = () => Math.min(QUOTE_REFRESH_MS * 2 ** failures, MAX_BACKOFF_MS);

  const set = (next: QuoteState) => {
    state = next;
    listeners.forEach((listener) => listener());
  };

  /** The next read: a minute after the last one, longer after each failure in a row. */
  const schedule = () => {
    if (timer !== null) clock.clearTimeout(timer);
    timer = null;
    if (listeners.size === 0) return;
    timer = clock.setTimeout(() => {
      timer = null;
      void refresh();
    }, Math.max(0, (readAt ?? clock.now()) + backoff() - clock.now()));
  };

  const refresh = async () => {
    if (reading || listeners.size === 0) return;
    // A hidden tab reads nothing; it reads again once it is shown.
    if (hidden()) return;
    reading = true;
    try {
      const quote = await read();
      failures = 0;
      set({ quote, error: null });
    } catch (error) {
      failures += 1;
      set({ quote: state.quote, error: (error as Error).message });
    } finally {
      reading = false;
      readAt = clock.now();
      schedule();
    }
  };

  /** Someone looks again (first screen shown, tab back): read now if the price is due. */
  const onVisible = () => {
    if (hidden() || reading) return;
    if (readAt === null || clock.now() - readAt >= backoff()) void refresh();
    else if (timer === null) schedule();
  };

  return {
    getSnapshot: () => state,
    subscribe(listener: () => void) {
      listeners.add(listener);
      if (listeners.size === 1) {
        if (typeof document !== "undefined") document.addEventListener("visibilitychange", onVisible);
        onVisible();
      }
      return () => {
        listeners.delete(listener);
        if (listeners.size > 0) return;
        if (typeof document !== "undefined") document.removeEventListener("visibilitychange", onVisible);
        if (timer !== null) clock.clearTimeout(timer);
        timer = null;
      };
    },
  };
}

export const quoteStore = createQuoteStore(() => fetchAdaQuote());

/** The price of the moment, read while the calling component is shown. */
export function useAdaQuote(): QuoteState {
  return useSyncExternalStore(quoteStore.subscribe, quoteStore.getSnapshot, quoteStore.getSnapshot);
}

// ---------------------------------------------------------------------------
// The currency the person reads the price in.

const FIAT_KEY = "cofi.fiat";
const fiatListeners = new Set<() => void>();
let chosenFiat: Fiat | null = (() => {
  try {
    const stored = typeof window === "undefined" ? null : window.localStorage.getItem(FIAT_KEY);
    return FIATS.includes(stored as Fiat) ? (stored as Fiat) : null;
  } catch {
    return null;
  }
})();

/** Until one is chosen, the currency that goes with the language. */
const LANG_FIATS: Record<Lang, Fiat> = { es: "ARS", en: "USD", pt: "BRL", fr: "EUR", it: "EUR" };

/** The chosen currency, or the language's until one is chosen. */
export function fiat(): Fiat {
  return chosenFiat ?? LANG_FIATS[lang()];
}

export function setFiat(next: Fiat): void {
  chosenFiat = next;
  try {
    window.localStorage.setItem(FIAT_KEY, next);
  } catch {
    // Not remembered, but still applied.
  }
  fiatListeners.forEach((listener) => listener());
}

export function useFiat(): Fiat {
  return useSyncExternalStore(
    (listener) => {
      fiatListeners.add(listener);
      return () => fiatListeners.delete(listener);
    },
    fiat,
    fiat,
  );
}
