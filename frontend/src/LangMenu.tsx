import { useEffect, useRef, useState } from "react";

import { LANG_NAMES, LANGS, setLang, t, useLang } from "./i18n";

/** The header's language picker: the current language's code, and the five to choose from. */
export function LangMenu() {
  const current = useLang();
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!open) return;
    const onPointer = (event: PointerEvent) => {
      if (!root.current?.contains(event.target as Node)) setOpen(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      setOpen(false);
      button.current?.focus();
    };
    document.addEventListener("pointerdown", onPointer);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onPointer);
      document.removeEventListener("keydown", onKey);
    };
  }, [open]);

  const label = t({ es: "Idioma", en: "Language", pt: "Idioma", fr: "Langue", it: "Lingua" });
  return (
    <div className="lang-picker" ref={root}>
      <button
        ref={button}
        type="button"
        className="lang-button"
        aria-haspopup="true"
        aria-expanded={open}
        aria-controls="lang-menu"
        aria-label={`${label}: ${LANG_NAMES[current]}`}
        onClick={() => setOpen((was) => !was)}
      >
        {current.toUpperCase()}
        <svg className="lang-chevron" viewBox="0 0 10 6" width="10" height="6" aria-hidden="true">
          <path d="M1 1l4 4 4-4" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      </button>
      {open && (
        <ul className="lang-menu" id="lang-menu" aria-label={label}>
          {LANGS.map((code) => (
            <li key={code}>
              <button
                type="button"
                lang={code}
                aria-current={code === current ? "true" : undefined}
                onClick={() => {
                  setLang(code);
                  setOpen(false);
                  button.current?.focus();
                }}
              >
                <span className="lang-name">
                  <span className="lang-tick" aria-hidden="true">
                    {code === current ? "✓" : ""}
                  </span>
                  {LANG_NAMES[code]}
                </span>
                <span className="lang-code" aria-hidden="true">
                  {code.toUpperCase()}
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
