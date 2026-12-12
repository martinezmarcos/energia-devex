import { describe, expect, it } from "vitest";

import {
  adaToFiat,
  type AdaQuote,
  BINANCE_URL,
  COINGECKO_URL,
  createQuoteStore,
  fetchAdaQuote,
  fiat,
  fiatName,
  formatFiat,
  parseBinance,
  parseCoinGecko,
  QUOTE_REFRESH_MS,
  setFiat,
} from "./fiat";

const COINGECKO_ANSWER = {
  cardano: { ars: 204.99, usd: 0.125784, eur: 0.116629, brl: 0.722617, last_updated_at: 1_797_057_658 },
};

const BINANCE_ANSWER = [
  { symbol: "ADAUSDT", price: "0.12590000" },
  { symbol: "ADAEUR", price: "0.11670000" },
  { symbol: "ADABRL", price: "0.73000000" },
  { symbol: "USDTARS", price: "1762.40000000" },
];

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

/** A fetch that answers each URL from the table, and records what was asked. */
function fakeFetch(answers: Record<string, () => Response>) {
  const asked: string[] = [];
  const fetchFn = (async (input: RequestInfo | URL) => {
    const url = String(input);
    asked.push(url);
    const answer = answers[url];
    if (answer === undefined) throw new TypeError("Failed to fetch");
    return answer();
  }) as typeof fetch;
  return { fetchFn, asked };
}

// Intl puts no-break spaces after the symbol.
const plain = (text: string) => text.replace(/[  ]/g, " ");

describe("parseCoinGecko", () => {
  it("reads the four prices and when CoinGecko updated them", () => {
    expect(parseCoinGecko(COINGECKO_ANSWER, 5)).toEqual({
      prices: { ARS: 204.99, USD: 0.125784, EUR: 0.116629, BRL: 0.722617 },
      source: "CoinGecko",
      at: 1_797_057_658_000,
    });
  });

  it("dates the price now when the answer has no time", () => {
    const { cardano } = COINGECKO_ANSWER;
    expect(parseCoinGecko({ cardano: { ...cardano, last_updated_at: undefined } }, 42).at).toBe(42);
  });

  it("refuses an answer without one of the prices", () => {
    expect(() => parseCoinGecko({ cardano: { ...COINGECKO_ANSWER.cardano, brl: undefined } }, 0)).toThrow(/BRL/);
    expect(() => parseCoinGecko({ cardano: { ...COINGECKO_ANSWER.cardano, ars: 0 } }, 0)).toThrow(/ARS/);
    expect(() => parseCoinGecko({ status: { error_code: 429 } }, 0)).toThrow();
    expect(() => parseCoinGecko(null, 0)).toThrow();
  });
});

describe("parseBinance", () => {
  it("reads the prices, pesos through USDT", () => {
    const quote = parseBinance(BINANCE_ANSWER, 7);
    expect(quote.source).toBe("Binance");
    expect(quote.at).toBe(7);
    expect(quote.prices.USD).toBe(0.1259);
    expect(quote.prices.EUR).toBe(0.1167);
    expect(quote.prices.BRL).toBe(0.73);
    expect(quote.prices.ARS).toBeCloseTo(0.1259 * 1762.4, 9);
  });

  it("refuses an answer without one of the pairs", () => {
    expect(() => parseBinance(BINANCE_ANSWER.slice(0, 3), 0)).toThrow(/USDTARS/);
    expect(() => parseBinance({ code: 0, msg: "Service unavailable" }, 0)).toThrow(/ADAUSDT/);
  });
});

describe("fetchAdaQuote", () => {
  it("asks CoinGecko first, and only CoinGecko when it answers", async () => {
    const { fetchFn, asked } = fakeFetch({ [COINGECKO_URL]: () => json(COINGECKO_ANSWER) });
    const quote = await fetchAdaQuote(fetchFn, () => 0);
    expect(quote.source).toBe("CoinGecko");
    expect(quote.prices.ARS).toBe(204.99);
    expect(asked).toEqual([COINGECKO_URL]);
  });

  it("falls back to Binance when CoinGecko refuses", async () => {
    const { fetchFn, asked } = fakeFetch({
      [COINGECKO_URL]: () => json({ status: { error_code: 429 } }, 429),
      [BINANCE_URL]: () => json(BINANCE_ANSWER),
    });
    const quote = await fetchAdaQuote(fetchFn, () => 9);
    expect(quote.source).toBe("Binance");
    expect(asked).toEqual([COINGECKO_URL, BINANCE_URL]);
  });

  it("says why both failed", async () => {
    const { fetchFn } = fakeFetch({ [COINGECKO_URL]: () => json({}, 429) });
    await expect(fetchAdaQuote(fetchFn)).rejects.toThrow(/api\.coingecko\.com answered 429; Failed to fetch/);
  });

  it("asks Binance for the four pairs it needs", () => {
    const symbols = JSON.parse(new URL(BINANCE_URL).searchParams.get("symbols")!);
    expect(symbols).toEqual(["ADAUSDT", "ADAEUR", "ADABRL", "USDTARS"]);
  });
});

describe("adaToFiat and formatFiat", () => {
  it("converts lovelace at a price per ADA", () => {
    expect(adaToFiat(1_500_000n, 204.99)).toBeCloseTo(307.485, 9);
    expect(adaToFiat(0n, 204.99)).toBe(0);
  });

  it("writes each currency with its symbol, in Spanish", () => {
    expect(plain(formatFiat(1234.5, "ARS"))).toBe("$ 1.234,50");
    expect(plain(formatFiat(1234.5, "USD"))).toBe("US$ 1.234,50");
    expect(plain(formatFiat(1234.5, "EUR"))).toBe("€ 1.234,50");
    expect(plain(formatFiat(1234.5, "BRL"))).toBe("R$ 1.234,50");
    expect(plain(formatFiat(0, "ARS"))).toBe("$ 0,00");
  });

  it("keeps three significant digits below one", () => {
    expect(plain(formatFiat(0.125784, "USD"))).toBe("US$ 0,126");
    expect(plain(formatFiat(0.722617, "BRL"))).toBe("R$ 0,723");
  });

  it("names the currencies", () => {
    expect(fiatName("ARS")).toBe("Peso argentino");
    expect(fiatName("BRL")).toBe("Real brasileño");
  });

  it("shows pesos until another currency is chosen, in Spanish", () => {
    expect(fiat()).toBe("ARS");
    setFiat("EUR");
    expect(fiat()).toBe("EUR");
    setFiat("ARS");
  });
});

// ---------------------------------------------------------------------------

const QUOTE: AdaQuote = { prices: { ARS: 200, USD: 0.12, EUR: 0.11, BRL: 0.7 }, source: "CoinGecko", at: 0 };

/** A clock whose time moves only when the test says so. */
function fakeClock() {
  let now = 0;
  let nextId = 0;
  const timers: { id: number; at: number; callback: () => void }[] = [];
  const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
  return {
    clock: {
      now: () => now,
      setTimeout: (callback: () => void, ms: number) => {
        timers.push({ id: ++nextId, at: now + ms, callback });
        return nextId;
      },
      clearTimeout: (id: unknown) => {
        const index = timers.findIndex((timer) => timer.id === id);
        if (index >= 0) timers.splice(index, 1);
      },
    },
    /** How long until each pending timer fires. */
    pending: () => timers.map((timer) => timer.at - now),
    settle,
    async advance(ms: number) {
      now += ms;
      for (;;) {
        const due = timers.filter((timer) => timer.at <= now).sort((a, b) => a.at - b.at)[0];
        if (due === undefined) break;
        timers.splice(timers.indexOf(due), 1);
        due.callback();
        await settle();
      }
      await settle();
    },
  };
}

/** A read that answers from a script: a quote, or an error. */
function scriptedRead(script: (AdaQuote | Error)[]) {
  let calls = 0;
  const read = async () => {
    const next = script[Math.min(calls, script.length - 1)]!;
    calls += 1;
    if (next instanceof Error) throw next;
    return next;
  };
  return { read, calls: () => calls };
}

describe("createQuoteStore", () => {
  it("reads when first shown, then every minute", async () => {
    const time = fakeClock();
    const { read, calls } = scriptedRead([QUOTE]);
    const store = createQuoteStore(read, time.clock, () => false);
    expect(store.getSnapshot()).toEqual({ quote: null, error: null });

    const stop = store.subscribe(() => {});
    await time.settle();
    expect(calls()).toBe(1);
    expect(store.getSnapshot()).toEqual({ quote: QUOTE, error: null });
    expect(time.pending()).toEqual([QUOTE_REFRESH_MS]);

    await time.advance(QUOTE_REFRESH_MS);
    expect(calls()).toBe(2);
    stop();
    expect(time.pending()).toEqual([]);
  });

  it("keeps the last price through failures, and waits longer after each", async () => {
    const time = fakeClock();
    const { read, calls } = scriptedRead([QUOTE, new Error("429"), new Error("429"), QUOTE]);
    const store = createQuoteStore(read, time.clock, () => false);
    const stop = store.subscribe(() => {});
    await time.settle();

    await time.advance(QUOTE_REFRESH_MS);
    expect(calls()).toBe(2);
    expect(store.getSnapshot()).toEqual({ quote: QUOTE, error: "429" });
    expect(time.pending()).toEqual([2 * QUOTE_REFRESH_MS]);

    await time.advance(2 * QUOTE_REFRESH_MS);
    expect(calls()).toBe(3);
    expect(time.pending()).toEqual([4 * QUOTE_REFRESH_MS]);

    await time.advance(4 * QUOTE_REFRESH_MS);
    expect(calls()).toBe(4);
    expect(store.getSnapshot()).toEqual({ quote: QUOTE, error: null });
    expect(time.pending()).toEqual([QUOTE_REFRESH_MS]);
    stop();
  });

  it("does not read again on a quick return, and waits only what is left", async () => {
    const time = fakeClock();
    const { read, calls } = scriptedRead([QUOTE]);
    const store = createQuoteStore(read, time.clock, () => false);
    store.subscribe(() => {})();
    await time.settle();
    expect(calls()).toBe(1);
    expect(time.pending()).toEqual([]);

    await time.advance(20_000);
    const stop = store.subscribe(() => {});
    await time.settle();
    expect(calls()).toBe(1);
    expect(time.pending()).toEqual([QUOTE_REFRESH_MS - 20_000]);
    stop();
  });

  it("reads nothing while the tab is hidden", async () => {
    const time = fakeClock();
    const { read, calls } = scriptedRead([QUOTE]);
    const store = createQuoteStore(read, time.clock, () => true);
    const stop = store.subscribe(() => {});
    await time.advance(10 * QUOTE_REFRESH_MS);
    expect(calls()).toBe(0);
    stop();
  });
});
