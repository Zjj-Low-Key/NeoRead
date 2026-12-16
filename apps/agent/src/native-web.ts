import type { AgentEvent } from "./runtime";

type Source = { title?: string; url: string };
type Block = {
  id: string;
  type: string;
  name?: string;
  tool_use_id?: string;
  input?: { query?: string };
  content?: Source[] | { type: string };
};
type ProviderEvent = {
  type: string;
  item?: {
    id: string;
    type: string;
    status?: string;
    action?: {
      query?: string;
      queries?: string[];
      url?: string;
      sources?: Source[];
    };
  };
  annotation?: { type: string; url?: string; title?: string };
  index?: number;
  content_block?: Block;
  delta?: { partial_json?: string };
};

// Hosted tools execute upstream, not via the local function-call loop. Do not
// expose the raw provider event (it may include credentials or private text).
export function nativeWeb(
  provider: string | undefined,
  emit: (e: AgentEvent) => void,
) {
  if (provider !== "openai" && provider !== "anthropic")
    throw new Error("当前连接不支持原生搜索");
  const partial = new Map<number, { id: string; json: string }>();
  let searchID: string | undefined;
  function notify(
    id: string,
    status: string,
    query?: string,
    url?: string,
    sources?: Source[],
  ) {
    emit({
      type: "native_web",
      nativeWeb: {
        id,
        status,
        query,
        url,
        sources: sources
          ?.filter((s) => typeof s.url === "string")
          .map(({ title, url }) => ({ title, url })),
      },
    });
  }
  return {
    payload(value: unknown) {
      const body = value as {
        tools?: unknown[];
        include?: string[];
        instructions?: string;
      };
      if (provider === "openai") {
        // Pi replays function results but not hosted search calls. After a
        // web_fetch, don't make the model search again to satisfy the same turn.
        if (searchID) {
          body.instructions =
            (body.instructions ?? "") +
            "\n本轮已完成原生搜索。若已有所需网页证据，直接回答，勿因历史中没有搜索调用而重复检索。";
        }
        (body.tools ??= []).push({
          type: "web_search",
          external_web_access: true,
        });
        (body.include ??= []).push("web_search_call.action.sources");
      } else {
        (body.tools ??= []).push({
          type: "web_search_20250305",
          name: "web_search",
        });
      }
      return body;
    },
    event(value: unknown) {
      const {
        type,
        item,
        annotation,
        content_block: block,
        index,
        delta,
      } = value as ProviderEvent;
      if (
        item?.type === "web_search_call" &&
        (type === "response.output_item.added" ||
          type === "response.output_item.done")
      ) {
        const action = item.action;
        const status =
          type === "response.output_item.added"
            ? "running"
            : item.status === "completed"
              ? "completed"
              : "failed";
        if (status === "completed" && !action?.url) searchID = item.id;
        notify(
          item.id,
          status,
          action?.query ?? action?.queries?.join(" · "),
          action?.url,
          action?.sources,
        );
      } else if (
        type === "response.output_text.annotation.added" &&
        searchID &&
        annotation?.type === "url_citation" &&
        annotation.url
      ) {
        notify(searchID, "completed", undefined, undefined, [
          { url: annotation.url, title: annotation.title },
        ]);
      } else if (
        type === "content_block_start" &&
        block?.type === "server_tool_use" &&
        block.name === "web_search" &&
        index !== undefined
      ) {
        partial.set(index, { id: block.id, json: "" });
        notify(block.id, "running", block.input?.query);
      } else if (index !== undefined && partial.has(index)) {
        const tool = partial.get(index)!;
        if (type === "content_block_delta" && delta?.partial_json)
          tool.json += delta.partial_json;
        if (type === "content_block_stop") {
          partial.delete(index);
          if (tool.json) {
            try {
              const query = JSON.parse(tool.json).query;
              if (typeof query === "string") notify(tool.id, "running", query);
            } catch {
              /* incomplete tool input */
            }
          }
        }
      } else if (
        type === "content_block_start" &&
        block?.type === "web_search_tool_result" &&
        block.tool_use_id
      ) {
        if (Array.isArray(block.content))
          notify(
            block.tool_use_id,
            "completed",
            undefined,
            undefined,
            block.content,
          );
        else notify(block.tool_use_id, "failed");
      }
    },
  };
}
