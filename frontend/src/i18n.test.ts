import { afterEach, describe, expect, it } from "vitest";

import { formatAmount } from "./amounts";
import { relativeTime } from "./AgreementList";
import { lang, setLang, t } from "./i18n";
import { STATE_LABELS } from "./protocol/agreements";

const ada = { label: "ADA", decimals: 6 };

describe("the language switch", () => {
  afterEach(() => setLang("es"));

  it("starts in Spanish under test", () => {
    expect(lang()).toBe("es");
    expect(t("Acuerdos", "Agreements")).toBe("Acuerdos");
    expect(formatAmount(1_234_500_000n, ada)).toBe("1.234,5 ADA");
  });

  it("switches copy, amounts, labels and relative times to English", () => {
    setLang("en");
    expect(t("Acuerdos", "Agreements")).toBe("Agreements");
    expect(formatAmount(1_234_500_000n, ada)).toBe("1,234.5 ADA");
    expect(STATE_LABELS.expired).toBe("Expired");
    expect(relativeTime(3 * 3_600_000, 0)).toBe("in 3 h");
    expect(relativeTime(0, 5 * 86_400_000)).toBe("5 days ago");
  });
});
