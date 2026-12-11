import { lazy, memo, Suspense, useEffect, useMemo, useRef, useState } from "react";
import Markdown, { type Components } from "react-markdown";
import remarkMath from "remark-math";
import { remarkLatex } from "../chat/remark-latex";
import { ArrowLeft, ArrowUpRight, BookOpenText, CalendarDays, ChevronLeft, ChevronRight, Download, LayoutGrid, List, MessageCircle, PanelLeft, Sigma } from "lucide-react";
import { Button } from "@neoread/ui/components/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@neoread/ui/components/dropdown-menu";
import { exportCancelled } from "../download";
import { exportStudy } from "./study-export";
import { articleSections, studyAgent, studyLabels, type ResearchItem, type ResearchMedia, type StudyDesktop, type StudyEntry, type StudyKind, type StudyRun } from "../../../../packages/neoread-core/src/research-daily";
import { MessageMarkdown } from "../chat/MessageMarkdown";
import { openExternalLink } from "../reading-links";
import { SearchInput } from "../SearchInput";
import { useResearchOverview } from "./ResearchAgentSettings";
import { ResearchImage } from "./ResearchImage";
import { researchURL } from "./source-link";
import { StudyAssistant } from "./StudyAssistant";
import { StudyDiagramFigure } from "./StudyDiagramFigure";
import "./research.css";

const empty: StudyEntry[] = [];
const phases = { connecting: "准备研习", searching: "查找和阅读原文", importing: "收录 PDF 到文库 · 经典论文", parsing: "等待文库解析正文和图表", writing: "Agent 正在撰写", checking: "校验章节与推导", archiving: "保存笔记" };

const MathFormula = lazy(() => import("../chat/MathFormula"));
const summaryPlugins = [remarkMath, remarkLatex];
const summaryElements = ["code", "strong", "em"];
const summaryComponents: Components = {
  code: ({ className, children }) => {
    if (!className?.includes("math-inline") && !className?.includes("math-display")) return <code>{children}</code>;
    const value = String(children).trimEnd();
    return <Suspense fallback={value}><MathFormula value={value} display={className.includes("math-display")} /></Suspense>;
  },
};
// The same summary appears inside a paragraph and a clickable tile. Keep
// both inline: no nested links, buttons, or paragraphs in the tile.
const StudySummary = memo(function StudySummary({ text }: { text: string }) {
  if (!/[$]|\\[([]/.test(text)) return text;
  return <Markdown remarkPlugins={summaryPlugins} allowedElements={summaryElements} unwrapDisallowed skipHtml components={summaryComponents}>{text}</Markdown>;
});

function Progress({ run }: { run: StudyRun }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (run.state !== "running") return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [run.state]);
  const elapsed = Math.max(0, Math.floor(((run.endedAt ?? now) - run.startedAt) / 1000));
  return <p className="research-status" role={run.state === "failed" ? "alert" : "status"}>{run.message || phases[run.phase]} · {Math.floor(elapsed / 60)} 分 {elapsed % 60} 秒</p>;
}

function Figure({ media, bridge }: { media: ResearchMedia; bridge: StudyDesktop }) {
  const link = researchURL(media.pdfUrl || media.source);
  const pageLink = link && media.pdfUrl && media.pdfPage ? `${link.split("#")[0]}#page=${media.pdfPage}` : link;
  return <figure className="research-figure">
    <figcaption><span><strong>{media.label}</strong>{media.caption}</span>{pageLink && <button className="research-link" onClick={() => openExternalLink(pageLink)}>{media.pdfPage ? `原文第 ${media.pdfPage} 页 ↗` : "核对原文 ↗"}</button>}</figcaption>
    {media.src && <ResearchImage bridge={bridge} source={media.src} alt={media.caption || media.label} />}
    {!!media.rows?.length && <div className="research-table"><table>
      {!!media.headers?.length && <thead><tr>{media.headers.map((text, i) => <th key={i}>{text}</th>)}</tr></thead>}
      <tbody>{media.rows.map((row, i) => <tr key={i}>{row.map((cell, j) => {
        const v = typeof cell === "string" ? { text: cell } : cell;
        const Tag = v.header ? "th" : "td";
        return <Tag key={j} colSpan={v.colSpan} rowSpan={v.rowSpan} className={v.bold || media.methodRows?.includes(i) ? "font-semibold" : undefined}>{v.text}</Tag>;
      })}</tr>)}</tbody>
    </table></div>}
  </figure>;
}

function StudyArticle({ note, bridge, date, openPaper }: { note: ResearchItem; bridge: StudyDesktop; date: string; openPaper(id: string): void }) {
  const sections = useMemo(() => articleSections(note), [note]);
  return <article className="research-article">
    <header className="study-article-intro">
    <p className="research-kicker"><time dateTime={date}>{date}</time> · {studyLabels[note.kind]}</p>
    <h2>{note.title}</h2>
    {note.en && note.en !== note.title && <p className="research-subtitle">{note.en}</p>}
    <p className="text-sm text-muted-foreground">{[note.authors, note.institution, note.source, note.published].filter(Boolean).join(" · ")}</p>
    {note.kind === "math" && note.summary && <p className="leading-relaxed"><StudySummary text={note.summary} /></p>}
    </header>
    {note.diagram && (note.kind === "math" || note.diagram.kind === "custom_svg" || !note.cover?.src) && <StudyDiagramFigure diagram={note.diagram} />}
    <div className="research-controls">
      {note.documentId && <Button size="sm" variant="outline" onClick={() => openPaper(note.documentId!)}><BookOpenText />阅读库中原文</Button>}
      {[["原始资料", note.url], ["代码", note.code], ["项目页", note.project]].map(([label, raw]) => {
      const url = researchURL(raw);
      return url && <Button key={label} size="sm" variant="outline" onClick={() => openExternalLink(url)}>{label}<ArrowUpRight /></Button>;
    })}</div>
    {sections.some(s => s.title) && <nav className="study-toc" aria-label="笔记目录">{sections.map(({title}, i) => title && <Button key={i} size="sm" variant="ghost" onClick={() => document.getElementById(`study-section-${i}`)?.scrollIntoView({ block: "start" })}>{title}</Button>)}</nav>}
    {sections.map(({title, content}, index) => <section key={index} id={`study-section-${index}`}>
      {title && <div className="study-section-heading">
      <span aria-hidden="true">{String(index + 1).padStart(2, "0")}</span>
      {note.stages?.find(stage => stage.start === index)?.title && <p className="research-kicker">{note.stages.find(stage => stage.start === index)?.title}</p>}
      <h3>{title}</h3>
      </div>}
      <div className="study-prose"><MessageMarkdown content={content} animated={false} /></div>
      {note.media?.filter(media => media.section === title).map((media, i) => <Figure key={i} media={media} bridge={bridge} />)}
    </section>)}
  </article>;
}

function StudyTile({ entry, open, bridge, cover }: { entry: StudyEntry; open(): void; bridge?: StudyDesktop; cover?: boolean }) {
  return <li><button type="button" className="study-tile" onClick={open}>
    {cover && bridge && entry.coverSource && <ResearchImage bridge={bridge} source={entry.coverSource} className="study-tile-art" alt="" />}
    {cover && !entry.coverSource && entry.diagram && <StudyDiagramFigure diagram={entry.diagram} compact />}
    <time dateTime={entry.date}>{entry.date}</time><strong>{entry.title}</strong>
    {(entry.en !== entry.title && entry.en || entry.authors) && <span className="study-tile-byline">{[entry.en !== entry.title && entry.en, entry.authors].filter(Boolean).join(" · ")}</span>}
    <span className="study-tile-summary"><StudySummary text={entry.summary} /></span>
    {!!entry.tags?.length && <span className="research-tags">{entry.tags.map((tag, i) => <span key={i}>{tag}</span>)}</span>}
  </button></li>;
}

export function StudyPage({ kind, bridge, navOpen, toggleNav, openSettings, openPaper }: {
  kind: StudyKind; bridge: StudyDesktop; navOpen: boolean; toggleNav(): void; openSettings(): void; openPaper(id: string): void;
}) {
  const { overview, error: overviewError } = useResearchOverview(bridge);
  const [chosen, setChosen] = useState<{ date: string; id?: string }>();
  const [catalog, setCatalog] = useState(false);
  const [query, setQuery] = useState("");
  const [view, setView] = useState<"grid" | "list">(() => localStorage.getItem(`neoread.study-view.${kind}`) === "list" ? "list" : "grid");
  const [assistant, setAssistant] = useState(false);
  const [read, setRead] = useState<{ key: string; note?: ResearchItem | null; error?: string }>();
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [exporting, setExporting] = useState(false);
  const activeExport = useRef<AbortController | null>(null);
  const scroll = useRef<HTMLDivElement>(null);
  const date = chosen?.date || overview?.today || "";
  const entries = overview?.entries[kind] ?? empty;
  const dateEntries = useMemo(() => entries.filter(entry => entry.date === date), [entries, date]);
  const current = dateEntries.find(entry => entry.id === chosen?.id) ?? dateEntries[0];
  const id = !catalog ? current?.id : undefined;
  const noteKey = `${kind}/${date}/${id ?? ""}`;
  const run = overview?.lastRuns[kind];
  const savedAt = run?.state === "complete" && run.date === date ? run.endedAt : undefined;
  useEffect(() => {
    if (!id) return;
    let live = true;
    void bridge.note(kind, { date, id }).then(note => { if (live) setRead({ key: noteKey, note }); }, error => {
      if (live) setRead({ key: noteKey, error: error.message });
    });
    return () => { live = false; };
  }, [bridge, kind, date, id, noteKey, savedAt]);
  useEffect(() => () => activeExport.current?.abort(), [noteKey]);
  useEffect(() => { scroll.current?.scrollTo?.(0, 0); }, [catalog, date, id]);
  const matches = useMemo(() => {
    const terms = query.normalize("NFKC").trim().toLowerCase().split(/\s+/).filter(Boolean);
    if (!terms.length) return entries;
    return entries.filter(entry => {
      const text = [entry.date, entry.title, entry.en, entry.authors, entry.summary, ...entry.tags].join(" ").normalize("NFKC").toLowerCase();
      return terms.every(term => text.includes(term));
    });
  }, [entries, query]);
  let previous: string | undefined, next: string | undefined;
  for (const entry of entries) {
    if (entry.date < date) { previous = entry.date; break; }
    if (entry.date > date) next = entry.date;
  }
  const choose = (entry: { date: string; id?: string }) => { setChosen(entry); setCatalog(false); setQuery(""); };
  const action = async (operation: () => Promise<unknown>) => { setError(""); try { await operation(); } catch (e) { setError((e as Error).message); } };
  const note = id && read?.key === noteKey ? read.note : null;
  const saveNote = async (format: "markdown" | "pdf") => {
    if (!note || activeExport.current) return;
    const controller = new AbortController();
    activeExport.current = controller;
    setExporting(true); setError("");
    try {
      await exportStudy(note, date, format, bridge, controller.signal);
    } catch (e) {
      if (!exportCancelled(e, controller.signal)) setError(`未能导出：${(e as Error).message}`);
    } finally {
      activeExport.current = null; setExporting(false);
    }
  };
  const schedule = overview?.schedule;
  const writer = schedule && studyAgent(schedule, kind);
  const Icon = kind === "math" ? Sigma : BookOpenText;
  return <main className="library-main research-page study-page">
    <header className="research-header study-header">
      <div className="research-controls">
        {!navOpen && <Button size="icon-sm" variant="ghost" aria-label="展开侧栏" onClick={toggleNav}><PanelLeft /></Button>}
        <Icon size={19} /><h1>{studyLabels[kind]}</h1>
      </div>
      <div className="research-controls study-toolbar">
        <Button size="icon-sm" variant="ghost" aria-label="上一有内容的日期" disabled={!previous} onClick={() => previous && choose({ date: previous })}><ChevronLeft /></Button>
        <input className="research-select" type="date" aria-label="研习日期" value={date} max={overview?.today} onChange={e => e.target.value && choose({ date: e.target.value })} />
        <Button size="icon-sm" variant="ghost" aria-label="下一有内容的日期" disabled={!next} onClick={() => next && choose({ date: next })}><ChevronRight /></Button>
        <Button size="sm" variant="ghost" onClick={() => { setChosen(undefined); setCatalog(false); setQuery(""); }}><CalendarDays />今天</Button>
        <SearchInput icon aria-label="搜索往期笔记" placeholder="搜索往期…" value={query} onChange={e => setQuery(e.target.value)} onClear={() => setQuery("")} />
        {catalog && <div className="study-view-toggle" role="group" aria-label="浏览方式">
          <Button size="icon-sm" variant={view === "list" ? "secondary" : "ghost"} aria-label="列表" aria-pressed={view === "list"} onClick={() => { setView("list"); localStorage.setItem(`neoread.study-view.${kind}`, "list"); }}><List /></Button>
          <Button size="icon-sm" variant={view === "grid" ? "secondary" : "ghost"} aria-label="卡片" aria-pressed={view === "grid"} onClick={() => { setView("grid"); localStorage.setItem(`neoread.study-view.${kind}`, "grid"); }}><LayoutGrid /></Button>
        </div>}
        {overview && (overview.active === kind
          ? <Button size="sm" variant="outline" onClick={() => void action(() => bridge.cancel(kind))}>停止生成</Button>
          : id ? <Button size="sm" variant="outline" disabled={!writer || !!overview.active} title="按当前提示词重新生成所选笔记" onClick={() => void action(() => bridge.generate(kind, { date, id }))}>重新生成</Button>
          : <Button size="sm" variant="outline" disabled={!writer || !!overview.active || entries.some(entry => entry.date === overview.today)} onClick={() => void action(() => bridge.generate(kind))}>生成今天</Button>)}
        <Button size="sm" variant={catalog ? "secondary" : "outline"} aria-pressed={catalog} onClick={() => { setCatalog(!catalog); setQuery(""); }}>{catalog ? <ArrowLeft /> : <LayoutGrid />}{catalog ? "返回阅读" : "总览"}</Button>
        <DropdownMenu>
          <DropdownMenuTrigger disabled={!note || exporting} render={<Button size="sm" variant="outline" />}>
            <Download />{exporting ? "导出中…" : "导出"}
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="min-w-32">
            <DropdownMenuItem onClick={() => void saveNote("markdown")}>Markdown (.md)</DropdownMenuItem>
            <DropdownMenuItem onClick={() => void saveNote("pdf")}>PDF (.pdf)</DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
        <Button size="sm" variant={assistant ? "secondary" : "outline"} aria-expanded={assistant} onClick={() => setAssistant(!assistant)}><MessageCircle />问 Agent</Button>
      </div>
    </header>
    <div className="study-body">
      <div className="research-scroll" ref={scroll}>
        <div className="research-content">
          {run && <Progress run={run} />}
          {(error || overviewError) && <p className="text-sm text-destructive" role="alert">{error || overviewError}</p>}
          {catalog ? <section aria-label={`${studyLabels[kind]}总览`} className="study-catalog">
            <div className="research-controls study-catalog-head"><h2>{studyLabels[kind]}总览 <small>{matches.length} 篇</small></h2>
              <Button size="sm" variant="outline" onClick={() => void action(async () => {
                const counts = await bridge.importArchive();
                if (counts) setNotice(`已导入数学 ${counts.math} 篇、经典 ${counts.classic} 篇。`);
              })}>导入旧档</Button></div>
            {notice && <p role="status" className="research-kicker">{notice}</p>}
            {matches.length ? <ul className={`study-entries study-${view}`}>{matches.map(entry => <StudyTile key={`${entry.date}/${entry.id}`} entry={entry} bridge={bridge} cover={view === "grid"} open={() => choose(entry)} />)}</ul>
              : <p className="text-sm text-muted-foreground">{query.trim() ? "没有符合关键词的笔记。" : "还没有往期笔记。"}</p>}
          </section> : <>
            {query.trim() && <section aria-label="搜索结果" className="study-search-results"><p className="research-kicker">找到 {matches.length} 篇 · 在总览中可看全部</p>
              <ul className="study-entries study-list">{matches.slice(0, 5).map(entry => <StudyTile key={`${entry.date}/${entry.id}`} entry={entry} open={() => choose(entry)} />)}</ul></section>}
            {dateEntries.length > 1 && <nav className="research-controls" aria-label="当天笔记">{dateEntries.map(entry => <Button key={entry.id} size="sm" variant={entry.id === id ? "secondary" : "outline"} onClick={() => choose(entry)}>{entry.title}</Button>)}</nav>}
            {id ? read?.key !== noteKey ? <p role="status">正在打开笔记…</p>
              : read.note ? <StudyArticle note={read.note} date={date} bridge={bridge} openPaper={openPaper} /> : <p role="alert">{read.error || "未找到这篇笔记。"}</p>
              : <div className="research-empty"><h2>{!overview ? "正在载入…" : date === overview.today ? `今天的${studyLabels[kind]}尚未生成` : `${date} 没有${studyLabels[kind]}`}</h2>
                <p>{overview?.active === kind ? "生成完成后会在这里显示。" : "可以切换日期，或打开总览浏览往期。"}</p>
                {!writer && overview && <Button size="sm" variant="outline" onClick={openSettings}>选择生成 Agent</Button>}
              </div>}
          </>}
        </div>
      </div>
      {assistant && <StudyAssistant key={noteKey} bridge={bridge} kind={kind} entry={id ? current : undefined} overview={overview} close={() => setAssistant(false)} openSettings={openSettings} />}
    </div>
  </main>;
}
