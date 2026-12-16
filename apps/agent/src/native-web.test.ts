import { test, expect } from "vitest";
import { nativeWeb } from "./native-web";

test("hosted web search preserves document tools and only trusts provider events", () => {
  const events: unknown[] = [];
  const web = nativeWeb("openai", (e) => events.push(e.nativeWeb));
  const doc = { name: "read_passage", type: "function" };
  expect(web.payload({ tools: [doc] }).tools).toEqual([
    doc,
    { type: "web_search", external_web_access: true },
  ]);
  web.event({
    type: "response.output_text.delta",
    delta: "https://unverified.invalid",
  });
  web.event({
    type: "response.output_item.done",
    item: {
      id: "ws1",
      type: "web_search_call",
      status: "completed",
      action: {
        query: "vision",
        sources: [{ url: "https://example.com", opaque: "hidden" }],
      },
    },
  });
  expect(events).toEqual([
    {
      id: "ws1",
      query: "vision",
      status: "completed",
      sources: [{ url: "https://example.com" }],
    },
  ]);
});

test("Claude provider keeps queries but never counts error results as reads", () => {
  const events: unknown[] = [];
  const web = nativeWeb("anthropic", (e) => events.push(e.nativeWeb));
  expect(web.payload({}).tools).toEqual([
    { type: "web_search_20250305", name: "web_search" },
  ]);
  web.event({
    type: "content_block_start",
    index: 1,
    content_block: { type: "server_tool_use", id: "tool1", name: "web_search" },
  });
  web.event({
    type: "content_block_delta",
    index: 1,
    delta: { partial_json: '{"query":"research"}' },
  });
  web.event({ type: "content_block_stop", index: 1 });
  web.event({
    type: "content_block_start",
    index: 2,
    content_block: {
      type: "web_search_tool_result",
      tool_use_id: "tool1",
      content: { type: "web_search_tool_result_error" },
    },
  });
  expect(events.slice(1)).toEqual([
    { id: "tool1", query: "research", status: "running" },
    { id: "tool1", status: "failed" },
  ]);
  web.event({
    type: "content_block_start",
    index: 3,
    content_block: {
      type: "web_search_tool_result",
      tool_use_id: "tool2",
      content: [
        {
          type: "web_search_result",
          url: "https://example.org",
          title: "research",
          encrypted_content: "not for display",
        },
      ],
    },
  });
  expect(events.at(-1)).toEqual({
    id: "tool2",
    status: "completed",
    sources: [{ url: "https://example.org", title: "research" }],
  });
});
