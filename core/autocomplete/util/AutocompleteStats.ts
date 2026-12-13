import type { ILLMLogger, Usage } from "../../index";
import type { AutocompleteOutcome } from "./types";

/**
 * How many completions to remember. Enough to make a rate meaningful over a
 * working session, small enough that the whole thing stays a rounding error in
 * memory (each record is a handful of numbers, not the completion text).
 */
const MAX_RECORDS = 500;

export type CompletionVerdict = "accepted" | "partial" | "rejected";
export type ApiRequestStatus = "success" | "cancelled" | "error";

export interface ApiRequestRecord {
  model: string;
  status: ApiRequestStatus;
  /** Server-reported usage only; omit when the provider did not return usage. */
  usage?: Usage;
  /** Wall-clock request duration in ms, when observed. */
  latencyMs?: number;
}

interface CompletionRecord {
  verdict: CompletionVerdict;
  timeMs: number;
  numLines: number;
  cacheHit: boolean;
  model: string;
  confidence?: number;
}

interface ApiCounters {
  requests: number;
  requestsSucceeded: number;
  requestsCancelled: number;
  requestsErrored: number;
  requestsWithUsage: number;
  promptTokens: number;
  completionTokens: number;
  cachedPromptTokens: number;
}

function emptyApiCounters(): ApiCounters {
  return {
    requests: 0,
    requestsSucceeded: 0,
    requestsCancelled: 0,
    requestsErrored: 0,
    requestsWithUsage: 0,
    promptTokens: 0,
    completionTokens: 0,
    cachedPromptTokens: 0,
  };
}

function addApiRecord(target: ApiCounters, record: ApiRequestRecord) {
  target.requests++;
  if (record.status === "success") {
    target.requestsSucceeded++;
  } else if (record.status === "cancelled") {
    target.requestsCancelled++;
  } else {
    target.requestsErrored++;
  }

  if (record.usage) {
    target.requestsWithUsage++;
    target.promptTokens += record.usage.promptTokens;
    target.completionTokens += record.usage.completionTokens;
    const cached = record.usage.promptTokensDetails?.cachedTokens;
    if (typeof cached === "number" && cached > 0) {
      target.cachedPromptTokens += cached;
    }
  }
}

export interface ApiUsageSummary {
  requests: number;
  requestsSucceeded: number;
  requestsCancelled: number;
  requestsErrored: number;
  /** Requests for which the server actually returned token usage. */
  requestsWithUsage: number;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  cachedPromptTokens: number;
  /** Share of prompt tokens served from provider prompt cache (0..1). */
  promptCacheHitRate: number;
  meanPromptTokens: number;
  meanCompletionTokens: number;
  latencyP50: number;
  latencyP90: number;
}

export interface ModelStatsSummary {
  model: string;
  shown: number;
  acceptanceRate: number;
  requests: number;
  requestsSucceeded: number;
  requestsCancelled: number;
  requestsErrored: number;
  requestsWithUsage: number;
  promptTokens: number;
  completionTokens: number;
  cachedPromptTokens: number;
  promptCacheHitRate: number;
}

export interface AutocompleteStatsSummary {
  shown: number;
  accepted: number;
  partial: number;
  rejected: number;
  /** Accepted, in full or in part, as a share of completions shown. */
  acceptanceRate: number;
  cacheHitRate: number;
  latencyP50: number;
  latencyP90: number;
  meanLines: number;
  api: ApiUsageSummary;
  byModel: ModelStatsSummary[];
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) {
    return 0;
  }
  const index = Math.min(
    sorted.length - 1,
    Math.floor((p / 100) * sorted.length),
  );
  return sorted[index];
}

/**
 * Local-only record of how completions fared and what API requests were made.
 *
 * Deliberately nothing more than a bounded in-memory buffer plus session API
 * counters: it holds no prompts, no completion text and no file paths, and
 * nothing here is sent anywhere. The point is to answer "is this model actually
 * helping me" from the user's own session, not to collect anything.
 */
export class AutocompleteStats {
  private records: CompletionRecord[] = [];
  private apiTotals: ApiCounters = emptyApiCounters();
  private apiByModel = new Map<string, ApiCounters>();
  private apiLatencies: number[] = [];
  private listeners = new Set<() => void>();

  /**
   * Subscribe to changes in the tally. Returns an unsubscribe function.
   *
   * Exists so a live display can repaint exactly when a number moves. Polling
   * would be the obvious alternative and is worse: a rejection is only recorded
   * ten seconds after the suggestion was shown, so a poll interval fast enough
   * to look live would be running constantly for the sake of one event.
   */
  public onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private notify() {
    for (const listener of this.listeners) {
      listener();
    }
  }

  public record(outcome: AutocompleteOutcome, verdict: CompletionVerdict) {
    this.records.push({
      verdict,
      timeMs: outcome.time ?? 0,
      numLines: outcome.numLines ?? 0,
      cacheHit: !!outcome.cacheHit,
      model: `${outcome.modelProvider}/${outcome.modelName}`,
      confidence: outcome.confidence?.score,
    });
    if (this.records.length > MAX_RECORDS) {
      this.records.shift();
    }
    this.notify();
  }

  public recordApiRequest(record: ApiRequestRecord) {
    addApiRecord(this.apiTotals, record);
    let modelCounters = this.apiByModel.get(record.model);
    if (!modelCounters) {
      modelCounters = emptyApiCounters();
      this.apiByModel.set(record.model, modelCounters);
    }
    addApiRecord(modelCounters, record);
    if (
      record.status === "success" &&
      typeof record.latencyMs === "number" &&
      record.latencyMs >= 0
    ) {
      this.apiLatencies.push(record.latencyMs);
      if (this.apiLatencies.length > MAX_RECORDS) {
        this.apiLatencies.shift();
      }
    }
    this.notify();
  }

  /**
   * Returns an ILLMLogger that records every underlying LLM request (success,
   * cancelled, or errored) and any server-reported token usage into this tally.
   */
  public createLlmLogger(): ILLMLogger {
    return {
      createInteractionLog: () => {
        let model = "";
        let startedAt = Date.now();
        let recorded = false;
        return {
          logItem: (item) => {
            if (
              item.kind === "startFim" ||
              item.kind === "startComplete" ||
              item.kind === "startChat"
            ) {
              model = `${item.provider}/${item.options.model}`;
              startedAt = Date.now();
            } else if (
              !recorded &&
              (item.kind === "success" ||
                item.kind === "cancel" ||
                item.kind === "error")
            ) {
              recorded = true;
              const status: ApiRequestStatus =
                item.kind === "cancel" ? "cancelled" : item.kind;
              this.recordApiRequest({
                model: model || "unknown",
                status,
                usage: item.usage,
                latencyMs: Date.now() - startedAt,
              });
            }
          },
        };
      },
    };
  }

  public clear() {
    this.records = [];
    this.apiTotals = emptyApiCounters();
    this.apiByModel.clear();
    this.apiLatencies = [];
    this.notify();
  }

  public get size() {
    return this.records.length;
  }

  public summarize(): AutocompleteStatsSummary {
    const shown = this.records.length;
    const accepted = this.records.filter(
      (r) => r.verdict === "accepted",
    ).length;
    const partial = this.records.filter((r) => r.verdict === "partial").length;
    const rejected = this.records.filter(
      (r) => r.verdict === "rejected",
    ).length;

    // Latency is only meaningful for completions the model actually produced.
    const latencies = this.records
      .filter((r) => !r.cacheHit)
      .map((r) => r.timeMs)
      .sort((a, b) => a - b);

    const byModelMap = new Map<string, { shown: number; good: number }>();
    for (const r of this.records) {
      const entry = byModelMap.get(r.model) ?? { shown: 0, good: 0 };
      entry.shown++;
      if (r.verdict !== "rejected") {
        entry.good++;
      }
      byModelMap.set(r.model, entry);
    }

    const allModels = new Set<string>([
      ...byModelMap.keys(),
      ...this.apiByModel.keys(),
    ]);

    const byModel: ModelStatsSummary[] = [...allModels]
      .map((model) => {
        const comp = byModelMap.get(model) ?? { shown: 0, good: 0 };
        const api = this.apiByModel.get(model) ?? emptyApiCounters();
        return {
          model,
          shown: comp.shown,
          acceptanceRate: comp.shown === 0 ? 0 : comp.good / comp.shown,
          requests: api.requests,
          requestsSucceeded: api.requestsSucceeded,
          requestsCancelled: api.requestsCancelled,
          requestsErrored: api.requestsErrored,
          requestsWithUsage: api.requestsWithUsage,
          promptTokens: api.promptTokens,
          completionTokens: api.completionTokens,
          cachedPromptTokens: api.cachedPromptTokens,
          promptCacheHitRate:
            api.promptTokens === 0
              ? 0
              : api.cachedPromptTokens / api.promptTokens,
        };
      })
      .sort((a, b) => b.requests - a.requests || b.shown - a.shown);

    const t = this.apiTotals;
    const sortedApiLatencies = [...this.apiLatencies].sort((a, b) => a - b);
    const api: ApiUsageSummary = {
      requests: t.requests,
      requestsSucceeded: t.requestsSucceeded,
      requestsCancelled: t.requestsCancelled,
      requestsErrored: t.requestsErrored,
      requestsWithUsage: t.requestsWithUsage,
      promptTokens: t.promptTokens,
      completionTokens: t.completionTokens,
      totalTokens: t.promptTokens + t.completionTokens,
      cachedPromptTokens: t.cachedPromptTokens,
      promptCacheHitRate:
        t.promptTokens === 0 ? 0 : t.cachedPromptTokens / t.promptTokens,
      meanPromptTokens:
        t.requestsWithUsage === 0 ? 0 : t.promptTokens / t.requestsWithUsage,
      meanCompletionTokens:
        t.requestsWithUsage === 0
          ? 0
          : t.completionTokens / t.requestsWithUsage,
      latencyP50: percentile(sortedApiLatencies, 50),
      latencyP90: percentile(sortedApiLatencies, 90),
    };

    return {
      shown,
      accepted,
      partial,
      rejected,
      acceptanceRate: shown === 0 ? 0 : (accepted + partial) / shown,
      cacheHitRate:
        shown === 0 ? 0 : this.records.filter((r) => r.cacheHit).length / shown,
      latencyP50: percentile(latencies, 50),
      latencyP90: percentile(latencies, 90),
      meanLines:
        shown === 0
          ? 0
          : this.records.reduce((sum, r) => sum + r.numLines, 0) / shown,
      api,
      byModel,
    };
  }
}
