import type { AutocompleteOutcome } from "core/autocomplete/util/types";
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  item: {
    text: "",
    tooltip: undefined as { value: string; isTrusted?: boolean; supportThemeIcons?: boolean } | string | undefined,
    command: "",
    shown: false,
    show() {
      this.shown = true;
    },
  },
  settings: {} as Record<string, unknown>,
  configListeners: [] as Array<(event: any) => void>,
}));

vi.mock("vscode", () => ({
  StatusBarAlignment: { Right: 2 },
  MarkdownString: class {
    value: string;
    isTrusted?: boolean;
    supportThemeIcons?: boolean;
    constructor(value = "", supportThemeIcons = false) {
      this.value = value;
      this.supportThemeIcons = supportThemeIcons;
    }
    appendMarkdown(str: string) {
      this.value += str;
      return this;
    }
  },
  Disposable: class {
    constructor(private readonly onDispose: () => void) {}
    dispose() {
      this.onDispose();
    }
  },
  window: {
    createStatusBarItem: () => h.item,
  },
  workspace: {
    getConfiguration: () => ({
      get: (key: string) => h.settings[key],
    }),
    onDidChangeConfiguration: (cb: (event: any) => void) => {
      h.configListeners.push(cb);
      return { dispose: () => {} };
    },
  },
}));

import { AutocompleteStats } from "core/autocomplete/util/AutocompleteStats";

import {
  StatusBarStatus,
  bindStatusBarStats,
  setupStatusBar,
} from "./statusBar";

const outcome = (overrides: Partial<AutocompleteOutcome> = {}) =>
  ({
    time: 1000,
    numLines: 2,
    cacheHit: false,
    modelProvider: "deepseek",
    modelName: "deepseek-coder",
    ...overrides,
  }) as AutocompleteOutcome;

const tooltipText = (): string => {
  const t = h.item.tooltip;
  return typeof t === "string" ? t : (t?.value ?? "");
};

describe("status bar API stats & hover card", () => {
  let stats: AutocompleteStats;
  let unbind: { dispose: () => void };

  beforeEach(() => {
    h.item.text = "";
    h.item.tooltip = undefined;
    h.settings = { enabled: true };
    stats = new AutocompleteStats();
    setupStatusBar(StatusBarStatus.Enabled, false);
    unbind = bindStatusBarStats(stats);
  });

  it("shows a plain label until an API request has been recorded", () => {
    expect(h.item.text).toBe("$(check) FIM");
    expect(tooltipText()).toContain("No API requests yet this session.");
  });

  it("shows compact tokens and API prompt cache hit rate in the status bar", () => {
    stats.recordApiRequest({
      model: "deepseek/deepseek-coder",
      status: "success",
      usage: {
        promptTokens: 4632,
        completionTokens: 43,
        promptTokensDetails: { cachedTokens: 384 },
      },
    });
    expect(h.item.text).toBe("$(check) FIM 4.7k · 8%");
  });

  it("falls back to request count in the status bar when provider reports no usage", () => {
    stats.recordApiRequest({
      model: "ollama/mellum",
      status: "success",
    });
    expect(h.item.text).toBe("$(check) FIM 1 req");
    expect(tooltipText()).toContain("Not reported by provider");
    expect(tooltipText()).not.toContain("Prompt Cache");
  });

  it("repaints without disturbing the spinner", () => {
    setupStatusBar(undefined, true);
    stats.recordApiRequest({
      model: "deepseek/deepseek-coder",
      status: "success",
      usage: {
        promptTokens: 1000,
        completionTokens: 50,
        promptTokensDetails: { cachedTokens: 500 },
      },
    });
    expect(h.item.text).toBe("$(loading~spin) FIM 1.1k · 50%");
  });

  it("keeps the state icon when the tally changes", () => {
    setupStatusBar(StatusBarStatus.Paused, false);
    stats.recordApiRequest({
      model: "deepseek/deepseek-coder",
      status: "success",
      usage: { promptTokens: 1000, completionTokens: 0 },
    });
    expect(h.item.text).toBe("$(debug-pause) FIM 1.0k · 0%");
  });

  it("renders a Copilot-style Markdown hover card with API usage, prompt cache, latency, and actions", () => {
    stats.record(outcome({ time: 1201 }), "accepted");
    stats.recordApiRequest({
      model: "deepseek/deepseek-coder",
      status: "success",
      usage: {
        promptTokens: 4632,
        completionTokens: 43,
        promptTokensDetails: { cachedTokens: 384 },
      },
    });
    stats.recordApiRequest({
      model: "deepseek/deepseek-coder",
      status: "cancelled",
    });

    const md = h.item.tooltip as any;
    expect(md.isTrusted).toBe(true);
    expect(md.supportThemeIcons).toBe(true);
    expect(md.value).toContain("**FIM Autocomplete** · $(check) Enabled");
    expect(md.value).toContain("*(from 1/2 req)*");
    expect(md.value).toContain("**4,675** *(4,632 in / 43 out)*");
    expect(md.value).toContain("**8%** *(384 cached)*");
    expect(md.value).toContain("**2** *(1 ok · 1 cancelled · 0 err)*");
    expect(md.value).toContain("**1201ms** p50");
    expect(md.value).toContain("command:fim.showStats");
    expect(md.value).toContain("command:fim.toggleStatusBarStats");
    expect(md.value).toContain("command:fim.openConfigMenu");
  });

  it("hides numbers from the status bar when showStatsInStatusBar is off, while keeping the hover card", () => {
    stats.recordApiRequest({
      model: "deepseek/deepseek-coder",
      status: "success",
      usage: {
        promptTokens: 1000,
        completionTokens: 100,
        promptTokensDetails: { cachedTokens: 200 },
      },
    });
    expect(h.item.text).toBe("$(check) FIM 1.1k · 20%");

    h.settings.showStatsInStatusBar = false;
    for (const listener of h.configListeners) {
      listener({ affectsConfiguration: () => true });
    }

    expect(h.item.text).toBe("$(check) FIM");
    expect(tooltipText()).toContain("**1,100** *(1,000 in / 100 out)*");
    expect(tooltipText()).toContain("**20%** *(200 cached)*");
    expect(tooltipText()).toContain("Show Bar Stats");
  });

  it("stops listening once unbound", () => {
    unbind.dispose();
    stats.recordApiRequest({
      model: "deepseek/deepseek-coder",
      status: "success",
      usage: { promptTokens: 500, completionTokens: 50 },
    });
    expect(h.item.text).toBe("$(check) FIM");
  });
});
