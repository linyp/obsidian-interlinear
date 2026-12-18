// @vitest-environment happy-dom
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { EditorView } from "@codemirror/view";
import { editorInfoField, editorLivePreviewField } from "obsidian";
import { installObsidianDomHelpers } from "./domTestSetup";

const obsidian = vi.hoisted(() => ({
  notice: vi.fn(),
  render: vi.fn(),
  setIcon: vi.fn(),
}));

vi.mock("obsidian", async () => {
  const { StateField } = await import("@codemirror/state");
  return {
    editorLivePreviewField: StateField.define({ create: () => true, update: v => v }),
    editorInfoField: StateField.define({ create: () => ({}), update: v => v }),
    MarkdownRenderer: { render: obsidian.render },
    MarkdownView: class {},
    Notice: class {
      constructor(message: string, timeout?: number) {
        obsidian.notice(message, timeout);
      }
    },
    Platform: { isMobile: false },
    setIcon: obsidian.setIcon,
  };
});

import { TranslationController } from "../ui/translateButton";
import { TranslationCache } from "../translator/cache";
import type { HttpRequestSpec, HttpResponseLike } from "../translator/provider";
import {
  cacheIdentity,
  normalizeSettings,
  updateActivePreset,
  type InterlinearSettings,
} from "../settings";

beforeAll(installObsidianDomHelpers);

interface Harness {
  controller: TranslationController;
  cache: TranslationCache;
  container: HTMLElement;
  viewContainer: HTMLElement;
  http: ReturnType<typeof vi.fn<(req: HttpRequestSpec) => Promise<HttpResponseLike>>>;
  openEditor(): EditorView;
  read: ReturnType<typeof vi.fn<() => Promise<string>>>;
  setMarkdown(markdown: string): void;
  setSettings(update: (current: InterlinearSettings) => InterlinearSettings): void;
  settings(): InterlinearSettings;
}

function responseFor(req: HttpRequestSpec): HttpResponseLike {
  const body = JSON.parse(req.body) as { messages: Array<{ content: string }> };
  const user = body.messages[1].content;
  const count = Array.from(user.matchAll(/^<<<SEG (\d+)>>>$/gm)).length;
  const content = Array.from(
    { length: count },
    (_, index) => `<<<SEG ${index + 1}>>>\n译文-${index + 1}`
  ).join("\n\n");
  const json = { choices: [{ message: { content } }] };
  return { status: 200, text: JSON.stringify(json), json };
}

function createHarness(markdown: string, visibleHtml = markdown): Harness {
  let currentMarkdown = markdown;
  let settings = normalizeSettings({ apiKey: "key" });
  const container = document.createElement("div");
  container.innerHTML = visibleHtml;
  const contentEl = document.createElement("div");
  const viewContainer = document.createElement("div");
  let editing = false;
  const read = vi.fn(async () => currentMarkdown);
  const view = {
    editor: {},
    file: { path: "note.md" },
    previewMode: { containerEl: container },
    containerEl: viewContainer,
    contentEl,
    getMode: () => editing ? "source" : "preview",
    getViewData: () => currentMarkdown,
  };
  const app = {
    vault: { cachedRead: read },
    metadataCache: {
      getFileCache: () => ({
        sections: currentMarkdown.split("\n").map((text, line) => ({
          type: "paragraph",
          position: { start: { line, col: 0 }, end: { line, col: text.length } },
        })),
      }),
    },
    workspace: {
      getActiveViewOfType: () => view,
    },
  };
  const component = {
    registerDomEvent: (
      el: HTMLElement,
      type: string,
      callback: EventListenerOrEventListenerObject
    ) => el.addEventListener(type, callback),
    register: (_callback: () => void) => undefined,
  };
  const cache = new TranslationCache();
  const http = vi.fn(async (req: HttpRequestSpec) => responseFor(req));

  obsidian.render.mockImplementation(
    async (_app: unknown, renderedMarkdown: string, target: HTMLElement) => {
      if (target.hasClass("it-offscreen-render")) target.innerHTML = renderedMarkdown;
      else target.textContent = renderedMarkdown;
    }
  );

  const controller = new TranslationController({
    app: app as never,
    component: component as never,
    http,
    getSettings: () => settings,
    cache,
  });
  return {
    controller, cache, container, viewContainer, read,
    openEditor() {
      editing = true;
      const parent = contentEl.appendChild(document.createElement("div"));
      parent.classList.add("markdown-source-view");
      return new EditorView({
        parent, doc: currentMarkdown,
        extensions: [editorLivePreviewField, editorInfoField.init(() => view as never),
          controller.editorExtension],
      });
    },
    http,
    setMarkdown(next: string) {
      currentMarkdown = next;
      container.innerHTML = next;
    },
    setSettings(update) {
      settings = update(settings);
    },
    settings: () => settings,
  };
}

beforeEach(() => {
  document.body.replaceChildren();
  obsidian.notice.mockReset();
  obsidian.render.mockReset();
  obsidian.setIcon.mockReset();
});

describe("TranslationController request boundary", () => {
  it("ignores repeated Live Preview starts during indexing and while batches are in flight", async () => {
    const h = createHarness("First paragraph\nSecond paragraph");
    const cm = h.openEditor();
    h.setSettings(s => updateActivePreset({ ...s, showFab: "always" },
      { maxSegmentsPerBatch: 1, concurrency: 1, minIntervalMs: 0 }));
    const bar = document.createElement("div");
    h.controller.mountStatusBar(bar);
    h.controller.syncActiveView();
    const button = bar.querySelector<HTMLElement>(".it-sb-translate")!;
    const fab = h.viewContainer.querySelector<HTMLElement>(".it-fab-main")!;
    let finish!: () => void;
    h.http.mockImplementationOnce(req => new Promise(resolve => {
      finish = () => resolve(responseFor(req));
    }));
    try {
      button.click();
      fab.click();
      h.controller.toggleTranslate();
      await vi.waitFor(() => expect(h.http).toHaveBeenCalledTimes(1));
      for (let i = 0; i < 10; i++) {
        button.click();
        fab.click();
        h.controller.toggleTranslate();
      }
      await new Promise(resolve => window.setTimeout(resolve, 0));
      expect(h.read).toHaveBeenCalledTimes(1);
      expect(h.http).toHaveBeenCalledTimes(1);
      expect(button.textContent).toContain("0/2");
      expect(fab.textContent).toBe("0/2");
      expect(fab.getAttribute("aria-disabled")).toBe("true");
      finish();
      await vi.waitFor(() => expect(button.textContent).toBe("Translated"));
      expect(h.http).toHaveBeenCalledTimes(2);
      expect(h.cache.size).toBe(2);
      expect(fab.getAttribute("aria-disabled")).toBe("false");
      fab.click();
      expect(button.textContent).toBe("Translate");
    } finally {
      h.controller.clearActiveView();
      cm.destroy();
    }
  });

  it("keeps Reading view locked between visible batches and off-screen rendering", async () => {
    const h = createHarness("<p>Hello</p><p>More</p>", "<p>Hello</p>");
    const bar = document.createElement("div");
    h.controller.mountStatusBar(bar);
    const render = obsidian.render.getMockImplementation()!;
    let finish!: () => void;
    obsidian.render.mockImplementation(async (app, text, target, ...rest) => {
      if (target.hasClass("it-offscreen-render")) {
        await new Promise<void>(resolve => { finish = resolve; });
      }
      return render(app, text, target, ...rest);
    });
    h.controller.toggleTranslate();
    await vi.waitFor(() => expect(finish).toBeDefined());
    h.controller.toggleTranslate();
    expect(bar.textContent).toContain("Translating");
    expect(h.container.hasClass("it-reveal-off")).toBe(false);
    finish();
    await vi.waitFor(() => expect(bar.textContent).toContain("Translated"));
    expect(h.http).toHaveBeenCalledTimes(2);
  });

  it("keeps the status bar and FAB on the same explicit translation flow", async () => {
    const h = createHarness("<p>Hello</p>");
    h.setSettings((current) => ({ ...current, showFab: "always" }));
    const statusBar = document.createElement("div");

    h.controller.mountStatusBar(statusBar);
    h.controller.syncActiveView();
    expect(statusBar.querySelector(".it-sb-translate")).not.toBeNull();
    expect(h.viewContainer.querySelector(".it-fab-main")).not.toBeNull();

    (statusBar.querySelector(".it-sb-translate") as HTMLElement).click();
    await vi.waitFor(() =>
      expect(h.container.querySelector(".it-translation")).not.toBeNull()
    );
    expect(h.http).toHaveBeenCalledTimes(1);

    (statusBar.querySelector(".it-sb-mode") as HTMLElement).click();
    expect(h.container.hasClass("it-mode-translation-only")).toBe(true);
    expect(h.http).toHaveBeenCalledTimes(1);

    h.controller.clearActiveView();
    h.cache.clear();
    (h.viewContainer.querySelector(".it-fab-main") as HTMLElement).click();
    await vi.waitFor(() => expect(h.http).toHaveBeenCalledTimes(2));
  });

  it("translates visible text first and excludes it from whole-document misses", async () => {
    const h = createHarness("<p>Hello</p><p>World</p>", "<p>Hello</p>");

    h.controller.toggleTranslate();

    await vi.waitFor(() => {
      const id = cacheIdentity(h.settings());
      expect(h.cache.get("Hello", id, "zh-CN")).toBeDefined();
      expect(h.cache.get("World", id, "zh-CN")).toBeDefined();
    });
    const sent = h.http.mock.calls.map(([req]) => {
      const body = JSON.parse(req.body) as { messages: Array<{ content: string }> };
      return body.messages[1].content;
    });
    expect(sent.filter((body) => body.includes("Hello"))).toHaveLength(1);
    expect(sent.filter((body) => body.includes("World"))).toHaveLength(1);
  });

  it("never sends a cache-miss request from layout/render sync or config refresh", async () => {
    const h = createHarness("<p>Hello</p>");
    h.controller.toggleTranslate();
    await vi.waitFor(() =>
      expect(h.container.querySelector(".it-translation")).not.toBeNull()
    );
    await new Promise((resolve) => window.setTimeout(resolve, 0));

    h.setMarkdown("<p>New unseen text</p>");
    h.controller.syncActiveView();
    h.setSettings((current) => updateActivePreset(current, { apiKey: "new-key" }));
    h.controller.onProviderConfigChanged();
    await new Promise((resolve) => window.setTimeout(resolve, 180));

    expect(h.http).toHaveBeenCalledTimes(1);
  });

  it("invalidates rendered state on prompt changes and retranslates only after an explicit action", async () => {
    const h = createHarness("<p>Hello</p>");
    h.controller.toggleTranslate();
    await vi.waitFor(() =>
      expect(h.container.querySelector(".it-translation")).not.toBeNull()
    );
    expect(h.http).toHaveBeenCalledTimes(1);

    h.setSettings((current) =>
      updateActivePreset(current, { customInstructions: "Translate Hello formally." })
    );
    h.controller.onProviderConfigChanged();
    await Promise.resolve();

    expect(h.http).toHaveBeenCalledTimes(1);
    expect(h.container.querySelector(".it-translation")).toBeNull();

    h.controller.toggleTranslate();
    await vi.waitFor(() => expect(h.http).toHaveBeenCalledTimes(2));
  });

  it("waits for an explicit action before translating changed note content", async () => {
    const h = createHarness("<p>Version one</p>");
    h.controller.toggleTranslate();
    await vi.waitFor(() =>
      expect(h.container.querySelector(".it-translation")).not.toBeNull()
    );
    await new Promise((resolve) => window.setTimeout(resolve, 0));
    expect(h.http).toHaveBeenCalledTimes(1);

    h.setMarkdown("<p>Version two</p>");
    h.controller.syncActiveView();
    expect(h.http).toHaveBeenCalledTimes(1);

    h.controller.toggleTranslate();
    await vi.waitFor(() => expect(h.http).toHaveBeenCalledTimes(2));
  });

  it("stops queued visible and whole-note work after clearing an in-flight run", async () => {
    const h = createHarness("<p>Hello</p><p>World</p><p>Hidden</p>", "<p>Hello</p><p>World</p>");
    h.setSettings(s => updateActivePreset(s,
      { maxSegmentsPerBatch: 1, concurrency: 1, minIntervalMs: 0 }));
    let finishVisible!: () => void;
    h.http.mockImplementationOnce(
      (req) =>
        new Promise((resolve) => {
          finishVisible = () => resolve(responseFor(req));
        })
    );

    h.controller.toggleTranslate();
    await vi.waitFor(() => expect(h.http).toHaveBeenCalledTimes(1));
    h.controller.clearActiveView();
    h.controller.toggleTranslate(); // wait for the in-flight response before allowing a restart
    finishVisible();
    await new Promise((resolve) => window.setTimeout(resolve, 0));

    expect(h.http).toHaveBeenCalledTimes(1);
    expect(h.container.querySelector(".it-translation")).toBeNull();
    h.controller.toggleTranslate();
    await vi.waitFor(() => expect(h.cache.size).toBe(3));
    expect(h.http).toHaveBeenCalledTimes(3);
  });
});
