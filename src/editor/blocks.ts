import type { CachedMetadata, Pos } from "obsidian";
import { Text } from "@codemirror/state";
import { hasTranslatableText, isLikelyTargetLanguage } from "../core/blockRules";

export interface SourceBlock {
  from: number;
  to: number;
  text: string;
}

// Use Obsidian's index for block boundaries. line/col also work with CRLF files.
// Leave list markers, checkboxes and heading prefixes under Live Preview's control.
export function editorBlocks(doc: Text, metadata: CachedMetadata, target: string): SourceBlock[] {
  const blocks: SourceBlock[] = [];
  function add(pos: Pos, list = false) {
    if (pos.end.line >= doc.lines) return;
    const first = doc.line(pos.start.line + 1);
    const last = doc.line(pos.end.line + 1);
    const start = first.from + pos.start.col;
    const end = last.from + pos.end.col;
    if (start > first.to || end > last.to || start >= end) return;
    const raw = doc.sliceString(start, end);
    const prefix = list ? /^\s*(?:[-*+]|\d+[.)])\s+(?:\[.\]\s+)?/ : /^#{1,6}\s+/;
    const text = raw.replace(prefix, "").trim();
    // Leave complex markup in the editor rather than hiding interactive links.
    if (!text || /%%|<!--|!\[|^\s*(?:```|~~~|\$\$)/m.test(text)) return;
    if (/\]\(|\[\[|https?:\/\//i.test(text)) return;
    const prose = text.replace(/`+[^`]*`+|\$[^$\n]+\$/g, " ");
    if (!hasTranslatableText(prose) || isLikelyTargetLanguage(prose, target)) return;
    const from = start + raw.indexOf(text);
    blocks.push({ from, to: from + text.length, text });
  }
  for (const section of metadata.sections ?? []) {
    if (["heading", "paragraph", "text", "blockquote"].includes(section.type)) {
      add(section.position);
    }
  }
  for (const item of metadata.listItems ?? []) add(item.position, true);
  return blocks.sort((a, b) => a.from - b.from);
}
