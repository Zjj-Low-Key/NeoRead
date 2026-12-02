import { useCallback, useEffect, useRef, useState } from "react";
import { api, type PaperTagCatalog } from "@neoread/api";
import { Button } from "@neoread/ui/components/button";
import { Input } from "@neoread/ui/components/input";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@neoread/ui/components/dialog";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@neoread/ui/components/alert-dialog";
import { Trash2 } from "lucide-react";
import { toast } from "sonner";
import { refreshLibrary, refreshTrash } from "../store";
import { usePaperUI } from "./state";
import "./paper-tag-manager.css";

interface CatalogState {
  entries: PaperTagCatalog;
  loading: boolean;
  error: string;
  reload: () => Promise<void>;
}

export function usePaperTagCatalog(managing: boolean): CatalogState {
  const [entries, setEntries] = useState<PaperTagCatalog>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const revision = useRef(0);
  const reload = useCallback(async () => {
    const current = ++revision.current;
    setLoading(true);
    setError("");
    try {
      const next = await api.paperTagCatalog();
      if (revision.current === current) setEntries(next);
    } catch (e) {
      if (revision.current === current) setError((e as Error).message);
    } finally {
      if (revision.current === current) setLoading(false);
    }
  }, []);
  useEffect(() => {
    void reload();
    return () => {
      ++revision.current;
    };
  }, [reload]);
  // Refresh counts when entering the manager, not on every library poll.
  useEffect(() => {
    if (managing) void reload();
  }, [managing, reload]);
  return { entries, loading, error, reload };
}

export function PaperTagManager({
  entries, loading, error, reload, onClose,
}: CatalogState & { onClose: () => void }) {
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [deleting, setDeleting] = useState<PaperTagCatalog[number] | null>(null);
  const name = draft.trim().replace(/^#/, "").trim();
  const key = name.toLowerCase();
  const duplicate = entries.some((tag) => tag.name.toLowerCase() === key);
  const tooLong = [...name].length > 40;
  const canCreate = !busy && !loading && !error && !!name && !duplicate && !tooLong;
  const create = async () => {
    if (!canCreate) return;
    setBusy(true);
    try {
      await api.createPaperTag(name);
      setDraft("");
      await reload();
    } catch (e) {
      toast.error((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const remove = async ({ name, count }: PaperTagCatalog[number]) => {
    setBusy(true);
    setDeleting(null);
    try {
      await api.changeLibraryTag("papers", name, undefined, count);
      const key = name.toLowerCase();
      const ui = usePaperUI.getState();
      if (ui.view.startsWith("tag:") && ui.view.slice(4).trim().toLowerCase() === key)
        ui.setView("all");
      const tags = ui.tagFilter.tags.filter((item) => item.trim().toLowerCase() !== key);
      if (tags.length !== ui.tagFilter.tags.length)
        ui.setTagFilter({ ...ui.tagFilter, tags });
      await Promise.all([reload(), refreshLibrary(), refreshTrash()]);
    } catch (e) {
      toast.error((e as Error).message);
      await reload();
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog open onOpenChange={(open) => !open && !busy && onClose()}>
      <DialogContent className="paper-tag-manager sm:max-w-md">
        <DialogHeader>
          <DialogTitle>标签管理</DialogTitle>
          <DialogDescription>查看标签和使用篇数，也可以预先创建标签。</DialogDescription>
        </DialogHeader>
        <form
          className="flex gap-2"
          onSubmit={(event) => {
            event.preventDefault();
            void create();
          }}
        >
          <Input
            aria-label="新标签名"
            placeholder="新标签名"
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            disabled={busy}
          />
          <Button type="submit" disabled={!canCreate}>创建标签</Button>
        </form>
        {(duplicate || tooLong) && (
          <p className="text-sm text-muted-foreground" role="status">
            {duplicate ? "该标签已存在" : "标签最多 40 个字符"}
          </p>
        )}
        {loading ? (
          <p role="status">正在读取标签…</p>
        ) : error ? (
          <div role="alert">
            {error}{" "}
            <Button size="sm" variant="outline" onClick={() => void reload()}>
              重试
            </Button>
          </div>
        ) : entries.length ? (
          <ul className="paper-tag-manager-list" aria-label="论文库标签">
            {entries.map((tag) => (
              <li key={tag.name}>
                <span className="truncate" title={tag.name}>#{tag.name}</span>
                <span className="text-xs text-muted-foreground tabular-nums">{tag.count} 篇</span>
                <Button
                  size="icon-xs"
                  variant="destructive-ghost"
                  aria-label={`删除论文库标签 ${tag.name}`}
                  disabled={busy}
                  onClick={() => setDeleting(tag)}
                >
                  <Trash2 />
                </Button>
              </li>
            ))}
          </ul>
        ) : (
          <p className="text-sm text-muted-foreground">暂无标签</p>
        )}
        <AlertDialog
          open={!!deleting}
          onOpenChange={(open) => !open && setDeleting(null)}
        >
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle>删除标签“{deleting?.name}”？</AlertDialogTitle>
              <AlertDialogDescription>
                将从 {deleting?.count} 篇论文中移除此标签（含回收站）。论文和其他标签均会保留。
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel>取消</AlertDialogCancel>
              <AlertDialogAction
                variant="destructive"
                onClick={() => deleting && void remove(deleting)}
              >
                删除标签
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      </DialogContent>
    </Dialog>
  );
}
