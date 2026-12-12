import "@fontsource-variable/instrument-sans";
import "@fontsource-variable/jetbrains-mono";
import "./styles.css";

import { StrictMode, useEffect } from "react";
import { createRoot } from "react-dom/client";

import { App } from "./App";
import { detectLang, useLang } from "./i18n";

/** Redraws the whole app when the language changes; the copy is read at render. */
function Root() {
  const lang = useLang();
  useEffect(() => {
    document.documentElement.lang = lang;
  }, [lang]);
  return <App />;
}

// The first visit waits (at most 1.5 s) for the visitor's country, so the app
// draws once in its language instead of switching under the reader.
void detectLang().finally(() => {
  createRoot(document.getElementById("root")!).render(
    <StrictMode>
      <Root />
    </StrictMode>,
  );
});
