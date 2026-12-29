import type { WebSearchConfig } from "@neoread/core";

export function supportsNativeSearch(agent: string) {
  return ["codex", "claude", "antigravity", "omp"].includes(agent);
}

/** Native never falls back to public services. Legacy settings default to auto. */
export function webSearchEnabled(provider: string, config?: WebSearchConfig) {
  if (config?.provider === "native") return supportsNativeSearch(provider);
  return !!provider && config?.provider !== "off";
}
