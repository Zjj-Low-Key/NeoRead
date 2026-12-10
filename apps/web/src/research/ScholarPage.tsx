import { useEffect, useRef, useState } from "react";
import { ArrowLeft, ArrowRight, BookmarkPlus, Globe, House, PanelLeft, RotateCw } from "lucide-react";
import type { Document } from "@neoread/core";
import { Button } from "@neoread/ui/components/button";
import { toast } from "sonner";
import type { ScholarAction, ScholarDesktop, ScholarViewState } from "../../../../packages/neoread-core/src/research-daily";
import { PaperSaveDialog, saveScholarCapture } from "./PaperSaveDialog";
import "./research.css";

export function ScholarPage({ bridge, navOpen, toggleNav, suspended, openDocument }: {
  bridge: ScholarDesktop; navOpen: boolean; toggleNav(): void; suspended: boolean; openDocument(doc: Document): void;
}) {
  const region = useRef<HTMLDivElement>(null);
  const [view, setView] = useState<ScholarViewState>();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => bridge.onChange(setView), [bridge]);
  useEffect(() => {
    const target = region.current;
    if (!target || suspended || saving) { void bridge.hide().catch(() => {}); return; }
    let frame = 0, closed = false;
    const measure = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        const { x, y, width, height } = target.getBoundingClientRect();
        void bridge.show({ x: Math.round(x), y: Math.round(y), width: Math.round(width), height: Math.round(height) })
          .then(value => { if (!closed) setView(value); }).catch(error => { if (!closed) setError((error as Error).message); });
      });
    };
    const observer = new ResizeObserver(measure);
    observer.observe(target);
    window.addEventListener("resize", measure);
    measure();
    return () => {
      closed = true;
      observer.disconnect();
      cancelAnimationFrame(frame);
      window.removeEventListener("resize", measure);
      void bridge.hide().catch(() => {});
    };
  }, [bridge, suspended, saving]);
  const navigate = (action: ScholarAction) => {
    setError("");
    void bridge.navigate(action).catch(error => setError((error as Error).message));
  };
  return <main className="library-main research-page scholar-page">
    <header className="research-header scholar-header">
      {!navOpen && <Button size="icon-sm" variant="ghost" aria-label="展开侧栏" onClick={toggleNav}><PanelLeft /></Button>}
      <div><p className="research-kicker"><Globe size={14} /> 个性化论文推送</p><h1>Scholar Inbox</h1></div>
      <div className="research-controls" aria-label="Scholar Inbox 浏览控制">
        <Button size="icon-sm" variant="outline" aria-label="返回上一页" disabled={!view?.canGoBack} onClick={() => navigate("back")}><ArrowLeft /></Button>
        <Button size="icon-sm" variant="outline" aria-label="前往下一页" disabled={!view?.canGoForward} onClick={() => navigate("forward")}><ArrowRight /></Button>
        <Button size="icon-sm" variant="outline" aria-label="重新加载" onClick={() => navigate("reload")}><RotateCw className={view?.loading ? "animate-spin" : undefined} /></Button>
        <Button size="icon-sm" variant="outline" aria-label="查看每日推送" onClick={() => navigate("home")}><House /></Button>
        <Button size="sm" disabled={!view || view.loading} onClick={() => setSaving(true)}><BookmarkPlus />保存到论文库</Button>
      </div>
      {(error || view?.error) && <p className="text-sm text-destructive" role="alert">{error || view?.error}</p>}
    </header>
    <div ref={region} className="scholar-browser-region" aria-label="Scholar Inbox 网页区域" />
    {saving && <PaperSaveDialog title="收录当前网页中的论文。若书目页面不能直接收录，请先打开 PDF。" close={() => setSaving(false)} save={async folder => saveScholarCapture(await bridge.capture(), folder)} saved={(doc, already) =>
      toast.success(already ? "该论文已在书库，保留原分类" : "已保存 PDF", { action: { label: "打开论文", onClick: () => openDocument(doc) } })} />}
  </main>;
}
