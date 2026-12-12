import { useSyncExternalStore } from "react";

/**
 * The app's two languages. Every piece of copy is written in place in both,
 * `t("Nuevo acuerdo", "New agreement")`, so a reader sees what each screen says
 * in either without a dictionary to cross-reference. The choice lives outside
 * React, like the wallet, and is remembered in the browser; main.tsx remounts
 * the app when it changes, so every screen redraws in the new language.
 */
export type Lang = "es" | "en";

const STORAGE_KEY = "cofi.lang";

function initialLang(): Lang {
  // The tests read the Spanish copy.
  if (import.meta.env?.MODE === "test") return "es";
  try {
    const stored = window.localStorage.getItem(STORAGE_KEY);
    if (stored === "es" || stored === "en") return stored;
  } catch {
    // Storage may be off; fall back to the browser's language.
  }
  return typeof navigator !== "undefined" && !navigator.language.toLowerCase().startsWith("es") ? "en" : "es";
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

/** The copy in the current language. */
export function t(es: string, en: string): string {
  return current === "en" ? en : es;
}

/** The locale numbers and dates are written in. */
export function locale(): string {
  return current === "en" ? "en-US" : "es-AR";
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
