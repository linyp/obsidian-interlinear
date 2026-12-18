import { EditorState, StateEffect, StateField } from "@codemirror/state";
import { Decoration, DecorationSet, EditorView, WidgetType } from "@codemirror/view";
import type { DisplayMode } from "../settings";
import type { SourceBlock } from "./blocks";

export type TranslatedBlock = SourceBlock & { translation: string };
export const showBlocks = StateEffect.define<{ blocks: TranslatedBlock[]; mode: DisplayMode }>();
const hover = StateEffect.define<number | null>();

class Translation extends WidgetType {
  constructor(readonly text: string) { super(); }
  eq(other: Translation): boolean { return this.text === other.text; }
  ignoreEvent(): boolean { return false; }
  toDOM(view: EditorView): HTMLElement {
    const span = view.dom.ownerDocument.createElement("span");
    span.className = "it-editor-translation";
    span.textContent = this.text;
    return span;
  }
}

export function selected(state: EditorState, block: SourceBlock): boolean {
  return state.selection.ranges.some(r => r.from <= block.to && r.to >= block.from);
}

interface Preview {
  blocks: TranslatedBlock[];
  mode: DisplayMode;
  hovered: number | null;
  decorations: DecorationSet;
}

// A direct decoration source can replace a paragraph spanning several source lines.
// The document, clipboard and undo history always refer to the original Markdown.
export const previewField = StateField.define<Preview>({
  create: () => ({ blocks: [], mode: "translation-only", hovered: null, decorations: Decoration.none }),
  update(value, tr) {
    let { blocks, mode, hovered } = value;
    if (tr.docChanged) {
      blocks = blocks.filter(b => !tr.changes.touchesRange(b.from, b.to)).map(b => ({
        ...b, from: tr.changes.mapPos(b.from), to: tr.changes.mapPos(b.to),
      }));
      hovered = null;
    }
    for (const effect of tr.effects) {
      if (effect.is(showBlocks)) {
        ({ blocks, mode } = effect.value);
        if (!blocks.length || mode !== value.mode) hovered = null;
      }
      if (effect.is(hover)) hovered = effect.value;
    }
    if (blocks === value.blocks && mode === value.mode && hovered === value.hovered &&
        !tr.selection && !tr.docChanged) return value;
    const decorations = Decoration.set(blocks.flatMap(b => {
      if (selected(tr.state, b) || hovered === b.from) return [];
      const widget = new Translation(b.translation);
      return mode === "translation-only"
        ? [Decoration.replace({ widget }).range(b.from, b.to)]
        : [Decoration.widget({ widget, side: 1 }).range(b.to)];
    }), true);
    return { blocks, mode, hovered, decorations };
  },
  provide: field => EditorView.decorations.from(field, state => state.decorations),
});

function revealAt(view: EditorView, pos: number | null): void {
  const { blocks, hovered } = view.state.field(previewField);
  const from = pos === null ? null : blocks.find(b => b.from <= pos && pos <= b.to)?.from ?? null;
  if (from !== hovered) view.dispatch({ effects: hover.of(from) });
}

export const previewEvents = EditorView.domEventHandlers({
  mousemove(event, view) {
    const { blocks, hovered, mode } = view.state.field(previewField);
    if (!blocks.length || mode !== "translation-only" || event.buttons) return;
    const widget = (event.target as Element).closest(".it-editor-translation");
    if (widget) revealAt(view, view.posAtDOM(widget));
    else if (hovered !== null) revealAt(view, view.posAtCoords({ x: event.clientX, y: event.clientY }));
  },
  mouseleave(_event, view) { revealAt(view, null); },
  mousedown(event, view) {
    const widget = (event.target as Element).closest(".it-editor-translation");
    if (!widget) return;
    const pos = view.posAtDOM(widget);
    view.dispatch({ selection: { anchor: pos } });
    view.focus();
    event.preventDefault();
    return true;
  },
});
