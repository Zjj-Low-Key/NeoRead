import type { WebSearchConfig } from "@neoread/core";

export function supportsNativeSearch(agent: string) {
  return ["codex", "claude", "antigravity", "omp"].includes(agent);
}

/** A request captures the saved permission; there is no per-composer toggle. */
export function webSearchEnabled(provider: string, config?: WebSearchConfig) {
  if (!config) return false;
  if (config.provider === "native") return supportsNativeSearch(provider);
  if (!provider || !config.url) return false;
  // Keenable answers without a key; the optional key only lifts rate limits.
  if (config.provider === "keenable") return true;
  return config.provider === "deepseek" && config.hasKey;
}
