// SPDX-License-Identifier: AGPL-3.0-only
// Live Tiptap React NodeViews for ```chart, ```mermaid and ```callout custom blocks.
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { NodeViewWrapper, ReactNodeViewRenderer, type NodeViewProps } from "@tiptap/react";
import { ChartBlock, parseCallout } from "./chart.tsx";
import { MermaidBlock } from "./Mermaid.tsx";
import { ChartEditorForm } from "./ChartEditorForm.tsx";
import { PageCalloutNode, PageChartNode, PageMermaidNode } from "./pageMarkdown.ts";
import { Icon } from "./ui.tsx";

const stopInteractiveEvent = ({ event }: { event: Event }) => {
  const el = event.target as HTMLElement | null;
  return !!el?.closest("input, textarea, select, button, summary, details, .pg-node-form, .pg-callout-input, .pg-node-actions");
};

// ---------------------------------------------------------------- chart node view
function ChartNodeView({ node, updateAttributes, deleteNode, selected }: NodeViewProps) {
  const source = String(node.attrs.source ?? "");
  const [editing, setEditing] = useState(false);

  return (
    <NodeViewWrapper className={"pg-node-block pg-node-chart" + (selected ? " is-selected" : "") + (editing ? " is-editing" : "")} data-cc-block="chart">
      <div className="pg-node-actions" contentEditable={false}>
        <button
          type="button"
          className={"btn sm " + (editing ? "accent" : "soft")}
          onClick={() => setEditing((v) => !v)}
        >
          <Icon n="sliders" size="sm" />
          {editing ? "Close data" : "Edit data"}
        </button>
        <button
          type="button"
          className="btn icon sm ghost danger"
          aria-label="Remove chart"
          title="Remove chart"
          onClick={deleteNode}
        >
          <Icon n="trash" size="sm" />
        </button>
      </div>

      <div className="pg-node-preview" contentEditable={false}>
        <ChartBlock source={source} />
      </div>

      {editing && (
        <ChartEditorForm
          source={source}
          onChange={(nextSource) => updateAttributes({ source: nextSource })}
          onClose={() => setEditing(false)}
        />
      )}
    </NodeViewWrapper>
  );
}

// ---------------------------------------------------------------- mermaid node view
function MermaidNodeView({ node, updateAttributes, deleteNode, selected }: NodeViewProps) {
  const source = String(node.attrs.source ?? "");
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(source);

  useEffect(() => {
    setDraft(source);
  }, [source]);

  return (
    <NodeViewWrapper className={"pg-node-block pg-node-mermaid" + (selected ? " is-selected" : "") + (editing ? " is-editing" : "")} data-cc-block="mermaid">
      <div className="pg-node-actions" contentEditable={false}>
        <button
          type="button"
          className={"btn sm " + (editing ? "accent" : "soft")}
          onClick={() => setEditing((v) => !v)}
        >
          <Icon n="edit" size="sm" />
          {editing ? "Done" : "Edit"}
        </button>
        <button
          type="button"
          className="btn icon sm ghost danger"
          aria-label="Remove diagram"
          title="Remove diagram"
          onClick={deleteNode}
        >
          <Icon n="trash" size="sm" />
        </button>
      </div>

      <div className="pg-node-preview" contentEditable={false}>
        <MermaidBlock source={draft} />
      </div>

      {editing && (
        <div
          className="pg-node-form pg-mermaid-form"
          contentEditable={false}
          onMouseDown={(e) => e.stopPropagation()}
          onKeyDown={(e) => {
            if (e.key === "Escape") {
              e.preventDefault();
              e.stopPropagation();
              setEditing(false);
            }
          }}
        >
          <div className="pg-node-form-head">
            <b className="pg-node-form-title">Diagram source</b>
            <button type="button" className="btn sm primary" onClick={() => setEditing(false)}>
              Done
            </button>
          </div>
          <textarea
            className="pg-node-code-ta"
            value={draft}
            rows={6}
            spellCheck={false}
            aria-label="Mermaid diagram source"
            onChange={(e) => {
              const v = e.target.value;
              setDraft(v);
              updateAttributes({ source: v });
            }}
          />
        </div>
      )}
    </NodeViewWrapper>
  );
}

// ---------------------------------------------------------------- callout node view
const CALLOUT_TONES: { id: "info" | "good" | "warn"; label: string }[] = [
  { id: "info", label: "Info" },
  { id: "good", label: "Good" },
  { id: "warn", label: "Warning" },
];

function CalloutNodeView({ node, updateAttributes, deleteNode, selected }: NodeViewProps) {
  const source = String(node.attrs.source ?? "");
  const parsed = parseCallout(source);
  const [tone, setTone] = useState<"info" | "good" | "warn">(parsed.tone);
  const [body, setBody] = useState(parsed.body);
  const taRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    const next = parseCallout(source);
    setTone(next.tone);
    setBody(next.body);
  }, [source]);

  useLayoutEffect(() => {
    const el = taRef.current;
    if (!el) return;
    el.style.height = "0px";
    el.style.height = `${Math.max(24, el.scrollHeight)}px`;
  }, [body]);

  const commit = (nextTone: "info" | "good" | "warn", nextBody: string) => {
    setTone(nextTone);
    setBody(nextBody);
    const trimmed = nextBody.trim();
    updateAttributes({ source: trimmed ? `${nextTone} ${nextBody}` : nextTone });
  };

  return (
    <NodeViewWrapper className={"pg-node-block pg-node-callout" + (selected ? " is-selected" : "")} data-cc-block="callout">
      <div className={`callout callout-${tone} pg-callout-edit`} contentEditable={false}>
        <div className="pg-callout-bar">
          <div className="pg-callout-tones" role="radiogroup" aria-label="Callout kind">
            {CALLOUT_TONES.map((t) => (
              <button
                key={t.id}
                type="button"
                role="radio"
                aria-checked={tone === t.id}
                className={"pg-callout-tone" + (tone === t.id ? " on" : "")}
                onClick={() => commit(t.id, body)}
              >
                {t.label}
              </button>
            ))}
          </div>
          <button
            type="button"
            className="btn icon sm ghost pg-callout-rm"
            aria-label="Remove callout"
            title="Remove callout"
            onClick={deleteNode}
          >
            <Icon n="trash" size="sm" />
          </button>
        </div>
        <textarea
          ref={taRef}
          className="pg-callout-input"
          rows={1}
          value={body}
          placeholder="Write a callout note..."
          aria-label="Callout text"
          onChange={(e) => commit(tone, e.target.value)}
        />
      </div>
    </NodeViewWrapper>
  );
}

export const InteractiveChartNode = PageChartNode.extend({
  addNodeView() {
    return ReactNodeViewRenderer(ChartNodeView, { stopEvent: stopInteractiveEvent });
  },
});

export const InteractiveMermaidNode = PageMermaidNode.extend({
  addNodeView() {
    return ReactNodeViewRenderer(MermaidNodeView, { stopEvent: stopInteractiveEvent });
  },
});

export const InteractiveCalloutNode = PageCalloutNode.extend({
  addNodeView() {
    return ReactNodeViewRenderer(CalloutNodeView, { stopEvent: stopInteractiveEvent });
  },
});
