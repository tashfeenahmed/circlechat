// SPDX-License-Identifier: AGPL-3.0-only
// Lazy-loaded Notion-style Tiptap block editor: slash commands, Markdown shortcuts,
// floating selection toolbar, desktop block gutter (+ and drag handle), table controls,
// live chart/mermaid/callout blocks, and mobile keyboard toolbar.
import {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
  type DragEvent as RDE,
} from "react";
import { EditorContent, useEditor, type Editor } from "@tiptap/react";
import { Placeholder } from "@tiptap/extensions";
import { NodeSelection, TextSelection } from "@tiptap/pm/state";
import {
  DEFAULT_CHART_SOURCE,
  DEFAULT_MERMAID_SOURCE,
  createPageMarkdownExtensions,
  isSafeLinkHref,
  parsePageMarkdown,
  serializePageMarkdown,
} from "./pageMarkdown.ts";
import { InteractiveCalloutNode, InteractiveChartNode, InteractiveMermaidNode } from "./PageBlocks.tsx";
import { Icon } from "./ui.tsx";

export interface PageBlockEditorHandle {
  getMarkdown: () => string;
  getBaselineMarkdown: () => string;
  setMarkdown: (md: string) => void;
  focusStart: () => void;
}

interface BlockMenuItem {
  id: string;
  label: string;
  hint: string;
  icon: string;
  keywords: string;
  run: (editor: Editor) => void;
}

function insertCustomBlock(editor: Editor, type: "chartBlock" | "mermaidBlock" | "calloutBlock", source: string) {
  editor
    .chain()
    .focus()
    .insertContent([
      { type, attrs: { source } },
      { type: "paragraph" },
    ])
    .run();
}

const BLOCK_ITEMS: BlockMenuItem[] = [
  {
    id: "text",
    label: "Text",
    hint: "Plain paragraph",
    icon: "doc",
    keywords: "p paragraph text plain",
    run: (e) => e.chain().focus().setParagraph().run(),
  },
  {
    id: "h1",
    label: "Heading 1",
    hint: "Large section heading",
    icon: "hash",
    keywords: "h1 title heading 1",
    run: (e) => e.chain().focus().setHeading({ level: 1 }).run(),
  },
  {
    id: "h2",
    label: "Heading 2",
    hint: "Medium section heading",
    icon: "hash",
    keywords: "h2 heading 2 section",
    run: (e) => e.chain().focus().setHeading({ level: 2 }).run(),
  },
  {
    id: "h3",
    label: "Heading 3",
    hint: "Small section heading",
    icon: "hash",
    keywords: "h3 heading 3 subheading",
    run: (e) => e.chain().focus().setHeading({ level: 3 }).run(),
  },
  {
    id: "bullet",
    label: "Bulleted list",
    hint: "Simple bullet points",
    icon: "list",
    keywords: "ul bullet list unordered",
    run: (e) => e.chain().focus().toggleBulletList().run(),
  },
  {
    id: "ordered",
    label: "Numbered list",
    hint: "Ordered list with numbers",
    icon: "list",
    keywords: "ol numbered list ordered 1",
    run: (e) => e.chain().focus().toggleOrderedList().run(),
  },
  {
    id: "todo",
    label: "To-do list",
    hint: "Checklist with checkboxes",
    icon: "check",
    keywords: "todo task checklist checkbox",
    run: (e) => e.chain().focus().toggleTaskList().run(),
  },
  {
    id: "quote",
    label: "Quote",
    hint: "Capture a quote or excerpt",
    icon: "chat",
    keywords: "quote blockquote",
    run: (e) => e.chain().focus().toggleBlockquote().run(),
  },
  {
    id: "divider",
    label: "Divider",
    hint: "Visual section break",
    icon: "sliders",
    keywords: "hr divider line rule separator",
    run: (e) => e.chain().focus().setHorizontalRule().run(),
  },
  {
    id: "code",
    label: "Code",
    hint: "Code block with language",
    icon: "terminal",
    keywords: "code snippet fenced pre",
    run: (e) => e.chain().focus().toggleCodeBlock().run(),
  },
  {
    id: "table",
    label: "Table",
    hint: "Editable rows and columns",
    icon: "board",
    keywords: "table grid spreadsheet",
    run: (e) => e.chain().focus().insertTable({ rows: 3, cols: 3, withHeaderRow: true }).run(),
  },
  {
    id: "callout-info",
    label: "Callout: Info",
    hint: "Blue note box",
    icon: "bell",
    keywords: "callout info note blue",
    run: (e) => insertCustomBlock(e, "calloutBlock", "info Key takeaway for the team."),
  },
  {
    id: "callout-good",
    label: "Callout: Good",
    hint: "Green positive note",
    icon: "check",
    keywords: "callout good success green positive",
    run: (e) => insertCustomBlock(e, "calloutBlock", "good Everything is on track."),
  },
  {
    id: "callout-warn",
    label: "Callout: Warning",
    hint: "Amber caution note",
    icon: "alert",
    keywords: "callout warn warning caution amber",
    run: (e) => insertCustomBlock(e, "calloutBlock", "warn Check these details before launch."),
  },
  {
    id: "chart",
    label: "Chart",
    hint: "Bar, line, area, pie or stat",
    icon: "signal",
    keywords: "chart graph bar line area pie stat metric",
    run: (e) => insertCustomBlock(e, "chartBlock", DEFAULT_CHART_SOURCE),
  },
  {
    id: "diagram",
    label: "Diagram",
    hint: "Mermaid flowchart or sequence",
    icon: "git",
    keywords: "diagram mermaid flowchart sequence chart",
    run: (e) => insertCustomBlock(e, "mermaidBlock", DEFAULT_MERMAID_SOURCE),
  },
];

const TURN_INTO_ITEMS = BLOCK_ITEMS.filter((b) =>
  ["text", "h1", "h2", "h3", "bullet", "ordered", "todo", "quote", "code"].includes(b.id),
);

function filterBlockItems(q: string): BlockMenuItem[] {
  const s = q.trim().toLowerCase();
  if (!s) return BLOCK_ITEMS;
  return BLOCK_ITEMS.filter(
    (it) => it.label.toLowerCase().includes(s) || it.hint.toLowerCase().includes(s) || it.keywords.includes(s),
  );
}

interface SlashState {
  /** Range of "/query" in the document to delete when picking; null when opened from "+". */
  range: { from: number; to: number } | null;
  query: string;
  top: number;
  left: number;
  selectedIndex: number;
  /** When opened via button, show a search input inside the menu. */
  withSearchInput?: boolean;
}

interface SelectionBarState {
  top: number;
  left: number;
}

interface BlockHandleInfo {
  pos: number;
  size: number;
  top: number;
  isEmptyParagraph: boolean;
}

function detectSlashInEditor(editor: Editor): { from: number; to: number; query: string } | null {
  const { selection } = editor.state;
  if (!selection.empty || !(selection instanceof TextSelection)) return null;
  const $from = selection.$from;
  if ($from.parent.type.spec.code) return null;
  const textBefore = $from.parent.textBetween(0, $from.parentOffset, undefined, "\ufffc");
  const m = /(?:^|\s)\/([a-z0-9 :_-]{0,30})$/i.exec(textBefore);
  if (!m) return null;
  const slashOffset = m[0].indexOf("/");
  const from = $from.pos - (m[0].length - slashOffset);
  return { from, to: $from.pos, query: m[1] };
}

function getTopLevelBlockAtPos(editor: Editor, pos: number): { pos: number; size: number; isEmptyParagraph: boolean } | null {
  const doc = editor.state.doc;
  if (pos < 0 || pos > doc.content.size) return null;
  const $pos = doc.resolve(Math.min(Math.max(pos, 1), Math.max(1, doc.content.size)));
  if ($pos.depth === 0) {
    // Atom node selected directly at depth 0
    const node = doc.nodeAt(pos);
    if (!node) return null;
    return { pos, size: node.nodeSize, isEmptyParagraph: node.type.name === "paragraph" && node.content.size === 0 };
  }
  const blockPos = $pos.before(1);
  const node = doc.nodeAt(blockPos);
  if (!node) return null;
  return {
    pos: blockPos,
    size: node.nodeSize,
    isEmptyParagraph: node.type.name === "paragraph" && node.content.size === 0,
  };
}

function moveTopLevelBlock(editor: Editor, fromPos: number, targetIndex: number): void {
  const { state, view } = editor;
  const { doc } = state;
  const blocks: { pos: number; size: number; node: ReturnType<typeof doc.child> }[] = [];
  let offset = 0;
  for (let i = 0; i < doc.childCount; i++) {
    const child = doc.child(i);
    blocks.push({ pos: offset, size: child.nodeSize, node: child });
    offset += child.nodeSize;
  }
  const fromIdx = blocks.findIndex((b) => b.pos === fromPos);
  if (fromIdx < 0) return;
  const clampedTarget = Math.max(0, Math.min(blocks.length, targetIndex));
  if (clampedTarget === fromIdx || clampedTarget === fromIdx + 1) return;

  const moving = blocks[fromIdx];
  const insertPosBeforeDelete = clampedTarget < blocks.length ? blocks[clampedTarget].pos : doc.content.size;
  const tr = state.tr;
  tr.delete(moving.pos, moving.pos + moving.size);
  const mappedInsert = tr.mapping.map(insertPosBeforeDelete);
  tr.insert(mappedInsert, moving.node);
  view.dispatch(tr.scrollIntoView());
}

function duplicateTopLevelBlock(editor: Editor, blockPos: number): void {
  const { state, view } = editor;
  const node = state.doc.nodeAt(blockPos);
  if (!node) return;
  const tr = state.tr.insert(blockPos + node.nodeSize, node.copy(node.content));
  view.dispatch(tr.scrollIntoView());
}

function deleteTopLevelBlock(editor: Editor, blockPos: number): void {
  const { state, view } = editor;
  const node = state.doc.nodeAt(blockPos);
  if (!node) return;
  const tr = state.tr.delete(blockPos, blockPos + node.nodeSize);
  if (tr.doc.childCount === 0) {
    tr.insert(0, state.schema.nodes.paragraph.create());
  }
  view.dispatch(tr);
}

function findTopLevelIndex(editor: Editor, blockPos: number): { index: number; total: number } {
  const { doc } = editor.state;
  let offset = 0;
  for (let i = 0; i < doc.childCount; i++) {
    if (offset === blockPos) return { index: i, total: doc.childCount };
    offset += doc.child(i).nodeSize;
  }
  return { index: -1, total: doc.childCount };
}

export const PageBlockEditor = forwardRef<
  PageBlockEditorHandle,
  {
    initialMarkdown: string;
    phone: boolean;
    onChange: (md: string) => void;
    onBlurSave: () => void;
  }
>(function PageBlockEditor({ initialMarkdown, phone, onChange, onBlurSave }, ref) {
  const wrapRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLDivElement>(null);
  const suppressUpdateRef = useRef(false);
  const baselineRef = useRef("");
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  const onBlurRef = useRef(onBlurSave);
  onBlurRef.current = onBlurSave;

  const [slash, setSlash] = useState<SlashState | null>(null);
  const [selBar, setSelBar] = useState<SelectionBarState | null>(null);
  const [turnOpen, setTurnOpen] = useState(false);
  const [linkOpen, setLinkOpen] = useState(false);
  const [linkUrl, setLinkUrl] = useState("");
  const [linkErr, setLinkErr] = useState("");
  const [inTable, setInTable] = useState(false);

  // Desktop hover gutter & drag-and-drop state
  const [hoveredBlock, setHoveredBlock] = useState<BlockHandleInfo | null>(null);
  const [blockMenu, setBlockMenu] = useState<{ pos: number; top: number; left: number; showTurn?: boolean } | null>(null);
  const [dragBlock, setDragBlock] = useState<{ pos: number; size: number } | null>(null);
  const [dropIndicator, setDropIndicator] = useState<{ top: number; targetIndex: number } | null>(null);

  // Phone focused block action button & keyboard viewport offset
  const [phoneBlockBtn, setPhoneBlockBtn] = useState<{ pos: number; top: number } | null>(null);
  const [kbdOffset, setKbdOffset] = useState(0);

  // Force re-render for active formatting marks on selection change
  const [, setTick] = useState(0);

  const extensions = useMemo(
    () =>
      createPageMarkdownExtensions({
        chartNode: InteractiveChartNode,
        mermaidNode: InteractiveMermaidNode,
        calloutNode: InteractiveCalloutNode,
        extra: [
          Placeholder.configure({
            placeholder: "Type / for blocks",
            includeChildren: false,
          }),
        ],
      }),
    [],
  );

  const initialContent = useMemo(() => parsePageMarkdown(initialMarkdown), [initialMarkdown]);

  const slashRef = useRef<SlashState | null>(null);
  slashRef.current = slash;

  const editorRef = useRef<Editor | null>(null);

  const runSlashItem = useCallback((item: BlockMenuItem) => {
    const ed = editorRef.current;
    const cur = slashRef.current;
    if (!ed) return;
    if (cur?.range) {
      ed.chain().focus().deleteRange(cur.range).run();
    }
    setSlash(null);
    item.run(ed);
  }, []);

  const syncFloatingUI = useCallback(
    (ed: Editor) => {
      setTick((n) => (n + 1) % 10_000);
      setInTable(ed.isActive("table"));

      const wrap = wrapRef.current;
      const wrapRect = wrap?.getBoundingClientRect();

      // 1. Slash menu detection
      const detected = detectSlashInEditor(ed);
      if (detected) {
        let top = 40;
        let left = 0;
        if (wrapRect) {
          try {
            const c = ed.view.coordsAtPos(detected.from);
            top = c.bottom - wrapRect.top + 6;
            left = Math.max(0, Math.min(c.left - wrapRect.left, Math.max(0, wrapRect.width - 270)));
          } catch {}
        }
        setSlash((prev) => ({
          range: { from: detected.from, to: detected.to },
          query: detected.query,
          top,
          left,
          selectedIndex: prev && prev.query === detected.query ? prev.selectedIndex : 0,
        }));
        setSelBar(null);
        return;
      } else if (slashRef.current && slashRef.current.range !== null) {
        setSlash(null);
      }

      // 2. Phone focused block button at the end of the focused block
      if (phone && wrapRect) {
        const { selection } = ed.state;
        const info = getTopLevelBlockAtPos(ed, selection.from);
        if (info) {
          try {
            const dom = ed.view.nodeDOM(info.pos) as HTMLElement | null;
            if (dom && typeof dom.getBoundingClientRect === "function") {
              const r = dom.getBoundingClientRect();
              setPhoneBlockBtn({ pos: info.pos, top: r.top - wrapRect.top });
            }
          } catch {}
        } else {
          setPhoneBlockBtn(null);
        }
      }

      // 3. Desktop floating selection toolbar
      if (phone) {
        setSelBar(null);
        return;
      }
      const { selection } = ed.state;
      if (selection.empty || selection instanceof NodeSelection || ed.isActive("codeBlock") || !wrapRect) {
        setSelBar(null);
        setTurnOpen(false);
        if (selection.empty) setLinkOpen(false);
        return;
      }
      try {
        const start = ed.view.coordsAtPos(selection.from);
        const end = ed.view.coordsAtPos(selection.to);
        const midX = (start.left + end.right) / 2 - wrapRect.left;
        const top = start.top - wrapRect.top - 48;
        const left = Math.max(130, Math.min(midX, Math.max(130, wrapRect.width - 130)));
        setSelBar({ top, left });
      } catch {
        setSelBar(null);
      }
    },
    [phone],
  );

  const editor = useEditor({
    extensions,
    content: initialContent,
    editorProps: {
      attributes: {
        class: "pg-prosemirror",
        "aria-label": "Page content",
      },
      handleKeyDown: (_view, event) => {
        const cur = slashRef.current;
        if (cur && !cur.withSearchInput) {
          const items = filterBlockItems(cur.query);
          if (event.key === "ArrowDown") {
            event.preventDefault();
            if (items.length > 0) {
              setSlash((s) => (s ? { ...s, selectedIndex: (s.selectedIndex + 1) % items.length } : s));
            }
            return true;
          }
          if (event.key === "ArrowUp") {
            event.preventDefault();
            if (items.length > 0) {
              setSlash((s) => (s ? { ...s, selectedIndex: (s.selectedIndex - 1 + items.length) % items.length } : s));
            }
            return true;
          }
          if (event.key === "Enter") {
            if (items.length > 0) {
              event.preventDefault();
              runSlashItem(items[Math.min(cur.selectedIndex, items.length - 1)]);
              return true;
            }
            setSlash(null);
            return false;
          }
          if (event.key === "Escape") {
            event.preventDefault();
            setSlash(null);
            return true;
          }
        }
        return false;
      },
    },
    onCreate: ({ editor: ed }) => {
      editorRef.current = ed;
      baselineRef.current = serializePageMarkdown(ed.getJSON());
    },
    onUpdate: ({ editor: ed }) => {
      syncFloatingUI(ed);
      if (suppressUpdateRef.current) return;
      onChangeRef.current(serializePageMarkdown(ed.getJSON()));
    },
    onSelectionUpdate: ({ editor: ed }) => {
      syncFloatingUI(ed);
    },
    onBlur: ({ event }) => {
      const next = (event as FocusEvent | null)?.relatedTarget as HTMLElement | null;
      if (next && wrapRef.current?.contains(next)) return;
      onBlurRef.current();
    },
  });

  useEffect(() => {
    editorRef.current = editor;
  }, [editor]);

  // Track visualViewport on phone so the bottom editor bar sits right above the on-screen keyboard.
  useEffect(() => {
    if (!phone || typeof window === "undefined" || !window.visualViewport) return;
    const vv = window.visualViewport;
    const update = () => {
      const offset = Math.max(0, window.innerHeight - vv.height - vv.offsetTop);
      setKbdOffset(offset);
    };
    update();
    vv.addEventListener("resize", update);
    vv.addEventListener("scroll", update);
    return () => {
      vv.removeEventListener("resize", update);
      vv.removeEventListener("scroll", update);
    };
  }, [phone]);

  // Close popovers on Escape or outside click
  useEffect(() => {
    if (!slash && !blockMenu && !turnOpen && !linkOpen) return;
    const onDoc = (e: MouseEvent) => {
      const t = e.target as HTMLElement | null;
      if (!t?.closest(".pg-slash-menu, .pg-block-menu, .pg-sel-bar, .pg-gutter, .pg-phone-toolbar, .pg-phone-block-btn")) {
        setSlash(null);
        setBlockMenu(null);
        setTurnOpen(false);
        setLinkOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setSlash(null);
        setBlockMenu(null);
        setTurnOpen(false);
        setLinkOpen(false);
      }
    };
    document.addEventListener("mousedown", onDoc);
    window.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDoc);
      window.removeEventListener("keydown", onKey);
    };
  }, [slash, blockMenu, turnOpen, linkOpen]);

  useImperativeHandle(
    ref,
    () => ({
      getMarkdown: () => (editor ? serializePageMarkdown(editor.getJSON()) : initialMarkdown),
      getBaselineMarkdown: () => baselineRef.current,
      setMarkdown: (md: string) => {
        if (!editor) return;
        suppressUpdateRef.current = true;
        try {
          editor.commands.setContent(parsePageMarkdown(md), { emitUpdate: false });
          baselineRef.current = serializePageMarkdown(editor.getJSON());
        } finally {
          suppressUpdateRef.current = false;
        }
      },
      focusStart: () => {
        editor?.commands.focus("start");
      },
    }),
    [editor, initialMarkdown],
  );

  // Desktop hover gutter tracking
  const handleCanvasMouseMove = (e: React.MouseEvent<HTMLDivElement>) => {
    if (phone || !editor || dragBlock) return;
    const target = e.target as HTMLElement | null;
    if (target?.closest(".pg-gutter, .pg-block-menu, .pg-slash-menu, .pg-sel-bar")) return;
    const pm = canvasRef.current?.querySelector(".ProseMirror") as HTMLElement | null;
    const wrap = wrapRef.current;
    if (!pm || !wrap) return;
    const wrapRect = wrap.getBoundingClientRect();
    const y = e.clientY;

    // Match hovered direct child of .ProseMirror by vertical range
    let matchedEl: HTMLElement | null = null;
    for (const child of Array.from(pm.children) as HTMLElement[]) {
      const r = child.getBoundingClientRect();
      if (y >= r.top - 6 && y <= r.bottom + 6) {
        matchedEl = child;
        break;
      }
    }
    if (!matchedEl) return;
    try {
      const pos = editor.view.posAtDOM(matchedEl, 0);
      const info = getTopLevelBlockAtPos(editor, pos);
      if (!info) return;
      const r = matchedEl.getBoundingClientRect();
      setHoveredBlock((prev) =>
        prev && prev.pos === info.pos && Math.abs(prev.top - (r.top - wrapRect.top)) < 2
          ? prev
          : { ...info, top: r.top - wrapRect.top },
      );
    } catch {}
  };

  const handleGutterAdd = () => {
    if (!editor || !hoveredBlock) return;
    const wrap = wrapRef.current;
    const wrapRect = wrap?.getBoundingClientRect();
    if (hoveredBlock.isEmptyParagraph) {
      editor.chain().focus().setTextSelection(hoveredBlock.pos + 1).run();
    } else {
      const insertAt = hoveredBlock.pos + hoveredBlock.size;
      editor
        .chain()
        .focus()
        .insertContentAt(insertAt, { type: "paragraph" })
        .setTextSelection(insertAt + 1)
        .run();
    }
    const top = hoveredBlock.top + (hoveredBlock.isEmptyParagraph ? 30 : 40);
    const left = wrapRect ? Math.min(20, wrapRect.width - 270) : 0;
    setSlash({ range: null, query: "", top, left, selectedIndex: 0, withSearchInput: true });
    setBlockMenu(null);
  };

  const handleBlockDragStart = (e: RDE<HTMLButtonElement>) => {
    if (!hoveredBlock) return;
    setDragBlock({ pos: hoveredBlock.pos, size: hoveredBlock.size });
    setBlockMenu(null);
    e.dataTransfer.effectAllowed = "move";
    e.dataTransfer.setData("text/plain", String(hoveredBlock.pos));
  };

  const handleCanvasDragOver = (e: RDE<HTMLDivElement>) => {
    if (!dragBlock || !canvasRef.current || !wrapRef.current) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = "move";
    const pm = canvasRef.current.querySelector(".ProseMirror") as HTMLElement | null;
    if (!pm) return;
    const wrapRect = wrapRef.current.getBoundingClientRect();
    const children = Array.from(pm.children) as HTMLElement[];
    if (children.length === 0) return;

    let bestIndex = children.length;
    let bestTop = children[children.length - 1].getBoundingClientRect().bottom - wrapRect.top + 4;
    for (let i = 0; i < children.length; i++) {
      const r = children[i].getBoundingClientRect();
      const mid = r.top + r.height / 2;
      if (e.clientY < mid) {
        bestIndex = i;
        bestTop = r.top - wrapRect.top - 4;
        break;
      }
    }
    setDropIndicator({ top: bestTop, targetIndex: bestIndex });
  };

  const handleCanvasDrop = (e: RDE<HTMLDivElement>) => {
    if (!dragBlock || !editor || !dropIndicator) {
      setDragBlock(null);
      setDropIndicator(null);
      return;
    }
    e.preventDefault();
    moveTopLevelBlock(editor, dragBlock.pos, dropIndicator.targetIndex);
    setDragBlock(null);
    setDropIndicator(null);
  };

  const handleDragEnd = () => {
    setDragBlock(null);
    setDropIndicator(null);
  };

  const openLinkEditor = () => {
    if (!editor) return;
    const existing = String(editor.getAttributes("link").href ?? "");
    setLinkUrl(existing);
    setLinkErr("");
    setLinkOpen(true);
    setTurnOpen(false);
  };

  const applyLink = () => {
    if (!editor) return;
    const val = linkUrl.trim();
    if (!val) {
      editor.chain().focus().unsetLink().run();
      setLinkOpen(false);
      setLinkErr("");
      return;
    }
    const href = /^https?:\/\/|^mailto:|^\//i.test(val) ? val : `https://${val}`;
    if (!isSafeLinkHref(href)) {
      setLinkErr("Use an http, https, mailto or relative link.");
      return;
    }
    editor.chain().focus().extendMarkRange("link").setLink({ href }).run();
    setLinkOpen(false);
    setLinkErr("");
  };

  const openBlockActions = (pos: number, top: number, left: number) => {
    setSlash(null);
    setBlockMenu((cur) => (cur && cur.pos === pos ? null : { pos, top, left }));
  };

  const slashItems = useMemo(() => (slash ? filterBlockItems(slash.query) : []), [slash]);

  const openPhoneBlockPicker = () => {
    setBlockMenu(null);
    setLinkOpen(false);
    setSlash((cur) =>
      cur ? null : { range: null, query: "", top: 0, left: 0, selectedIndex: 0, withSearchInput: true },
    );
  };

  const blockPosInfo = editor && blockMenu ? findTopLevelIndex(editor, blockMenu.pos) : null;

  return (
    <div
      ref={wrapRef}
      className={"pg-editor-wrap" + (phone ? " is-phone" : "")}
      onMouseLeave={() => {
        if (!blockMenu) setHoveredBlock(null);
      }}
    >
      {/* Table row/column controls when cursor is inside a table */}
      {editor && inTable && (
        <div className="pg-table-bar" role="toolbar" aria-label="Table controls">
          <button type="button" className="btn sm soft" onMouseDown={(e) => e.preventDefault()} onClick={() => editor.chain().focus().addRowBefore().run()}>
            + Row above
          </button>
          <button type="button" className="btn sm soft" onMouseDown={(e) => e.preventDefault()} onClick={() => editor.chain().focus().addRowAfter().run()}>
            + Row below
          </button>
          <button type="button" className="btn sm soft" onMouseDown={(e) => e.preventDefault()} onClick={() => editor.chain().focus().deleteRow().run()}>
            Remove row
          </button>
          <button type="button" className="btn sm soft" onMouseDown={(e) => e.preventDefault()} onClick={() => editor.chain().focus().addColumnBefore().run()}>
            + Col left
          </button>
          <button type="button" className="btn sm soft" onMouseDown={(e) => e.preventDefault()} onClick={() => editor.chain().focus().addColumnAfter().run()}>
            + Col right
          </button>
          <button type="button" className="btn sm soft" onMouseDown={(e) => e.preventDefault()} onClick={() => editor.chain().focus().deleteColumn().run()}>
            Remove col
          </button>
          <button type="button" className="btn sm ghost danger" onMouseDown={(e) => e.preventDefault()} onClick={() => editor.chain().focus().deleteTable().run()}>
            Delete table
          </button>
        </div>
      )}

      {/* Desktop left-gutter + and drag handle */}
      {!phone && hoveredBlock && (
        <div className="pg-gutter" style={{ top: hoveredBlock.top }}>
          <button
            type="button"
            className="pg-gutter-btn"
            aria-label="Add block below"
            title="Add block"
            onMouseDown={(e) => e.preventDefault()}
            onClick={handleGutterAdd}
          >
            <Icon n="plus" size="sm" />
          </button>
          <button
            type="button"
            className="pg-gutter-btn pg-drag-handle"
            draggable
            aria-label="Drag to move or open block menu"
            title="Drag to move, click for options"
            onDragStart={handleBlockDragStart}
            onDragEnd={handleDragEnd}
            onClick={() => openBlockActions(hoveredBlock.pos, hoveredBlock.top + 32, 0)}
          >
            <svg width="14" height="14" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
              <circle cx="5.5" cy="3.5" r="1.3" />
              <circle cx="10.5" cy="3.5" r="1.3" />
              <circle cx="5.5" cy="8" r="1.3" />
              <circle cx="10.5" cy="8" r="1.3" />
              <circle cx="5.5" cy="12.5" r="1.3" />
              <circle cx="10.5" cy="12.5" r="1.3" />
            </svg>
          </button>
        </div>
      )}

      {/* Phone block menu button at the end of the focused block */}
      {phone && phoneBlockBtn && (
        <button
          type="button"
          className="pg-phone-block-btn"
          style={{ top: Math.max(0, phoneBlockBtn.top) }}
          aria-label="Block options"
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => openBlockActions(phoneBlockBtn.pos, Math.max(40, phoneBlockBtn.top + 42), 0)}
        >
          <Icon n="more" size="sm" />
        </button>
      )}

      {/* Drop indicator line while dragging a block */}
      {dropIndicator && <div className="pg-drop-line" style={{ top: dropIndicator.top }} />}

      {/* Main editor canvas */}
      <div
        ref={canvasRef}
        className="pg-editor-canvas"
        onMouseMove={handleCanvasMouseMove}
        onDragOver={handleCanvasDragOver}
        onDrop={handleCanvasDrop}
      >
        <EditorContent editor={editor} />
      </div>

      {/* Desktop floating selection toolbar */}
      {!phone && editor && selBar && (
        <div
          className="pg-sel-bar"
          role="toolbar"
          aria-label="Text formatting"
          style={{ top: selBar.top, left: selBar.left }}
          onMouseDown={(e) => {
            if (!(e.target as HTMLElement).closest("input")) e.preventDefault();
          }}
        >
          {linkOpen ? (
            <div className="pg-link-bar">
              <input
                type="url"
                className="input sm pg-link-input"
                value={linkUrl}
                onChange={(e) => setLinkUrl(e.target.value)}
                placeholder="https://example.com"
                aria-label="Link URL"
                autoFocus
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    applyLink();
                  } else if (e.key === "Escape") {
                    e.preventDefault();
                    setLinkOpen(false);
                  }
                }}
              />
              <button type="button" className="btn sm primary" onClick={applyLink}>
                Apply
              </button>
              {editor.isActive("link") && (
                <button
                  type="button"
                  className="btn sm ghost danger"
                  onClick={() => {
                    editor.chain().focus().unsetLink().run();
                    setLinkOpen(false);
                  }}
                >
                  Remove
                </button>
              )}
              {linkErr && <span className="pg-link-err">{linkErr}</span>}
            </div>
          ) : (
            <>
              <div className="pg-sel-turn-wrap">
                <button
                  type="button"
                  className={"pg-sel-btn pg-sel-turn" + (turnOpen ? " on" : "")}
                  aria-haspopup="menu"
                  aria-expanded={turnOpen}
                  onClick={() => setTurnOpen((v) => !v)}
                >
                  <span>Turn into</span>
                  <Icon n="down" size="sm" />
                </button>
                {turnOpen && (
                  <div className="pg-dropdown pg-turn-menu" role="menu">
                    {TURN_INTO_ITEMS.map((it) => (
                      <button
                        key={it.id}
                        type="button"
                        role="menuitem"
                        className="row-menu-item"
                        onClick={() => {
                          setTurnOpen(false);
                          it.run(editor);
                        }}
                      >
                        <Icon n={it.icon} size="sm" />
                        <span>{it.label}</span>
                      </button>
                    ))}
                  </div>
                )}
              </div>
              <button
                type="button"
                className={"pg-sel-btn" + (editor.isActive("bold") ? " on" : "")}
                aria-label="Bold"
                aria-pressed={editor.isActive("bold")}
                title="Bold"
                onClick={() => editor.chain().focus().toggleBold().run()}
              >
                <b>B</b>
              </button>
              <button
                type="button"
                className={"pg-sel-btn" + (editor.isActive("italic") ? " on" : "")}
                aria-label="Italic"
                aria-pressed={editor.isActive("italic")}
                title="Italic"
                onClick={() => editor.chain().focus().toggleItalic().run()}
              >
                <i>I</i>
              </button>
              <button
                type="button"
                className={"pg-sel-btn" + (editor.isActive("strike") ? " on" : "")}
                aria-label="Strikethrough"
                aria-pressed={editor.isActive("strike")}
                title="Strikethrough"
                onClick={() => editor.chain().focus().toggleStrike().run()}
              >
                <s>S</s>
              </button>
              <button
                type="button"
                className={"pg-sel-btn mono" + (editor.isActive("code") ? " on" : "")}
                aria-label="Inline code"
                aria-pressed={editor.isActive("code")}
                title="Inline code"
                onClick={() => editor.chain().focus().toggleCode().run()}
              >
                {"</>"}
              </button>
              <button
                type="button"
                className={"pg-sel-btn" + (editor.isActive("link") ? " on" : "")}
                aria-label="Link"
                aria-pressed={editor.isActive("link")}
                title="Link"
                onClick={openLinkEditor}
              >
                <Icon n="link" size="sm" />
              </button>
            </>
          )}
        </div>
      )}

      {/* Block actions menu (desktop drag handle click or phone block button) */}
      {editor && blockMenu && (
        <div
          className={"pg-block-menu" + (phone ? " phone" : "")}
          role="menu"
          aria-label="Block actions"
          style={phone ? undefined : { top: blockMenu.top, left: blockMenu.left }}
        >
          <button
            type="button"
            role="menuitem"
            className="row-menu-item"
            disabled={!blockPosInfo || blockPosInfo.index <= 0}
            onClick={() => {
              if (blockPosInfo && blockPosInfo.index > 0) {
                moveTopLevelBlock(editor, blockMenu.pos, blockPosInfo.index - 1);
              }
              setBlockMenu(null);
            }}
          >
            <Icon n="left" size="sm" style={{ transform: "rotate(90deg)" }} />
            Move up
          </button>
          <button
            type="button"
            role="menuitem"
            className="row-menu-item"
            disabled={!blockPosInfo || blockPosInfo.index < 0 || blockPosInfo.index >= blockPosInfo.total - 1}
            onClick={() => {
              if (blockPosInfo && blockPosInfo.index >= 0) {
                moveTopLevelBlock(editor, blockMenu.pos, blockPosInfo.index + 2);
              }
              setBlockMenu(null);
            }}
          >
            <Icon n="right" size="sm" style={{ transform: "rotate(90deg)" }} />
            Move down
          </button>
          <button
            type="button"
            role="menuitem"
            className="row-menu-item"
            onClick={() => {
              duplicateTopLevelBlock(editor, blockMenu.pos);
              setBlockMenu(null);
            }}
          >
            <Icon n="layers" size="sm" />
            Duplicate
          </button>
          <button
            type="button"
            role="menuitem"
            className="row-menu-item"
            onClick={() => setBlockMenu((m) => (m ? { ...m, showTurn: !m.showTurn } : null))}
          >
            <Icon n="refresh" size="sm" />
            Turn into
          </button>
          {blockMenu.showTurn && (
            <div className="pg-block-submenu">
              {TURN_INTO_ITEMS.map((it) => (
                <button
                  key={it.id}
                  type="button"
                  role="menuitem"
                  className="row-menu-item"
                  onClick={() => {
                    editor.chain().focus().setTextSelection(Math.min(blockMenu.pos + 1, editor.state.doc.content.size)).run();
                    it.run(editor);
                    setBlockMenu(null);
                  }}
                >
                  <Icon n={it.icon} size="sm" />
                  {it.label}
                </button>
              ))}
            </div>
          )}
          <button
            type="button"
            role="menuitem"
            className="row-menu-item danger"
            onClick={() => {
              deleteTopLevelBlock(editor, blockMenu.pos);
              setBlockMenu(null);
            }}
          >
            <Icon n="trash" size="sm" />
            Delete block
          </button>
        </div>
      )}

      {/* Slash / block picker menu (floating on desktop; sheet above keyboard toolbar on phone) */}
      {slash && (
        <div
          className={"pg-slash-menu" + (phone ? " phone" : "")}
          role="listbox"
          aria-label="Insert block"
          style={phone ? { bottom: `${58 + kbdOffset}px` } : { top: slash.top, left: slash.left }}
          onMouseDown={(e) => {
            if (!(e.target as HTMLElement).closest("input")) e.preventDefault();
          }}
        >
          {slash.withSearchInput && (
            <div className="pg-slash-search">
              <Icon n="search" size="sm" />
              <input
                value={slash.query}
                onChange={(e) => setSlash((s) => (s ? { ...s, query: e.target.value, selectedIndex: 0 } : s))}
                placeholder="Search blocks"
                aria-label="Search blocks"
                autoFocus
                onKeyDown={(e) => {
                  if (e.key === "ArrowDown") {
                    e.preventDefault();
                    if (slashItems.length) setSlash((s) => (s ? { ...s, selectedIndex: (s.selectedIndex + 1) % slashItems.length } : s));
                  } else if (e.key === "ArrowUp") {
                    e.preventDefault();
                    if (slashItems.length) setSlash((s) => (s ? { ...s, selectedIndex: (s.selectedIndex - 1 + slashItems.length) % slashItems.length } : s));
                  } else if (e.key === "Enter" && slashItems.length) {
                    e.preventDefault();
                    runSlashItem(slashItems[Math.min(slash.selectedIndex, slashItems.length - 1)]);
                  } else if (e.key === "Escape") {
                    e.preventDefault();
                    setSlash(null);
                  }
                }}
              />
            </div>
          )}
          <div className="pg-slash-list">
            {slashItems.length === 0 ? (
              <div className="small muted" style={{ padding: "10px 12px" }}>
                No matching blocks
              </div>
            ) : (
              slashItems.map((it, idx) => {
                const on = idx === Math.min(slash.selectedIndex, slashItems.length - 1);
                return (
                  <button
                    key={it.id}
                    type="button"
                    role="option"
                    aria-selected={on}
                    className={"pg-slash-item" + (on ? " on" : "")}
                    onMouseEnter={() => setSlash((s) => (s ? { ...s, selectedIndex: idx } : s))}
                    onClick={() => runSlashItem(it)}
                  >
                    <span className="pg-slash-ic">
                      <Icon n={it.icon} size="sm" />
                    </span>
                    <span className="pg-slash-text">
                      <b>{it.label}</b>
                      <span>{it.hint}</span>
                    </span>
                  </button>
                );
              })
            )}
          </div>
        </div>
      )}

      {/* Phone formatting and block toolbar above the keyboard */}
      {phone && editor && (
        <div
          className="pg-phone-toolbar"
          role="toolbar"
          aria-label="Editor toolbar"
          style={{ bottom: `${kbdOffset}px` }}
          onMouseDown={(e) => {
            if (!(e.target as HTMLElement).closest("input")) e.preventDefault();
          }}
        >
          {linkOpen ? (
            <div className="pg-link-bar phone">
              <input
                type="url"
                className="input sm pg-link-input"
                value={linkUrl}
                onChange={(e) => setLinkUrl(e.target.value)}
                placeholder="https://example.com"
                aria-label="Link URL"
                autoFocus
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    applyLink();
                  } else if (e.key === "Escape") {
                    e.preventDefault();
                    setLinkOpen(false);
                  }
                }}
              />
              <button type="button" className="btn sm primary" onClick={applyLink}>
                Apply
              </button>
              <button type="button" className="btn sm ghost" onClick={() => setLinkOpen(false)}>
                Cancel
              </button>
            </div>
          ) : (
            <div className="pg-phone-toolbar-row">
              <button
                type="button"
                className={"pg-pt-btn primary" + (slash ? " on" : "")}
                aria-label="Insert block"
                aria-expanded={!!slash}
                onClick={openPhoneBlockPicker}
              >
                <Icon n="plus" size="sm" />
                <span>Blocks</span>
              </button>
              <button
                type="button"
                className={"pg-pt-btn" + (editor.isActive("bold") ? " on" : "")}
                aria-label="Bold"
                aria-pressed={editor.isActive("bold")}
                onClick={() => editor.chain().focus().toggleBold().run()}
              >
                <b>B</b>
              </button>
              <button
                type="button"
                className={"pg-pt-btn" + (editor.isActive("italic") ? " on" : "")}
                aria-label="Italic"
                aria-pressed={editor.isActive("italic")}
                onClick={() => editor.chain().focus().toggleItalic().run()}
              >
                <i>I</i>
              </button>
              <button
                type="button"
                className={"pg-pt-btn" + (editor.isActive("strike") ? " on" : "")}
                aria-label="Strikethrough"
                aria-pressed={editor.isActive("strike")}
                onClick={() => editor.chain().focus().toggleStrike().run()}
              >
                <s>S</s>
              </button>
              <button
                type="button"
                className={"pg-pt-btn mono" + (editor.isActive("code") ? " on" : "")}
                aria-label="Inline code"
                aria-pressed={editor.isActive("code")}
                onClick={() => editor.chain().focus().toggleCode().run()}
              >
                {"</>"}
              </button>
              <button
                type="button"
                className={"pg-pt-btn" + (editor.isActive("link") ? " on" : "")}
                aria-label="Link"
                aria-pressed={editor.isActive("link")}
                onClick={openLinkEditor}
              >
                <Icon n="link" size="sm" />
              </button>
              <button
                type="button"
                className={"pg-pt-btn" + (editor.isActive("heading", { level: 2 }) ? " on" : "")}
                aria-label="Heading 2"
                aria-pressed={editor.isActive("heading", { level: 2 })}
                onClick={() => editor.chain().focus().toggleHeading({ level: 2 }).run()}
              >
                H2
              </button>
              <button
                type="button"
                className={"pg-pt-btn" + (editor.isActive("bulletList") ? " on" : "")}
                aria-label="Bulleted list"
                aria-pressed={editor.isActive("bulletList")}
                onClick={() => editor.chain().focus().toggleBulletList().run()}
              >
                <Icon n="list" size="sm" />
              </button>
              <button
                type="button"
                className={"pg-pt-btn" + (editor.isActive("taskList") ? " on" : "")}
                aria-label="To-do list"
                aria-pressed={editor.isActive("taskList")}
                onClick={() => editor.chain().focus().toggleTaskList().run()}
              >
                <Icon n="check" size="sm" />
              </button>
              <button
                type="button"
                className="pg-pt-btn"
                aria-label="Undo"
                disabled={!editor.can().undo()}
                onClick={() => editor.chain().focus().undo().run()}
              >
                <Icon n="undo" size="sm" />
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
});
