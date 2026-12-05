// CodeMirror composer (option A prototype): plain-text markdown doc with a
// real maintained parser doing the highlighting — no hand-rolled regex, no
// overlay, no drift. The doc IS the markdown string, so send()/queue/cmds
// keep working on text exactly like before.
import { EditorState } from "@codemirror/state";
import {
  Decoration,
  DecorationSet,
  EditorView,
  MatchDecorator,
  ViewPlugin,
  ViewUpdate,
  drawSelection,
  keymap as cmKeymap,
  placeholder as cmPlaceholder,
  type KeyBinding,
} from "@codemirror/view";
import { history, historyKeymap, defaultKeymap } from "@codemirror/commands";
import { markdown } from "@codemirror/lang-markdown";
import { HighlightStyle, syntaxHighlighting } from "@codemirror/language";
import { tags } from "@lezer/highlight";

let view: EditorView | null = null;

const appHighlight = HighlightStyle.define([
  { tag: tags.heading, fontWeight: "700" },
  { tag: tags.strong, fontWeight: "700" },
  { tag: tags.emphasis, fontStyle: "italic" },
  { tag: tags.strikethrough, textDecoration: "line-through" },
  {
    tag: tags.monospace,
    fontFamily: "var(--mono, ui-monospace, monospace)",
    backgroundColor: "rgba(255,255,255,0.09)",
    borderRadius: "4px",
  },
  { tag: tags.link, color: "#9ecbff" },
  { tag: tags.url, color: "#9ecbff", textDecoration: "underline" },
  { tag: tags.quote, color: "var(--dim)" },
  { tag: tags.meta, color: "var(--dim)" },
]);

// Bare https:// URLs are plain text to the markdown parser (no GFM
// autolink pass), so paint them ourselves: blue + underline while typing.
const bareUrlMatcher = new MatchDecorator({
  regexp: /https?:\/\/[^\s<>\]"'`]*[^\s<>\]"'`,.;:!?)]/g,
  decoration: Decoration.mark({
    class: "cm-live-link",
    attributes: { title: "⌘/Ctrl-click to open" },
  }),
});

const liveLinks = ViewPlugin.fromClass(
  class {
    decorations: DecorationSet;
    constructor(view: EditorView) {
      this.decorations = bareUrlMatcher.createDeco(view);
    }
    update(u: ViewUpdate) {
      this.decorations = bareUrlMatcher.updateDeco(u, this.decorations);
    }
  },
  { decorations: (v) => v.decorations }
);

async function openExternal(url: string): Promise<void> {
  try {
    const { openUrl } = await import("@tauri-apps/plugin-opener");
    await openUrl(url);
    return;
  } catch {
    /* opener missing or refused: fall through to window.open */
  }
  try {
    window.open(url, "_blank", "noopener");
  } catch {
    /* ignore */
  }
}

// Shift-Enter is the composer newline (Enter sends). Inside a list item
// it continues the list: next number / same bullet / fresh checkbox.
// On an empty item it exits the list by clearing the marker.
const listContinue: KeyBinding = {
  key: "Shift-Enter",
  run: (v) => {
    const sel = v.state.selection.main;
    if (!sel.empty) return false;
    const line = v.state.doc.lineAt(sel.head);
    const m = line.text.match(/^(\s*)([-*+]|\d+[.)])(\s+)(.*)$/);
    if (!m) return false;
    const [, indent, marker, gap, rest] = m;
    const markerEnd = line.from + indent.length + marker.length;
    if (rest.trim() === "" && sel.head >= markerEnd) {
      v.dispatch({
        changes: { from: line.from, to: line.to, insert: indent },
        selection: { anchor: line.from + indent.length },
      });
      return true;
    }
    let next = marker;
    const box = rest.match(/^\[([ xX])\]\s+/);
    if (box) {
      next = `${marker} [ ]`;
    } else {
      const num = marker.match(/^(\d+)([.)])$/);
      if (num) next = `${parseInt(num[1], 10) + 1}${num[2]}`;
    }
    const insert = `\n${indent}${next}${box ? " " : gap}`;
    v.dispatch({
      changes: { from: sel.head, to: sel.head, insert },
      selection: { anchor: sel.head + insert.length },
    });
    return true;
  },
};

const appTheme = EditorView.theme({
  "&": { backgroundColor: "transparent" },
  ".cm-content": {
    fontFamily: "var(--sans)",
    fontSize: "14.5px",
    lineHeight: "22px",
    padding: "4px",
    caretColor: "var(--text)",
  },
  ".cm-cursor": { borderLeftColor: "var(--text)" },
  "&.cm-focused": { outline: "none" },
  ".cm-placeholder": { color: "#afafaf" },
  ".cm-selectionBackground": { backgroundColor: "rgba(122,162,247,0.35)" },
  "&.cm-focused .cm-selectionBackground": {
    backgroundColor: "rgba(122,162,247,0.35)",
  },
  ".cm-live-link": {
    color: "#9ecbff",
    textDecoration: "underline",
    textUnderlineOffset: "2px",
  },
});

export interface ComposerHooks {
  onChange: () => void;
  onPaste: (files: FileList) => void;
  onDropFiles: (files: FileList) => void;
}

export function mountComposer(
  box: HTMLElement,
  extraKeys: KeyBinding[],
  hooks: ComposerHooks
): void {
  const start = EditorState.create({
    doc: "",
    extensions: [
      EditorView.lineWrapping,
      history(),
      drawSelection(),
      cmPlaceholder("Ask anything — type / for commands"),
      markdown(),
      syntaxHighlighting(appHighlight),
      liveLinks,
      appTheme,
      cmKeymap.of([listContinue, ...extraKeys, ...defaultKeymap, ...historyKeymap]),
      EditorView.updateListener.of((u) => {
        if (u.docChanged) {
          try {
            hooks.onChange();
          } catch {
            /* cosmetic */
          }
        }
      }),
      EditorView.domEventHandlers({
        click(e) {
          const t = (e.target as HTMLElement).closest?.(".cm-live-link");
          if (t && (e.metaKey || e.ctrlKey)) {
            const url = t.textContent ?? "";
            if (/^https?:\/\//.test(url)) {
              e.preventDefault();
              void openExternal(url);
              return true;
            }
          }
          return false;
        },
        paste(e) {
          const files = (e as ClipboardEvent).clipboardData?.files;
          if (files?.length) {
            try {
              hooks.onPaste(files);
            } catch {
              /* ignore */
            }
            return true; // handled: don't insert file names as text
          }
          return false;
        },
        // Files must be caught HERE at the editor: the #composer-level
        // drop listener runs at bubble phase (too late — CM's own drop
        // already inserted the file bytes as text). stopPropagation keeps
        // it from reaching #composer so files aren't added twice.
        drop(e) {
          const files = (e as DragEvent).dataTransfer?.files;
          if (files?.length) {
            e.stopPropagation();
            try {
              hooks.onDropFiles(files);
            } catch {
              /* ignore */
            }
            return true;
          }
          return false;
        },
      }),
    ],
  });
  view = new EditorView({ state: start, parent: box });
}

export function composerReady(): boolean {
  return view != null;
}

export function composerText(): string {
  try {
    return view?.state.doc.toString() ?? "";
  } catch {
    return "";
  }
}

export function setComposerText(s: string): void {
  if (!view) return;
  try {
    view.dispatch({
      changes: { from: 0, to: view.state.doc.length, insert: s },
      selection: { anchor: s.length },
    });
    view.requestMeasure();
  } catch {
    /* ignore */
  }
}

export function composerCursor(): number {
  try {
    return view?.state.selection.main.head ?? 0;
  } catch {
    return 0;
  }
}

export function composerFocus(): void {
  try {
    view?.focus();
  } catch {
    /* ignore */
  }
}
