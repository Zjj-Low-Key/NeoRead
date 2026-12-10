import { expect, it, vi } from "vitest";
import { generateStudyNote } from "./generate";

it("does not release a guide that invents a source despite a correction turn", async () => {
  const ref = "https://example.edu/math/lecture";
  const request = vi.fn<typeof fetch>(async (target, init) => {
    if (String(target).includes("/search/")) {
      const { query } = JSON.parse(String(init?.body));
      return Response.json({ results: query.includes("university lecture") ? [{ url: ref }] : [] });
    }
    return Response.json({ results: [{ url: ref, content: "Read the original mathematical evidence. ".repeat(90) }] });
  });
  const write = vi.fn(async () => JSON.stringify({ url: "https://arxiv.org/abs/2612.99999" }));
  await expect(generateStudyNote({
    kind: "math", date: "2026-12-09",
    recent: [], signal: new AbortController().signal, request, update: () => {}, write,
  })).rejects.toThrow("未读取的原文");
  expect(write).toHaveBeenCalledTimes(2);
});
