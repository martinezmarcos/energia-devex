import { afterEach, describe, expect, it } from "vitest";

import { formatAmount } from "./amounts";
import { relativeTime } from "./AgreementList";
import { LANGS, lang, setLang, t } from "./i18n";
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
