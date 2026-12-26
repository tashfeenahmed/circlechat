// SPDX-License-Identifier: AGPL-3.0-only
import { createRoot } from "react-dom/client";
import "./styles.css";
import { App } from "./App.tsx";
import { initPwa } from "./pwa.ts";

initPwa();
// A file dropped next to the chat would replace the whole app with that file.
for (const type of ["dragover", "drop"] as const)
  window.addEventListener(type, (e) => {
    if (e.defaultPrevented || !e.dataTransfer?.types.includes("Files") || (e.target as Element | null)?.closest?.("input[type=file]")) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "none";
  });
createRoot(document.getElementById("root")!).render(<App />);
