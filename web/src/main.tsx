// SPDX-License-Identifier: AGPL-3.0-only
import { createRoot } from "react-dom/client";
import "./styles.css";
import { App } from "./App.tsx";
import { initPwa } from "./pwa.ts";

initPwa();
createRoot(document.getElementById("root")!).render(<App />);
