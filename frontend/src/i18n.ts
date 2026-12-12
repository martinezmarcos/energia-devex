import { useSyncExternalStore } from "react";

/**
 * The app's languages. Every piece of copy is written in place in all of them,
 * `t({ es: "Nuevo acuerdo", en: "New agreement", pt: …, fr: …, it: … })`, so a
 * reader sees what each screen says without a dictionary to cross-reference.
 * The choice lives outside React, like the wallet, and is remembered in the
 * browser; main.tsx redraws the app when it changes. On the first visit the
 * language comes from the visitor's country (detectLang), English when the
 * country speaks none of these.
 */
export const LANGS = ["es", "en", "pt", "fr", "it"] as const;
export type Lang = (typeof LANGS)[number];

/** Each language's name, written in that language. */
export const LANG_NAMES: Record<Lang, string> = {
  es: "Español",
  en: "English",
  pt: "Português",
  fr: "Français",
  it: "Italiano",
};

const LOCALES: Record<Lang, string> = { es: "es-AR", en: "en-US", pt: "pt-BR", fr: "fr-FR", it: "it-IT" };

const STORAGE_KEY = "cofi.lang";

const isLang = (value: unknown): value is Lang =>
  typeof value === "string" && (LANGS as readonly string[]).includes(value);

function storedLang(): Lang | null {
  try {
    const stored = window.localStorage.getItem(STORAGE_KEY);
    return isLang(stored) ? stored : null;
  } catch {
    return null; // Storage may be off.
  }
}

/** The browser's language if it is one of ours: the guess while the country is unknown. */
function browserLang(): Lang {
  const browser = typeof navigator === "undefined" ? "" : navigator.language.slice(0, 2).toLowerCase();
  return isLang(browser) ? browser : "en";
}

function initialLang(): Lang {
  // The tests read the Spanish copy.
  if (import.meta.env?.MODE === "test") return "es";
  return storedLang() ?? browserLang();
}

/** Countries whose main language is one of the app's, by ISO 3166-1 alpha-2 code. */
const COUNTRY_LANGS: Record<Exclude<Lang, "en">, string[]> = {
  es: ["AR", "BO", "CL", "CO", "CR", "CU", "DO", "EC", "ES", "GQ", "GT", "HN", "MX", "NI", "PA", "PE", "PR", "PY", "SV", "UY", "VE"],
  pt: ["AO", "BR", "CV", "GW", "MZ", "PT", "ST", "TL"],
  fr: [
    "BE", "BF", "BI", "BJ", "CD", "CF", "CG", "CI", "CM", "DJ", "FR", "GA", "GF", "GN", "GP", "HT", "KM", "LU",
    "MC", "MF", "MG", "ML", "MQ", "NC", "NE", "PF", "RE", "SN", "TD", "TG", "YT",
  ],
  it: ["IT", "SM", "VA"],
};

/** The language for a country: its own if the app has it, English otherwise. */
export function langForCountry(country: string): Lang {
  const code = country.toUpperCase();
  for (const [language, countries] of Object.entries(COUNTRY_LANGS) as [Lang, string[]][]) {
    if (countries.includes(code)) return language;
  }
  return "en";
}

/**
 * On the first visit, pick the language from the visitor's country, which the
 * host reads from their IP (api/geo.ts on Vercel), and remember it. A language
 * already chosen is kept. If the country cannot be read (the dev server has no
 * such endpoint, or it is slow), the browser's language stays and nothing is
 * remembered, so the next visit tries again.
 */
export async function detectLang(fetcher: typeof fetch = fetch, timeoutMs = 1500): Promise<void> {
  if (storedLang() !== null) return;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetcher("/api/geo", { signal: controller.signal });
    if (!response.ok) return;
    const { country } = (await response.json()) as { country?: unknown };
    if (typeof country !== "string" || !/^[A-Z]{2}$/i.test(country)) return;
    setLang(langForCountry(country), true);
  } catch {
    // Unknown country: keep the browser's language.
  } finally {
    clearTimeout(timer);
  }
}

let current: Lang = typeof window === "undefined" ? "es" : initialLang();
const listeners = new Set<() => void>();

export function lang(): Lang {
  return current;
}

export function setLang(next: Lang, force = false): void {
  if (next === current && !force) return;
  current = next;
  try {
    window.localStorage.setItem(STORAGE_KEY, next);
  } catch {
    // Not remembered, but still applied.
  }
  listeners.forEach((listener) => listener());
}

/** The current language, for components that draw something per language. */
export function useLang(): Lang {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => current,
    () => current,
  );
}

/** The copy (or anything else) in the current language. */
export function t<T>(versions: Record<Lang, T>): T {
  return versions[current];
}

/** The locale numbers and dates are written in. */
export function locale(): string {
  return LOCALES[current];
}

const numberFormats = new Map<string, Intl.NumberFormat>();
const dateFormats = new Map<string, Intl.DateTimeFormat>();

/** A number format in the current locale (cached per locale and options). */
export function numberFormat(options: Intl.NumberFormatOptions = {}): Intl.NumberFormat {
  const key = `${locale()} ${JSON.stringify(options)}`;
  let format = numberFormats.get(key);
  if (format === undefined) {
    format = new Intl.NumberFormat(locale(), options);
    numberFormats.set(key, format);
  }
  return format;
}

/** The current locale's decimal separator: "," in Spanish, "." in English. */
export function decimalSeparator(): string {
  const parts = numberFormat({ minimumFractionDigits: 1 }).formatToParts(1.5);
  return parts.find((part) => part.type === "decimal")?.value ?? ".";
}

/** A date format in the current locale (cached per locale and options). */
export function dateFormat(options: Intl.DateTimeFormatOptions = {}): Intl.DateTimeFormat {
  const key = `${locale()} ${JSON.stringify(options)}`;
  let format = dateFormats.get(key);
  if (format === undefined) {
    format = new Intl.DateTimeFormat(locale(), options);
    dateFormats.set(key, format);
  }
  return format;
}
