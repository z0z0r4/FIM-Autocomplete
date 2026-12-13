import { describe, expect, it } from "vitest";

import { AutocompleteStats } from "./AutocompleteStats";
import { AutocompleteOutcome } from "./types";

const outcome = (over: Partial<AutocompleteOutcome> = {}) =>
  ({
    time: 100,
    numLines: 2,
    cacheHit: false,
    modelProvider: "ollama",
    modelName: "granite4.1:3b",
    ...over,
  }) as AutocompleteOutcome;

describe("AutocompleteStats", () => {
  it("reports zeros before anything happens", () => {
    const s = new AutocompleteStats().summarize();
    expect(s.shown).toBe(0);
    expect(s.acceptanceRate).toBe(0);
    expect(s.latencyP50).toBe(0);
  });

  it("counts partial accepts as accepted", () => {
    // Taking a word of a suggestion means it helped.
    const stats = new AutocompleteStats();
    stats.record(outcome(), "accepted");
    stats.record(outcome(), "partial");
    stats.record(outcome(), "rejected");
    stats.record(outcome(), "rejected");

    const s = stats.summarize();
    expect(s.shown).toBe(4);
    expect(s.accepted).toBe(1);
    expect(s.partial).toBe(1);
    expect(s.acceptanceRate).toBe(0.5);
  });

  it("excludes cache hits from latency", () => {
    // A cache hit measures the cache, not the model.
    const stats = new AutocompleteStats();
    stats.record(outcome({ time: 1, cacheHit: true }), "accepted");
    stats.record(outcome({ time: 500 }), "accepted");
    expect(stats.summarize().latencyP50).toBe(500);
  });

  it("reports cache hit rate over everything shown", () => {
    const stats = new AutocompleteStats();
    stats.record(outcome({ cacheHit: true }), "accepted");
    stats.record(outcome({ cacheHit: false }), "rejected");
    expect(stats.summarize().cacheHitRate).toBe(0.5);
  });

  it("breaks results down by model, busiest first", () => {
    const stats = new AutocompleteStats();
    stats.record(outcome({ modelName: "a" }), "accepted");
    stats.record(outcome({ modelName: "a" }), "rejected");
    stats.record(outcome({ modelName: "b" }), "accepted");
    stats.record(outcome({ modelName: "b" }), "accepted");
    stats.record(outcome({ modelName: "b" }), "accepted");

    const byModel = stats.summarize().byModel;
    expect(byModel[0].model).toBe("ollama/b");
    expect(byModel[0].acceptanceRate).toBe(1);
    expect(byModel[1].acceptanceRate).toBe(0.5);
  });

  it("keeps memory bounded", () => {
    const stats = new AutocompleteStats();
    for (let i = 0; i < 2000; i++) {
      stats.record(outcome(), "accepted");
    }
    expect(stats.size).toBe(500);
    expect(stats.summarize().shown).toBe(500);
  });

  it("stores no prompt, completion or file path", () => {
    const stats = new AutocompleteStats();
    stats.record(
      outcome({
        prompt: "SECRET PROMPT",
        completion: "SECRET COMPLETION",
        filepath: "file:///secret/path.ts",
      } as Partial<AutocompleteOutcome>),
      "accepted",
    );
    const serialized = JSON.stringify((stats as any).records);
    expect(serialized).not.toContain("SECRET");
    expect(serialized).not.toContain("secret/path");
  });

  it("tracks API requests and server-reported token usage without estimating missing usage", () => {
    const stats = new AutocompleteStats();
    stats.recordApiRequest({
      model: "deepseek/deepseek-coder",
      status: "success",
      usage: {
        promptTokens: 1000,
        completionTokens: 100,
        promptTokensDetails: { cachedTokens: 400 },
      },
    });
    stats.recordApiRequest({
      model: "deepseek/deepseek-coder",
      status: "success",
      usage: {
        promptTokens: 600,
        completionTokens: 50,
      },
    });
    // Provider did not return usage (e.g. cancelled or unsupported): must not be estimated
    stats.recordApiRequest({
      model: "deepseek/deepseek-coder",
      status: "cancelled",
    });
    stats.recordApiRequest({
      model: "deepseek/deepseek-coder",
      status: "error",
    });

    const s = stats.summarize();
    expect(s.api).toEqual({
      requests: 4,
      requestsSucceeded: 2,
      requestsCancelled: 1,
      requestsErrored: 1,
      requestsWithUsage: 2,
      promptTokens: 1600,
      completionTokens: 150,
      totalTokens: 1750,
      cachedPromptTokens: 400,
      promptCacheHitRate: 0.25,
      meanPromptTokens: 800,
      meanCompletionTokens: 75,
      latencyP50: 0,
      latencyP90: 0,
    });
    expect(s.byModel).toHaveLength(1);
    expect(s.byModel[0]).toMatchObject({
      model: "deepseek/deepseek-coder",
      shown: 0,
      requests: 4,
      requestsSucceeded: 2,
      requestsCancelled: 1,
      requestsErrored: 1,
      requestsWithUsage: 2,
      promptTokens: 1600,
      completionTokens: 150,
      cachedPromptTokens: 400,
      promptCacheHitRate: 0.25,
    });
  });

  it("captures LLM interactions via createLlmLogger", () => {
    const stats = new AutocompleteStats();
    const logger = stats.createLlmLogger();

    const okLog = logger.createInteractionLog();
    okLog.logItem({
      kind: "startFim",
      prefix: "a",
      suffix: "b",
      options: { model: "codestral" } as any,
      provider: "mistral",
    });
    okLog.logItem({
      kind: "success",
      promptTokens: 999, // local estimate from BaseLLM: must be ignored
      generatedTokens: 88,
      thinkingTokens: 0,
      usage: { promptTokens: 500, completionTokens: 40 },
    });

    const noUsageLog = logger.createInteractionLog();
    noUsageLog.logItem({
      kind: "startComplete",
      prompt: "x",
      options: { model: "codestral" } as any,
      provider: "mistral",
    });
    noUsageLog.logItem({
      kind: "cancel",
      promptTokens: 999, // local estimate: must be ignored when usage is undefined
      generatedTokens: 12,
      thinkingTokens: 0,
      usage: undefined,
    });

    const s = stats.summarize();
    expect(s.api.requests).toBe(2);
    expect(s.api.requestsSucceeded).toBe(1);
    expect(s.api.requestsCancelled).toBe(1);
    expect(s.api.requestsWithUsage).toBe(1);
    expect(s.api.promptTokens).toBe(500);
    expect(s.api.completionTokens).toBe(40);
  });

  it("clears both completion records and API counters", () => {
    const stats = new AutocompleteStats();
    stats.record(outcome(), "accepted");
    stats.recordApiRequest({
      model: "ollama/granite4.1:3b",
      status: "success",
      usage: { promptTokens: 100, completionTokens: 10 },
    });
    stats.clear();

    const s = stats.summarize();
    expect(s.shown).toBe(0);
    expect(s.api.requests).toBe(0);
    expect(s.api.totalTokens).toBe(0);
    expect(s.byModel).toHaveLength(0);
  });
});
