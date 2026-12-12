import { useSyncExternalStore } from "react";

/**
 * The app's languages. Every piece of copy is written in place in all of them,
 * `t({ es: "Nuevo acuerdo", en: "New agreement", pt: …, fr: …, it: … })`, so a
 * reader sees what each screen says without a dictionary to cross-reference.
 * The choice lives outside React, like the wallet, and is remembered in the
 * browser; main.tsx redraws the app when it changes.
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

function initialLang(): Lang {
  // The tests read the Spanish copy.
  if (import.meta.env?.MODE === "test") return "es";
  try {
    const stored = window.localStorage.getItem(STORAGE_KEY);
    if (isLang(stored)) return stored;
  } catch {
    // Storage may be off; fall back to the browser's language.
  }
  const browser = typeof navigator === "undefined" ? "" : navigator.language.slice(0, 2).toLowerCase();
  return isLang(browser) ? browser : "en";
}

let current: Lang = typeof window === "undefined" ? "es" : initialLang();
const listeners = new Set<() => void>();

export function lang(): Lang {
  return current;
}

export function setLang(next: Lang): void {
  if (next === current) return;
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
