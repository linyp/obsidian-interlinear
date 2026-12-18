import { EditorView, ViewUpdate } from "@codemirror/view";
import { CachedMetadata, MarkdownView, Notice, editorInfoField, editorLivePreviewField } from "obsidian";
import { applyDisplayMode, applyTranslationStyle, clearDisplayClasses } from "../render/postProcessor";
import { cacheIdentity, DisplayMode, InterlinearSettings } from "../settings";
import type { TranslationCache } from "../translator/cache";
import { editorBlocks, SourceBlock } from "./blocks";
import { previewEvents, previewField, selected, showBlocks, TranslatedBlock } from "./decorations";

export function liveEditor(view: MarkdownView | null): EditorView | null {
  if (!view || view.getMode() !== "source") return null;
  const root = view.contentEl.querySelector<HTMLElement>(".markdown-source-view .cm-editor");
  const cm = root && EditorView.findFromDOM(root);
  return cm?.state.field(editorLivePreviewField, false) &&
    cm.state.field(editorInfoField, false)?.editor === view.editor ? cm : null;
}

type FillCache = (texts: string[], current: () => boolean, redraw: () => void) => Promise<void>;

// Only an explicit Translate action arms one editor. Index changes alone (sync,
// file open, another pane) must never start requests.
export class LivePreview {
  private blocks: SourceBlock[] = [];
  private pending = new Set<string>();
  private edited = false;
  private readonly cacheId: string;
  private running = false;
  private stopped = false;
  private timer: number | undefined;
  private indexedDoc: EditorView["state"]["doc"] | null = null;

  constructor(
    readonly cm: EditorView,
    readonly path: string,
    public mode: DisplayMode,
    private settings: InterlinearSettings,
    private cache: TranslationCache,
    private fill: FillCache,
    private current: () => boolean
  ) {
    this.cacheId = cacheIdentity(settings);
  }

  static extension(active: () => LivePreview | null) {
    return [previewField, previewEvents, EditorView.updateListener.of(update => {
      const session = active();
      if (session?.cm === update.view) session.update(update);
    })];
  }

  private update(update: ViewUpdate): void {
    if (update.docChanged) {
      this.edited = update.transactions.some(t =>
        ["input", "delete", "undo", "redo", "move"].some(event => t.isUserEvent(event))
      );
      this.indexedDoc = null;
    }
    if (update.selectionSet && this.pending.size && !update.docChanged) this.schedule();
  }

  // The metadata event carries the exact Markdown that produced the ranges.
  index(data: string, metadata: CachedMetadata, initial = false): void {
    if (!this.valid() || data.replace(/\r\n?/g, "\n") !== this.cm.state.doc.toString()) return;
    if (!initial && !this.edited) return;
    this.edited = false;
    this.indexedDoc = this.cm.state.doc;
    const previous = new Set(this.blocks.map(b => b.text));
    this.blocks = editorBlocks(this.indexedDoc, metadata, this.settings.targetLang);
    this.pending = new Set(this.blocks
      .filter(b => (initial || this.pending.has(b.text) || !previous.has(b.text)) && this.lookup(b) === undefined)
      .map(b => b.text));
    this.draw();
    if (initial) void this.flush(true);
    else this.schedule();
  }

  private lookup(block: SourceBlock): string | undefined {
    return this.cache.get(block.text, this.cacheId, this.settings.targetLang);
  }

  private valid(): boolean {
    return !this.stopped && this.current() && this.cm.state.field(previewField, false) !== undefined;
  }

  private draw(): void {
    if (!this.valid()) return;
    const blocks: TranslatedBlock[] = [];
    if (this.indexedDoc === this.cm.state.doc) {
      for (const block of this.blocks) {
        const translation = this.lookup(block);
        if (translation) blocks.push({ ...block, translation });
      }
    } else {
      blocks.push(...this.cm.state.field(previewField).blocks);
    }
    this.cm.dispatch({ effects: showBlocks.of(blocks) });
  }

  applyStyle(style: InterlinearSettings["translationStyle"]): void {
    applyDisplayMode(this.cm.dom, this.mode);
    applyTranslationStyle(this.cm.dom, style);
  }

  private schedule(): void {
    window.clearTimeout(this.timer);
    this.timer = window.setTimeout(() => void this.flush(false), 350);
  }

  private async flush(initial: boolean): Promise<void> {
    if (this.running || !this.valid() || this.cm.state.doc !== this.indexedDoc) return;
    const editing = new Set(this.blocks.filter(b => selected(this.cm.state, b)).map(b => b.text));
    const texts = [...this.pending].filter(text => initial || !editing.has(text));
    if (!texts.length) return;
    for (const text of texts) this.pending.delete(text);
    this.running = true;
    try {
      await this.fill(texts, () => this.valid(), () => this.draw());
    } catch {
      if (this.valid()) new Notice("Live Preview translation failed. Check your provider settings.");
    } finally {
      this.running = false;
      if (this.valid()) {
        this.draw();
        if (this.pending.size) this.schedule();
      }
    }
  }

  stop(): void {
    this.stopped = true;
    window.clearTimeout(this.timer);
    clearDisplayClasses(this.cm.dom);
    if (this.cm.state.field(previewField, false)) {
      this.cm.dispatch({ effects: showBlocks.of([]) });
    }
  }
}
