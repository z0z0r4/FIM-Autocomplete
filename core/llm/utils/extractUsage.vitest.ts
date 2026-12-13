import { describe, expect, it } from "vitest";

import { extractOllamaUsage, extractUsage } from "./extractUsage";

describe("extractUsage", () => {
  it("extracts standard OpenAI usage with cached tokens", () => {
    expect(
      extractUsage({
        prompt_tokens: 1200,
        completion_tokens: 80,
        prompt_tokens_details: { cached_tokens: 400 },
      }),
    ).toEqual({
      promptTokens: 1200,
      completionTokens: 80,
      promptTokensDetails: { cachedTokens: 400 },
    });
  });

  it("extracts DeepSeek top-level prompt_cache_hit_tokens", () => {
    expect(
      extractUsage({
        prompt_tokens: 900,
        completion_tokens: 45,
        prompt_cache_hit_tokens: 600,
      }),
    ).toEqual({
      promptTokens: 900,
      completionTokens: 45,
      promptTokensDetails: { cachedTokens: 600 },
    });
  });

  it("returns undefined when server omits prompt or completion tokens", () => {
    expect(extractUsage(undefined)).toBeUndefined();
    expect(extractUsage({})).toBeUndefined();
    expect(extractUsage({ prompt_tokens: 100 })).toBeUndefined();
    expect(extractUsage({ completion_tokens: 20 })).toBeUndefined();
  });
});

describe("extractOllamaUsage", () => {
  it("extracts prompt_eval_count and eval_count on done chunk", () => {
    expect(
      extractOllamaUsage({
        done: true,
        prompt_eval_count: 512,
        eval_count: 32,
      }),
    ).toEqual({
      promptTokens: 512,
      completionTokens: 32,
    });
  });

  it("returns undefined for intermediate chunks or missing counts", () => {
    expect(extractOllamaUsage({ done: false, response: "hi" })).toBeUndefined();
    expect(extractOllamaUsage({ done: true })).toBeUndefined();
  });
});
