import "@fontsource-variable/wix-madefor-display";
import "@fontsource-variable/wix-madefor-text";
import "@fontsource-variable/jetbrains-mono";
import "./styles.css";

import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

import { App } from "./App";

// While the section transition is being chosen: ?transicion=lateral|profundidad|foco.
const transition = new URLSearchParams(window.location.search).get("transicion");
document.documentElement.dataset.transition =
  transition === "profundidad" || transition === "foco" ? transition : "lateral";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);
