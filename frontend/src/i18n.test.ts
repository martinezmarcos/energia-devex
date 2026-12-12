import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { formatAmount } from "./amounts";
import { relativeTime } from "./AgreementList";
import { detectLang, LANGS, lang, langForCountry, setLang, t } from "./i18n";
import { STATE_LABELS } from "./protocol/agreements";

const ada = { label: "ADA", decimals: 6 };
const words = { es: "Acuerdos", en: "Agreements", pt: "Acordos", fr: "Accords", it: "Accordi" };

describe("the language picker", () => {
  afterEach(() => setLang("es"));

  it("starts in Spanish under test", () => {
    expect(lang()).toBe("es");
    expect(t(words)).toBe("Acuerdos");
    expect(formatAmount(1_234_500_000n, ada)).toBe("1.234,5 ADA");
  });

  it("switches copy, amounts, labels and relative times to English", () => {
    setLang("en");
    expect(t(words)).toBe("Agreements");
    expect(formatAmount(1_234_500_000n, ada)).toBe("1,234.5 ADA");
    expect(STATE_LABELS.expired).toBe("Expired");
    expect(relativeTime(3 * 3_600_000, 0)).toBe("in 3 h");
    expect(relativeTime(0, 5 * 86_400_000)).toBe("5 days ago");
  });

  it("writes amounts with each language's decimal separator", () => {
    setLang("pt");
    expect(formatAmount(2_500_000n, ada)).toBe("2,5 ADA");
    setLang("it");
    expect(formatAmount(1_234_500_000n, ada)).toBe("1.234,5 ADA");
    setLang("fr");
    expect(formatAmount(2_500_000n, ada)).toBe("2,5 ADA");
  });

  it("has every language", () => {
    for (const code of LANGS) {
      setLang(code);
      expect(t(words)).toBe(words[code]);
    }
    setLang("fr");
    expect(relativeTime(0, 5 * 86_400_000)).toBe("il y a 5 jours");
    setLang("it");
    expect(STATE_LABELS.ready).toBe("Pronto");
  });
});

describe("the language from the visitor's country", () => {
  // The tests run in Node: a browser's storage, in memory.
  const saved = new Map<string, string>();
  const localStorage = {
    getItem: (key: string) => saved.get(key) ?? null,
    setItem: (key: string, value: string) => void saved.set(key, value),
    clear: () => saved.clear(),
  };
  beforeAll(() => vi.stubGlobal("window", { localStorage }));
  afterAll(() => vi.unstubAllGlobals());
  afterEach(() => {
    setLang("es");
    localStorage.clear();
  });

  it("maps countries to their language, and the rest to English", () => {
    expect(langForCountry("AR")).toBe("es");
    expect(langForCountry("br")).toBe("pt");
    expect(langForCountry("FR")).toBe("fr");
    expect(langForCountry("IT")).toBe("it");
    expect(langForCountry("US")).toBe("en");
    expect(langForCountry("DE")).toBe("en");
    expect(langForCountry("JP")).toBe("en");
  });

  const answering = (body: unknown, ok = true) =>
    (async () => ({ ok, json: async () => body })) as unknown as typeof fetch;

  it("picks and remembers the language on the first visit", async () => {
    localStorage.clear();
    await detectLang(answering({ country: "BR" }));
    expect(lang()).toBe("pt");
    expect(localStorage.getItem("cofi.lang")).toBe("pt");
  });

  it("uses English for a country with none of the app's languages", async () => {
    localStorage.clear();
    await detectLang(answering({ country: "DE" }));
    expect(lang()).toBe("en");
  });

  it("keeps a language already chosen", async () => {
    setLang("it");
    await detectLang(answering({ country: "BR" }));
    expect(lang()).toBe("it");
  });

  it("changes nothing when the country cannot be read", async () => {
    localStorage.clear();
    await detectLang(answering({}, false));
    await detectLang(async () => {
      throw new Error("offline");
    });
    expect(lang()).toBe("es");
    expect(localStorage.getItem("cofi.lang")).toBeNull();
  });
});
