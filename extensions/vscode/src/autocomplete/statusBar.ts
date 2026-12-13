import type {
  AutocompleteStats,
  AutocompleteStatsSummary,
} from "core/autocomplete/util/AutocompleteStats";
import * as vscode from "vscode";

import { Battery } from "../util/battery";
import { EXTENSION_NAME } from "../util/constants";

export enum StatusBarStatus {
  Disabled,
  Enabled,
  Paused,
}

export const quickPickStatusText = (status: StatusBarStatus | undefined) => {
  switch (status) {
    case undefined:
    case StatusBarStatus.Disabled:
      return "$(circle-slash) Disable autocomplete";
    case StatusBarStatus.Enabled:
      return "$(check) Enable autocomplete";
    case StatusBarStatus.Paused:
      return "$(debug-pause) Pause autocomplete";
  }
};

export const getStatusBarStatusFromQuickPickItemLabel = (
  label: string,
): StatusBarStatus | undefined => {
  switch (label) {
    case "$(circle-slash) Disable autocomplete":
      return StatusBarStatus.Disabled;
    case "$(check) Enable autocomplete":
      return StatusBarStatus.Enabled;
    case "$(debug-pause) Pause autocomplete":
      return StatusBarStatus.Paused;
    default:
      return undefined;
  }
};

const LABEL = "FIM";

const statusBarItemText = (
  status: StatusBarStatus | undefined,
  loading?: boolean,
) => {
  switch (status) {
    case undefined:
      return loading ? `$(loading~spin) ${LABEL}` : LABEL;
    case StatusBarStatus.Disabled:
      return `$(circle-slash) ${LABEL}`;
    case StatusBarStatus.Enabled:
      return `$(check) ${LABEL}`;
    case StatusBarStatus.Paused:
      return `$(debug-pause) ${LABEL}`;
    default:
      return LABEL;
  }
};

const statusBadge = (status: StatusBarStatus | undefined): string => {
  switch (status) {
    case StatusBarStatus.Enabled:
      return "$(check) Enabled";
    case StatusBarStatus.Paused:
      return "$(debug-pause) Paused";
    case undefined:
    case StatusBarStatus.Disabled:
      return "$(circle-slash) Disabled";
  }
};

const pct = (n: number) => `${Math.round(n * 100)}%`;
const fmtInt = (n: number) => Math.round(n).toLocaleString("en-US");

const formatCompactTokens = (n: number): string => {
  if (n >= 1_000_000) {
    return `${(n / 1_000_000).toFixed(2)}M`;
  }
  if (n >= 1_000) {
    return `${(n / 1_000).toFixed(1)}k`;
  }
  return `${n}`;
};

/** Where the live tally comes from, once a provider has been bound. */
let statsSource: (() => AutocompleteStatsSummary) | undefined = undefined;

const statsEnabled = () =>
  vscode.workspace
    .getConfiguration(EXTENSION_NAME)
    .get<boolean>("showStatsInStatusBar") ?? true;

/**
 * Compact API usage appended to the status bar label:
 *   `<tokens> · <prompt cache hit rate>` (or `<N> req` if provider reports no usage).
 *
 * Hidden when `fim.showStatsInStatusBar` is false so the item stays a minimal
 * `$(check) FIM`.
 */
const statsText = (): string => {
  if (!statsSource || !statsEnabled()) {
    return "";
  }
  const { api } = statsSource();
  if (api.requests === 0) {
    return "";
  }
  if (api.requestsWithUsage > 0) {
    return ` ${formatCompactTokens(api.totalTokens)} · ${pct(api.promptCacheHitRate)}`;
  }
  return ` ${api.requests} req`;
};

/**
 * Rich hover card modeled after Copilot's status bar popover.
 *
 * Always shown on hover even when `fim.showStatsInStatusBar` is off, so users
 * can keep the status bar minimal (`$(check) FIM`) while still inspecting API
 * consumption and prompt cache hit rate on hover.
 */
const buildStatusBarTooltip = (
  status: StatusBarStatus | undefined,
): vscode.MarkdownString => {
  const md = new vscode.MarkdownString("", true);
  md.isTrusted = true;
  md.supportThemeIcons = true;

  const lines: string[] = [
    `**FIM Autocomplete** · ${statusBadge(status)}`,
    "",
    "---",
    "",
  ];

  const summary = statsSource?.();
  const api = summary?.api;

  if (!api || api.requests === 0) {
    lines.push("*No API requests yet this session.*");
  } else {
    const coverageNote =
      api.requestsWithUsage > 0 && api.requestsWithUsage < api.requests
        ? ` *(from ${api.requestsWithUsage}/${api.requests} req)*`
        : "";
    lines.push(`**API Usage** *(this session)*${coverageNote}`, "");
    lines.push("| Metric | Value |");
    lines.push("| :--- | ---: |");

    if (api.requestsWithUsage > 0) {
      lines.push(
        `| $(flame) Tokens | **${fmtInt(api.totalTokens)}** *(${fmtInt(api.promptTokens)} in / ${fmtInt(api.completionTokens)} out)* |`,
      );
      lines.push(
        `| $(database) Prompt Cache | **${pct(api.promptCacheHitRate)}** *(${fmtInt(api.cachedPromptTokens)} cached)* |`,
      );
    } else {
      lines.push("| $(flame) Tokens | *Not reported by provider* |");
    }

    lines.push(
      `| $(pulse) Requests | **${api.requests}** *(${api.requestsSucceeded} ok · ${api.requestsCancelled} cancelled · ${api.requestsErrored} err)* |`,
    );

    const latencyP50 = api.latencyP50 || summary?.latencyP50 || 0;
    const latencyP90 = api.latencyP90 || summary?.latencyP90 || 0;
    if (latencyP50 > 0) {
      lines.push(
        `| $(dashboard) Latency | **${latencyP50}ms** p50 · ${latencyP90}ms p90 |`,
      );
    }
  }

  const barStatsAction = statsEnabled()
    ? `[$(eye-closed) Hide Bar Stats](command:${EXTENSION_NAME}.toggleStatusBarStats)`
    : `[$(eye) Show Bar Stats](command:${EXTENSION_NAME}.toggleStatusBarStats)`;

  lines.push(
    "",
    "---",
    "",
    `[$(graph) Full Stats](command:${EXTENSION_NAME}.showStats) · ${barStatsAction} · [$(gear) Menu](command:${EXTENSION_NAME}.openConfigMenu)`,
  );

  md.appendMarkdown(lines.join("\n"));
  return md;
};

let statusBarStatus: StatusBarStatus | undefined = undefined;
let statusBarItem: vscode.StatusBarItem | undefined = undefined;
let statusBarFalseTimeout: NodeJS.Timeout | undefined = undefined;
let configListenerRegistered = false;
/**
 * The last (status, loading) pair setupStatusBar was called with.
 *
 * Kept so the item can be repainted when only the *stats* changed, without
 * disturbing the enabled/paused state or cancelling a running spinner --
 * calling setupStatusBar again would do both.
 */
let lastPaint: { status: StatusBarStatus | undefined; loading?: boolean } = {
  status: undefined,
};

function paintStatusBar() {
  if (!statusBarItem) {
    return;
  }
  const { status, loading } = lastPaint;
  statusBarItem.text = statusBarItemText(status, loading) + statsText();
  statusBarItem.tooltip = buildStatusBarTooltip(status ?? statusBarStatus);
  statusBarItem.command = `${EXTENSION_NAME}.openConfigMenu`;
}

/**
 * Show a live tally on the status bar item, updated as completions resolve.
 *
 * Dismissals only land ten seconds after a suggestion was shown, so the
 * counters move without any editor activity -- hence a subscription rather
 * than a repaint at the point of use.
 */
export function bindStatusBarStats(
  stats: AutocompleteStats,
): vscode.Disposable {
  statsSource = () => stats.summarize();
  const unsubscribe = stats.onChange(paintStatusBar);
  paintStatusBar();
  return new vscode.Disposable(() => {
    unsubscribe();
    statsSource = undefined;
    paintStatusBar();
  });
}

export function stopStatusBarLoading() {
  statusBarFalseTimeout = setTimeout(() => {
    setupStatusBar(StatusBarStatus.Enabled, false);
  }, 100);
}

export function setupStatusBar(
  status: StatusBarStatus | undefined,
  loading?: boolean,
) {
  if (loading !== false) {
    clearTimeout(statusBarFalseTimeout);
    statusBarFalseTimeout = undefined;
  }

  if (!statusBarItem) {
    statusBarItem = vscode.window.createStatusBarItem(
      vscode.StatusBarAlignment.Right,
    );
  }

  lastPaint = { status, loading };
  paintStatusBar();

  statusBarItem.show();
  if (status !== undefined) {
    statusBarStatus = status;
  }

  // Guard: only register this listener once. Previously it was registered on
  // every setupStatusBar() call, causing unbounded listener accumulation.
  if (!configListenerRegistered) {
    configListenerRegistered = true;
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration(EXTENSION_NAME)) {
        const enabled = vscode.workspace
          .getConfiguration(EXTENSION_NAME)
          .get<boolean>("enabled");
        if (enabled && statusBarStatus === StatusBarStatus.Paused) {
          // Still repaint: the change may have been to the stats setting, and
          // a paused status bar should honour it too.
          paintStatusBar();
          return;
        }
        setupStatusBar(
          enabled ? StatusBarStatus.Enabled : StatusBarStatus.Disabled,
        );
      }
    });
  }
}

export function getStatusBarStatus(): StatusBarStatus | undefined {
  return statusBarStatus;
}

export function monitorBatteryChanges(battery: Battery): vscode.Disposable {
  return battery.onChangeAC((acConnected: boolean) => {
    const config = vscode.workspace.getConfiguration(EXTENSION_NAME);
    const enabled = config.get<boolean>("enabled");
    if (!!enabled) {
      const pauseOnBattery = config.get<boolean>("pauseOnBattery");
      setupStatusBar(
        acConnected || !pauseOnBattery
          ? StatusBarStatus.Enabled
          : StatusBarStatus.Paused,
      );
    }
  });
}
