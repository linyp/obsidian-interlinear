import { EditorState, StateEffect, StateField } from "@codemirror/state";
import { Decoration, DecorationSet, EditorView, WidgetType } from "@codemirror/view";
import { SOURCE_CLASS, TRANSLATION_CLASS } from "../render/postProcessor";
import type { SourceBlock } from "./blocks";

export type TranslatedBlock = SourceBlock & { translation: string };
export const showBlocks = StateEffect.define<TranslatedBlock[]>();
const source = Decoration.mark({ class: SOURCE_CLASS });

class Translation extends WidgetType {
  constructor(readonly text: string) { super(); }
  eq(other: Translation): boolean { return this.text === other.text; }
  ignoreEvent(): boolean { return false; }
  toDOM(view: EditorView): HTMLElement {
    const span = view.dom.ownerDocument.createElement("span");
    span.className = TRANSLATION_CLASS;
    span.textContent = this.text;
    return span;
  }
}

export function selected(state: EditorState, block: SourceBlock): boolean {
  return state.selection.ranges.some(r => r.from <= block.to && r.to >= block.from);
}

interface Preview {
  blocks: TranslatedBlock[];
  decorations: DecorationSet;
}

// Keep the source in CodeMirror. A replacement starting at ** or _ can be
// swallowed by Live Preview's own delimiter replacements. Place the translation
// after the source instead, as in reading view, outside Markdown formatting.
export const previewField = StateField.define<Preview>({
  create: () => ({ blocks: [], decorations: Decoration.none }),
  update(value, tr) {
    let { blocks } = value;
    if (tr.docChanged) {
      blocks = blocks.filter(b => !tr.changes.touchesRange(b.from, b.to)).map(b => ({
        ...b, from: tr.changes.mapPos(b.from), to: tr.changes.mapPos(b.to),
      }));
    }
    for (const effect of tr.effects) {
      if (effect.is(showBlocks)) blocks = effect.value;
    }
    if (blocks === value.blocks && !tr.selection) return value;
    const decorations = Decoration.set(blocks.flatMap(b => {
      if (selected(tr.state, b) || !b.translation.trim()) return [];
      // Marks split at hard line breaks. Keep multiline originals visible so
      // earlier lines (including a list number) never become empty.
      const translation = Decoration.widget({ widget: new Translation(b.translation), side: 1 }).range(b.to);
      return b.text.includes("\n") ? [translation] : [source.range(b.from, b.to), translation];
    }), true);
    return { blocks, decorations };
  },
  provide: field => EditorView.outerDecorations.from(field, state => state.decorations),
});

export const previewEvents = EditorView.domEventHandlers({
  mousedown(event, view) {
    const widget = (event.target as Element).closest(`.${TRANSLATION_CLASS}`);
    if (!widget) return;
    const pos = view.posAtDOM(widget);
    view.dispatch({ selection: { anchor: pos } });
    view.focus();
    event.preventDefault();
    return true;
  },
});
