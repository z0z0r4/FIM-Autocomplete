import type { Usage } from "../../index.js";

/**
 * Extracts a normalized Usage object from raw provider payloads (OpenAI,
 * OpenAI-compatible, DeepSeek, Mistral, Ollama, etc.).
 *
 * Returns undefined unless the server actually reported both prompt and
 * completion token counts -- we deliberately never estimate missing values.
 */
export function extractUsage(raw: unknown): Usage | undefined {
  if (!raw || typeof raw !== "object") {
    return undefined;
  }
  const u = raw as Record<string, any>;

  const promptTokens =
    typeof u.promptTokens === "number"
      ? u.promptTokens
      : typeof u.prompt_tokens === "number"
        ? u.prompt_tokens
        : typeof u.input_tokens === "number"
          ? u.input_tokens
          : undefined;

  const completionTokens =
    typeof u.completionTokens === "number"
      ? u.completionTokens
      : typeof u.completion_tokens === "number"
        ? u.completion_tokens
        : typeof u.output_tokens === "number"
          ? u.output_tokens
          : undefined;

  if (promptTokens === undefined || completionTokens === undefined) {
    return undefined;
  }

  const cachedTokens =
    typeof u.promptTokensDetails?.cachedTokens === "number"
      ? u.promptTokensDetails.cachedTokens
      : typeof u.prompt_tokens_details?.cached_tokens === "number"
        ? u.prompt_tokens_details.cached_tokens
        : typeof u.prompt_cache_hit_tokens === "number"
          ? u.prompt_cache_hit_tokens
          : undefined;

  const cacheWriteTokens =
    typeof u.promptTokensDetails?.cacheWriteTokens === "number"
      ? u.promptTokensDetails.cacheWriteTokens
      : typeof u.cache_creation_input_tokens === "number"
        ? u.cache_creation_input_tokens
        : undefined;

  const usage: Usage = {
    promptTokens,
    completionTokens,
  };

  if (cachedTokens !== undefined || cacheWriteTokens !== undefined) {
    usage.promptTokensDetails = {
      ...(cachedTokens !== undefined ? { cachedTokens } : {}),
      ...(cacheWriteTokens !== undefined ? { cacheWriteTokens } : {}),
    };
  }

  return usage;
}

/**
 * Extracts Usage from an Ollama `/api/generate` final chunk (`done: true`),
 * which reports `prompt_eval_count` and `eval_count` at the top level.
 */
export function extractOllamaUsage(chunk: unknown): Usage | undefined {
  if (!chunk || typeof chunk !== "object") {
    return undefined;
  }
  const j = chunk as Record<string, any>;
  if (
    j.done &&
    typeof j.prompt_eval_count === "number" &&
    typeof j.eval_count === "number"
  ) {
    return {
      promptTokens: j.prompt_eval_count,
      completionTokens: j.eval_count,
    };
  }
  return undefined;
}
