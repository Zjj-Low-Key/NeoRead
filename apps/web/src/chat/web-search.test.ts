import { expect, it } from "vitest";
import type { WebSearchConfig } from "@neoread/core";
import { webSearchEnabled } from "./web-search";

it("keeps native search on supported connections only, without a search URL or key", () => {
  const native = { provider: "native", url: "", hasKey: false } as const;
  for (const agent of ["antigravity", "omp", "claude", "codex"])
    expect(webSearchEnabled(agent, native)).toBe(true);
  for (const agent of ["api", "kimi", ""])
    expect(webSearchEnabled(agent, native)).toBe(false);
});

it.each(["api", "codex", "claude", "kimi", "antigravity", "omp"])(
  "enables public search for %s unless explicitly turned off after upgrade",
  (provider) => {
    const config: WebSearchConfig = {
      provider: "deepseek",
      url: "https://search.example/v1",
      hasKey: true,
    };
    expect(webSearchEnabled(provider)).toBe(true);
    expect(webSearchEnabled(provider, config)).toBe(true);
    expect(webSearchEnabled(provider, { ...config, provider: "" })).toBe(true);
    for (const fallback of ["auto", "deepseek", "keenable"] as const) {
      expect(
        webSearchEnabled(provider, {
          provider: fallback,
          url: "",
          hasKey: false,
        }),
      ).toBe(true);
    }
    expect(webSearchEnabled(provider, { ...config, provider: "off" })).toBe(
      false,
    );
  },
);

it("does not enable web tools without a chat provider", () => {
  expect(webSearchEnabled("")).toBe(false);
});
