import { useEffect, useMemo, useRef, useState } from "react";
import { api, type PublicationCandidate } from "@neoread/api";
import type { Document } from "@neoread/core";
import { Button } from "@neoread/ui/components/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@neoread/ui/components/dialog";
import { Input } from "@neoread/ui/components/input";
import { ExternalLink, Loader2 } from "lucide-react";
import { openExternalLink } from "../reading-links";
import { refreshLibrary } from "../store";
import { isPreprintVenue } from "./format";

type Paper = Pick<Document, "id" | "title" | "type" | "metadata">;

// An arXiv import can acquire a conference venue without losing its preprint type.
function publicationQueue(papers: readonly Paper[]) {
  const eligible: Paper[] = [];
  let skipped = 0;
  for (const paper of papers) {
    if (paper.type !== "pdf") continue;
    const { venue, venueShort } = paper.metadata;
    const source = venue?.trim() || venueShort?.trim();
    if (
      !source ||
      isPreprintVenue(source) ||
      /^(?:unknown|n\/a|未发表|未知|[-—]+)$/i.test(source)
    )
      eligible.push(paper);
    else skipped++;
  }
  return { eligible, skipped };
}
type Row = {
  id: string;
  title: string;
  candidate?: PublicationCandidate;
  result?: string;
  error?: string;
};
type Scan = {
  total: number;
  checked: number;
  current: number;
  missing: number;
  rows: Row[];
};
type Filter = "all" | "pdf" | "metadata" | "errors";
const empty = (): Scan => ({
  total: 0,
  checked: 0,
  current: 0,
  missing: 0,
  rows: [],
});
const fields: Record<string, string> = {
  title: "题名",
  author: "作者",
  creators: "作者",
  itemType: "类型",
  venue: "发表来源",
  venueShort: "来源简称",
  date: "出版日期",
  doi: "DOI",
  url: "链接",
  publisher: "出版社",
  volume: "卷",
  issue: "期",
  pages: "页码",
};
const kinds: Record<string, string> = {
  preprint: "预印本",
  conference: "会议论文",
  journal: "期刊论文",
};
const valueLabel = (key: string, value: string) =>
  (key === "itemType" && kinds[value]) || value || "（空）";
const errorText = (error: unknown) =>
  error instanceof Error ? error.message : "请求未完成，请重新检查。";

export function PublicationReviewDialog({
  papers,
  onClose,
}: {
  papers: readonly Paper[];
  onClose: () => void;
}) {
  const [scan, setScan] = useState<Scan>(empty);
  const [phase, setPhase] = useState<
    "idle" | "checking" | "review" | "applying"
  >("idle");
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const [filter, setFilter] = useState<Filter>("all");
  const [search, setSearch] = useState("");
  const [notice, setNotice] = useState("");
  const [applying, setApplying] = useState("");
  const operation = useRef<AbortController | null>(null);
  useEffect(() => () => operation.current?.abort(), []);
  const { eligible, skipped } = useMemo(
    () => publicationQueue(papers),
    [papers],
  );
  const busy = phase === "checking" || phase === "applying";
  const query = search.trim().toLocaleLowerCase();
  const visible = scan.rows.filter(({ title, candidate: c, error }) => {
    if (filter === "errors" ? !error : !c) return false;
    if ((filter === "pdf" && !c?.pdf) || (filter === "metadata" && c?.pdf))
      return false;
    return (
      !query ||
      [title, c?.title, c?.venue, c?.date, c?.doi].some((v) =>
        v?.toLocaleLowerCase().includes(query),
      )
    );
  });
  const available = visible.filter((r) => r.candidate && !r.result && !r.error);
  const chosen = available.filter((r) => selected.has(r.id));
  const failures = scan.rows.reduce((n, r) => n + Number(!!r.error), 0);

  async function check() {
    if (operation.current || !eligible.length) return;
    const controller = new AbortController();
    operation.current = controller;
    setPhase("checking");
    setScan({ ...empty(), total: eligible.length });
    setSelected(new Set());
    setNotice("");
    setFilter("all");
    setSearch("");
    let next = 0;
    async function worker() {
      while (!controller.signal.aborted && next < eligible.length) {
        const doc = eligible[next++];
        let row: Row | undefined,
          current = 0,
          missing = 0;
        try {
          const reply = await api.checkPublication(doc.id, controller.signal);
          if (reply.status === "current") current = 1;
          else if (reply.status === "not-found") missing = 1;
          else if (reply.status === "candidate" && reply.candidate)
            row = { id: doc.id, title: doc.title, candidate: reply.candidate };
          else
            row = {
              id: doc.id,
              title: doc.title,
              error: reply.message || "来源暂时不可用，请稍后再查。",
            };
        } catch (e) {
          row = { id: doc.id, title: doc.title, error: errorText(e) };
        }
        if (controller.signal.aborted) return;
        setScan((old) => ({
          ...old,
          checked: old.checked + 1,
          current: old.current + current,
          missing: old.missing + missing,
          rows: row ? [...old.rows, row] : old.rows,
        }));
      }
    }
    // A bounded number of local requests also bounds work against publication registries.
    try {
      await Promise.all(
        Array.from({ length: Math.min(2, eligible.length) }, worker),
      );
    } finally {
      if (operation.current === controller) {
        operation.current = null;
        if (!controller.signal.aborted) setPhase("review");
      }
    }
  }
  function stop() {
    operation.current?.abort();
    operation.current = null;
    setPhase("review");
    setNotice("检查已停止。已查到的候选仍可筛选，未检查的论文没有改动。");
  }
  function toggle(ids: string[], on: boolean) {
    setSelected((prev) => {
      const result = new Set(prev);
      for (const id of ids) {
        if (on) result.add(id);
        else result.delete(id);
      }
      return result;
    });
  }
  async function apply() {
    if (operation.current || !chosen.length) return;
    const controller = new AbortController();
    operation.current = controller;
    setPhase("applying");
    setNotice("");
    let changed = 0,
      pdfs = 0,
      unchanged = 0,
      failed = 0;
    const update = (id: string, patch: Partial<Row>) =>
      setScan((old) => ({
        ...old,
        rows: old.rows.map((r) => (r.id === id ? { ...r, ...patch } : r)),
      }));
    try {
      // Snapshot only checked, currently visible candidates. A filtered-out selection is never submitted.
      for (const row of chosen) {
        if (controller.signal.aborted) break;
        setApplying(row.title);
        try {
          const v = await api.applyPublication(row.id, row.candidate!.token);
          if (v.updated) changed++;
          else unchanged++;
          if (v.pdfReplaced) pdfs++;
          update(row.id, {
            result:
              v.message ||
              (v.pdfReplaced
                ? "已更换主 PDF，暂缓解析"
                : v.updated
                  ? "书目已更新，主 PDF 未变"
                  : "已是本次确认的版本"),
          });
        } catch (e) {
          failed++;
          update(row.id, { error: errorText(e) });
        }
      }
      // A response can be lost after a commit; refresh even if a request reported an error.
      let refreshError = "";
      try {
        await refreshLibrary();
      } catch (e) {
        refreshError = ` 文库刷新未完成：${errorText(e)}`;
      }
      if (!controller.signal.aborted) {
        setNotice(
          `已更新 ${changed} 篇（更换主 PDF ${pdfs} 篇）${unchanged ? `，已是当前版本 ${unchanged} 篇` : ""}。${failed ? `${failed} 篇未确认成功，请查看原因并重新检查。` : ""}${refreshError}`,
        );
        toggle(
          chosen.map((r) => r.id),
          false,
        );
      }
    } finally {
      operation.current = null;
      if (!controller.signal.aborted) {
        setApplying("");
        setPhase("review");
      }
    }
  }

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && phase !== "applying") {
          operation.current?.abort();
          onClose();
        }
      }}
    >
      <DialogContent
        className="flex max-h-[85dvh] flex-col gap-3 overflow-hidden sm:max-w-3xl"
        data-tour="publication-review"
      >
        <DialogHeader>
          <DialogTitle>检查正式发表来源</DialogTitle>
          <DialogDescription>
            只检查缺少出处或仅有预印本来源的
            PDF。检查不会改动文库；确认后仅更新勾选的论文，保留笔记和批注，不自动解析或翻译。
          </DialogDescription>
        </DialogHeader>
        <div className="flex flex-wrap items-center gap-3">
          {phase === "checking" ? (
            <Button variant="outline" onClick={stop}>
              停止检查
            </Button>
          ) : (
            <Button
              variant="outline"
              disabled={busy || !eligible.length}
              onClick={() => void check()}
            >
              {phase === "idle" ? "开始检查" : "重新检查"}
            </Button>
          )}
          <span className="text-sm text-muted-foreground" role="status">
            {phase === "idle"
              ? `${eligible.length ? `待检查 ${eligible.length} 篇` : "暂无需要检查的论文"} · 已跳过 ${skipped} 篇有正式出处的论文`
              : `已检查 ${scan.checked} / ${scan.total} 篇 · 候选 ${scan.rows.filter((r) => r.candidate).length} · 无需更新 ${scan.current} · 未找到 ${scan.missing} · 未完成 ${failures}`}
          </span>
        </div>
        {phase !== "idle" && (
          <>
            <div className="flex flex-wrap gap-2">
              <Input
                className="min-w-36 flex-1"
                aria-label="搜索发表候选"
                placeholder="搜索论文、会议、期刊、年份或 DOI"
                value={search}
                disabled={phase === "applying"}
                onChange={(e) => setSearch(e.target.value)}
              />
              <select
                aria-label="筛选发表候选"
                className="rounded-md border border-input bg-background px-2 text-sm"
                value={filter}
                disabled={phase === "applying"}
                onChange={(e) => setFilter(e.target.value as Filter)}
              >
                <option value="all">全部候选</option>
                <option value="pdf">有正式 PDF 来源</option>
                <option value="metadata">仅书目信息</option>
                <option value="errors">未完成（{failures}）</option>
              </select>
            </div>
            <div
              className="min-h-20 overflow-y-auto rounded-lg border"
              aria-label="发表检查结果"
            >
              {!visible.length && (
                <p className="p-4 text-sm text-muted-foreground">
                  {phase === "checking"
                    ? "正在检查，结果会陆续显示。"
                    : filter === "errors"
                      ? "没有未完成的结果。"
                      : "当前筛选没有候选。未找到出版记录不代表尚未发表。"}
                </p>
              )}
              {visible.map((row) => (
                <article
                  key={row.id}
                  className="space-y-1 border-b p-3 text-sm last:border-b-0"
                >
                  <label className="flex items-start gap-2 font-medium">
                    <input
                      type="checkbox"
                      className="mt-1"
                      checked={
                        selected.has(row.id) && !row.error && !row.result
                      }
                      disabled={
                        busy || !row.candidate || !!row.result || !!row.error
                      }
                      onChange={(e) => toggle([row.id], e.target.checked)}
                    />
                    <span className="min-w-0 break-words">
                      {row.candidate?.title || row.title}
                    </span>
                  </label>
                  {row.candidate && (
                    <div className="ml-5 space-y-1 text-muted-foreground">
                      {row.title !== row.candidate.title && (
                        <div>库中题名：{row.title}</div>
                      )}
                      <p>
                        {row.candidate.venue} · {row.candidate.date}
                        {row.candidate.doi && ` · DOI: ${row.candidate.doi}`}
                      </p>
                      <div className="flex flex-wrap items-center gap-x-3">
                        <span>
                          {row.candidate.pdf
                            ? "有正式 PDF 来源，核验通过才换主文件"
                            : "仅更新书目，保留当前 PDF"}
                        </span>
                        <a
                          className="inline-flex items-center gap-1 text-primary underline"
                          href={row.candidate.evidence}
                          onClick={(e) => {
                            e.preventDefault();
                            openExternalLink(row.candidate!.evidence);
                          }}
                        >
                          查看出版记录
                          <ExternalLink size={12} />
                        </a>
                      </div>
                      {row.candidate.changes.length > 0 && (
                        <details>
                          <summary className="cursor-pointer">
                            书目差异（{row.candidate.changes.length} 项）
                          </summary>
                          <dl className="mt-1 space-y-1 break-words">
                            {row.candidate.changes.map((c) => (
                              <div key={c.field}>
                                <dt className="inline font-medium">
                                  {fields[c.field] || c.field}：
                                </dt>
                                <dd className="inline">
                                  {valueLabel(c.field, c.before)} →{" "}
                                  {valueLabel(c.field, c.after)}
                                </dd>
                              </div>
                            ))}
                          </dl>
                        </details>
                      )}
                    </div>
                  )}
                  {(row.error || row.result) && (
                    <p
                      className={
                        row.error
                          ? "ml-5 text-destructive"
                          : "ml-5 text-primary"
                      }
                    >
                      {row.error || row.result}
                    </p>
                  )}
                </article>
              ))}
            </div>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <label className="flex items-center gap-2 text-sm">
                <input
                  type="checkbox"
                  disabled={busy || !available.length}
                  checked={
                    available.length > 0 && chosen.length === available.length
                  }
                  ref={(el) => {
                    if (el)
                      el.indeterminate =
                        chosen.length > 0 && chosen.length < available.length;
                  }}
                  onChange={(e) =>
                    toggle(
                      available.map((r) => r.id),
                      e.target.checked,
                    )
                  }
                />
                全选当前筛选
              </label>
              <Button
                disabled={busy || !chosen.length}
                onClick={() => void apply()}
              >
                {phase === "applying" ? (
                  <>
                    <Loader2 className="animate-spin" />
                    正在更新
                  </>
                ) : (
                  `更新当前已选（${chosen.length}）`
                )}
              </Button>
            </div>
          </>
        )}
        {(notice || applying) && (
          <p className="text-sm text-muted-foreground" role="status">
            {applying ? `正在更新《${applying}》…` : notice}
          </p>
        )}
      </DialogContent>
    </Dialog>
  );
}
