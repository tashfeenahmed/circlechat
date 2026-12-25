// SPDX-License-Identifier: AGPL-3.0-only
// What an agent does on the web: a moving line while it works, a small note under the answer.
import { useEffect, useState } from "react";
import type { Doing } from "../api.ts";
import { Icon } from "./ui.tsx";

const STEP_MS = 800;

/** Pages often open several at a time. Each step stays long enough to read, then the next one comes. */
export function WebSteps({ steps }: { steps: Doing[] }) {
  const [at, setAt] = useState(0);
  const last = steps.length - 1;
  useEffect(() => {
    if (at >= last) return;
    // far behind: skip to the last few
    const t = setTimeout(() => setAt((i) => Math.max(i + 1, last - 3)), STEP_MS);
    return () => clearTimeout(t);
  }, [at, last]);
  const i = Math.min(at, last);
  const step = steps[i];
  const sites = new Set(steps.slice(0, i + 1).flatMap((s) => s.site ?? [])).size;
  return (
    <div className="web-steps" role="status">
      <Icon n={step.kind === "search" ? "search" : step.kind === "read" ? "globe" : "edit"} size="sm" />
      <span className="shimmer" key={step.text}>
        {step.text}
      </span>
      {sites > 1 && <span className="web-steps-n">{sites} sites</span>}
    </div>
  );
}

export function WebUsed({ web }: { web: { searches?: number; sites?: string[] } }) {
  const sites = (web.sites ?? []).map(String);
  const shown = sites.slice(0, 3);
  const more = sites.length - shown.length;
  if (!sites.length && !web.searches) return null;
  return (
    <span className="sk-used">
      <Icon n="globe" size="sm" />
      <span>
        {web.searches ? "Searched the web" : "Read"}
        {sites.length > 0 && `${web.searches ? ": " : " "}${shown.join(", ")}${more ? ` and ${more} more` : ""}`}
      </span>
    </span>
  );
}
