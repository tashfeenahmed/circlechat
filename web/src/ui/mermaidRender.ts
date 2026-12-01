// SPDX-License-Identifier: AGPL-3.0-only
// Lazy-loaded Mermaid renderer: only imported when a message contains a ```mermaid block.
import mermaid from "mermaid";

let initialized = false;
let seq = 0;

function readThemeVars(): Record<string, string> {
  const cs = getComputedStyle(document.documentElement);
  const v = (name: string, fallback: string) => cs.getPropertyValue(name).trim() || fallback;
  const font = v("--font", 'ui-sans-serif, system-ui, -apple-system, "Segoe UI", sans-serif');
  const ink = v("--ink", "#17181F");
  const ink2 = v("--ink-2", "#4A4D5C");
  const bg = v("--bg", "#F4F5F8");
  const surface = v("--surface", "#FFFFFF");
  const raised = v("--raised", "#F7F8FA");
  const sunk = v("--sunk", "#ECEEF2");
  const accent = v("--accent", "#2F57F5");
  const accentSoft = v("--accent-soft", "#E9EEFF");
  const line = v("--line-strong", "#C8CBD6");
  return {
    fontFamily: font,
    fontSize: "14px",
    background: surface,
    primaryColor: accentSoft,
    primaryTextColor: ink,
    primaryBorderColor: accent,
    secondaryColor: bg,
    secondaryTextColor: ink,
    secondaryBorderColor: line,
    tertiaryColor: raised,
    tertiaryTextColor: ink,
    tertiaryBorderColor: line,
    lineColor: ink2,
    textColor: ink,
    mainBkg: accentSoft,
    nodeBorder: accent,
    clusterBkg: bg,
    clusterBorder: sunk,
    titleColor: ink,
    edgeLabelBackground: surface,
    actorBkg: accentSoft,
    actorBorder: accent,
    actorTextColor: ink,
    signalColor: ink2,
    signalTextColor: ink,
    pie1: "#3C93FF",
    pie2: "#1FD69A",
    pie3: "#FF9433",
    pie4: "#9466FF",
    pie5: "#FF5533",
    pie6: "#FFC814",
    pie7: "#FF4F9A",
    pieTitleTextColor: ink,
    pieSectionTextColor: "#FFFFFF",
    pieLegendTextColor: ink,
    pieSectionTextSize: "20px",
    pieLegendTextSize: "20px",
    pieStrokeColor: surface,
    pieStrokeWidth: "2px",
    pieOuterStrokeColor: surface,
  };
}

export async function renderMermaidSvg(source: string): Promise<string | null> {
  if (!initialized) {
    mermaid.initialize({
      startOnLoad: false,
      securityLevel: "strict",
      htmlLabels: false,
      flowchart: { htmlLabels: false, useMaxWidth: false },
      sequence: { useMaxWidth: false },
      pie: { useMaxWidth: true },
      state: { useMaxWidth: false },
      class: { useMaxWidth: false },
      er: { useMaxWidth: false },
      theme: "base",
      themeVariables: readThemeVars(),
    });
    initialized = true;
  }
  const id = `cc-mmd-${++seq}`;
  try {
    const { svg } = await mermaid.render(id, source);
    if (!svg || !svg.includes("<svg") || /<script\b/i.test(svg)) return null;
    return svg;
  } catch {
    document.getElementById(id)?.remove();
    document.getElementById(`d${id}`)?.remove();
    return null;
  }
}
