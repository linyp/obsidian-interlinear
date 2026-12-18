// @vitest-environment happy-dom
import { EditorState, Text } from "@codemirror/state";
import { Decoration, EditorView } from "@codemirror/view";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CachedMetadata, Pos } from "obsidian";
import { editorBlocks } from "../editor/blocks";
import { LivePreview } from "../editor/livePreview";
import { previewField, showBlocks } from "../editor/decorations";
import { TranslationCache } from "../translator/cache";
import { cacheIdentity, normalizeSettings } from "../settings";

function position(line: number, text: string, last = line): Pos {
  return {
    start: { line, col: 0, offset: 0 },
    end: { line: last, col: text.length, offset: text.length },
  };
}

describe("Live Preview", () => {
  afterEach(() => vi.useRealTimers());

  it("uses indexed prose ranges and leaves structural Markdown outside widgets", () => {
    const lines = ["---", "key: private", "---", "# A heading", "First", "second.",
      "- [ ] One task", "Plain code", "https://example.com", "这段文字已经是中文了。", "%% hidden %%"];
    const metadata = { sections: [
      { type: "yaml", position: position(0, lines[2], 2) },
      { type: "heading", position: position(3, lines[3]) },
      { type: "paragraph", position: position(4, lines[5], 5) },
      { type: "code", position: position(7, lines[7]) },
      ...[8, 9, 10].map(i => ({ type: "paragraph", position: position(i, lines[i]) })),
    ], listItems: [{ position: position(6, lines[6]), parent: -6 }] };
    const doc = Text.of(lines);
    const blocks = editorBlocks(doc, metadata, "zh-CN");
    expect(blocks.map(b => doc.sliceString(b.from, b.to))).toEqual([
      "A heading", "First\nsecond.", "One task",
    ]);
  });

  it("reveals selected source, maps untouched ranges and drops stale widgets on edits", () => {
    const doc = "One\nTwo\n";
    const blocks = [
      { from: 0, to: 3, text: "One", translation: "一" },
      { from: 4, to: 7, text: "Two", translation: "二" },
    ];
    let state = EditorState.create({ doc, extensions: previewField });
    state = state.update({ effects: showBlocks.of(blocks) }).state;
    expect(state.field(previewField).decorations.size).toBe(2);
    state = state.update({ selection: { anchor: 1, head: 5 } }).state;
    expect(state.field(previewField).decorations.size).toBe(0);
    state = state.update({ changes: { from: 1, insert: "xx" }, selection: { anchor: 0 } }).state;
    expect(state.field(previewField).blocks).toEqual([{ ...blocks[1], from: 6, to: 9 }]);
    expect(state.doc.toString()).toBe("Oxxne\nTwo\n");
  });

  it("keeps a numbered item visible when Live Preview hides Markdown delimiters", () => {
    const doc = "1. **First**\n2. Second";
    const block = { from: 3, to: 12, text: "**First**", translation: "Первый" };
    const cm = new EditorView({
      doc, selection: { anchor: doc.length },
      extensions: [
        EditorView.decorations.of(Decoration.set([
          Decoration.replace({}).range(3, 5), Decoration.replace({}).range(10, 12),
        ])),
        LivePreview.extension(() => null),
      ],
    });
    try {
      cm.dispatch({ effects: showBlocks.of([block]) });
      const line = cm.contentDOM.querySelector(".cm-line")!;
      for (let i = 0; i < 3; i++) {
        const widget = line.querySelector(".it-translation")!;
        expect(widget.textContent).toBe("Первый");
        expect(line.querySelector(".it-source")?.textContent).toBe("First");
        const state = cm.state;
        widget.dispatchEvent(new MouseEvent("mousemove", { bubbles: true }));
        expect(cm.state).toBe(state);
        cm.dispatch({ selection: { anchor: 4, head: 10 } });
        expect(line.textContent).toBe("1. First");
        cm.dispatch({ selection: { anchor: doc.length } });
      }
      expect(line.querySelector(".it-translation")?.textContent).toBe("Первый");
      expect(cm.state.doc.toString()).toBe(doc);
    } finally {
      cm.destroy();
    }
  });

  it("never hides a multiline item or a source with a blank translation", () => {
    const cm = new EditorView({
      doc: "1. One\n   two\n2. Three\n", selection: { anchor: 23 }, extensions: previewField,
    });
    try {
      cm.dispatch({ effects: showBlocks.of([
        { from: 3, to: 13, text: "One\n   two", translation: "Один два" },
        { from: 17, to: 22, text: "Three", translation: "   " },
      ]) });
      expect(cm.contentDOM.querySelector(".it-source")).toBeNull();
      expect(cm.contentDOM.querySelectorAll(".it-translation")).toHaveLength(1);
      expect(cm.contentDOM.textContent).toContain("1. One");
    } finally {
      cm.destroy();
    }
  });

  it("refreshes only edited text after the caret leaves and ignores external changes", async () => {
    vi.useFakeTimers();
    const settings = normalizeSettings({ targetLang: "zh" });
    const cache = new TranslationCache();
    let session: LivePreview | null = null;
    const cm = new EditorView({
      doc: "Start\nNext\n", extensions: LivePreview.extension(() => session),
    });
    const fill = vi.fn(async (texts: string[]) => {
      for (const text of texts) cache.set(text, cacheIdentity(settings), "zh", "翻译");
    });
    const index = (first: string, initial = false) => {
      const metadata: CachedMetadata = { sections: [first, "Next"].map((s, i) =>
        ({ type: "paragraph", position: position(i, s) })) };
      session!.index(first + "\nNext\n", metadata, initial);
    };
    try {
      session = new LivePreview(cm, "note.md", "translation-only", settings, cache, fill, () => true);
      index("Start", true);
      await vi.advanceTimersByTimeAsync(1);
      expect(fill.mock.calls[0][0]).toEqual(["Start", "Next"]);
      cm.dispatch({ changes: { from: 0, to: 5, insert: "Edited" }, userEvent: "input.type" });
      index("Start");
      index("Edited");
      await vi.advanceTimersByTimeAsync(500);
      expect(fill).toHaveBeenCalledTimes(1);
      cm.dispatch({ selection: { anchor: 9 } });
      await vi.advanceTimersByTimeAsync(500);
      expect(fill.mock.calls[1][0]).toEqual(["Edited"]);
      cm.dispatch({ changes: { from: 0, to: 6, insert: "Synced" } });
      index("Synced");
      await vi.advanceTimersByTimeAsync(500);
      expect(fill).toHaveBeenCalledTimes(2);
      session.stop();
      expect(cm.state.field(previewField).decorations.size).toBe(0);
    } finally {
      cm.destroy();
    }
  });
});
