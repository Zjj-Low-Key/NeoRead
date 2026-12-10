import { useState } from "react";
import { api, RequestError } from "@neoread/api";
import type { Document } from "@neoread/core";
import { Button } from "@neoread/ui/components/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@neoread/ui/components/dialog";
import type { ScholarCapture } from "../../../../packages/neoread-core/src/research-daily";
import { importReference } from "../papers/actions";
import { paperCategories } from "../papers/model";
import { refreshLibrary, useReaderStore } from "../store";


export function PaperSaveDialog({ title, close, save, saved }: {
  title: string;
  close(): void;
  save(folder: string): Promise<Document>;
  saved(doc: Document, already: boolean): void;
}) {
  const { documents, libraryPreferences } = useReaderStore();
  const preferences = libraryPreferences.papers || {};
  const folders = paperCategories(preferences, documents.filter(doc => doc.library === "papers"));
  const [folder, setFolder] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [large, setLarge] = useState(false);
  const submit = async () => {
    setBusy(true);
    setError("");
    const before = useReaderStore.getState().documents;
    try {
      const doc = await save(folder);
      saved(doc, before.some(paper => paper.id === doc.id));
      close();
    } catch (error) {
      const e = error as Error;
      setLarge(e instanceof RequestError && e.code === "large-paper");
      setError(e.message);
    } finally { setBusy(false); }
  };
  return <Dialog open onOpenChange={open => { if (!open && !busy) close(); }}>
    <DialogContent>
      <DialogHeader>
        <DialogTitle>保存到 NeoRead 论文库</DialogTitle>
        <DialogDescription>{title}</DialogDescription>
      </DialogHeader>
      <label className="grid gap-2 text-sm">
        保存到分类
        <select aria-label="保存到分类" className="research-select" value={folder} onChange={event => setFolder(event.target.value)} disabled={busy}>
          <option value="">未分类</option>
          {folders.map(name => <option key={name} value={`folder:${name}`}>{name.replaceAll("/", " / ")}</option>)}
          {(preferences.smartCategories || []).map(category => <option key={category.id} value={`smart:${category.id}`}>{category.name}（智能标签分类）</option>)}
        </select>
      </label>
      {error && <p role="alert" className="text-sm text-destructive">{error}{large && " 可从论文库的导入入口确认收录长文。"}</p>}
      <div className="flex justify-end gap-2">
        <Button variant="outline" onClick={close} disabled={busy}>取消</Button>
        <Button onClick={() => void submit()} disabled={busy}>{busy ? "正在收录 PDF…" : "保存论文"}</Button>
      </div>
    </DialogContent>
  </Dialog>;
}


export async function saveScholarCapture(capture: ScholarCapture, folder: string) {
  if (capture.kind === "link") return importReference(capture.url, folder);
  const doc = await api.import(new File([capture.bytes], capture.name, { type: "application/pdf" }), "papers", false, folder);
  await refreshLibrary();
  return doc;
}
