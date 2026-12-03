import { api, type OriginalRevision } from "@neoread/api";
import type { Document, Processing } from "@neoread/core";
import { Button } from "@neoread/ui/components/button";
import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { trackReparsePublication } from "./reparse-document";

export function useOriginalIntegrity(
  doc: Document,
  active: boolean,
  processing?: Processing,
) {
  const [snapshot, setSnapshot] = useState<{
    id: string;
    revision?: OriginalRevision;
    unavailable: boolean;
    generation: number;
  }>();
  const [action, setAction] = useState<{
    id: string;
    hash: string;
    revision?: string;
    acceptedAt?: string;
  }>();
  const inFlight = useRef<AbortController>(null);
  const activeDocument = useRef<string | null>(null);
  activeDocument.current = active ? doc.id : null;
  const current = snapshot?.id === doc.id ? snapshot : undefined;
  const revision = current?.revision;
  const submit = action?.id === doc.id ? action : undefined;
  const finished =
    submit?.acceptedAt &&
    processing?.updatedAt &&
    processing.updatedAt >= submit.acceptedAt &&
    (processing.layoutRevision !== submit.revision || processing.status === "failed");
  const recheck = useCallback(() => {
    if (activeDocument.current !== doc.id) return;
    inFlight.current?.abort();
    const request = new AbortController();
    inFlight.current = request;
    void (async () => {
      try {
        const revision = await api.originalRevision(doc.id, request.signal);
        if (request.signal.aborted) return;
        setSnapshot((prev) => ({
          id: doc.id,
          revision,
          unavailable: false,
          generation:
            prev?.id === doc.id
              ? prev.generation + Number(!!prev.revision && prev.revision.hash !== revision.hash)
              : 0,
        }));
      } catch {
        if (request.signal.aborted) return;
        setSnapshot((prev) => ({
          id: doc.id,
          revision: prev?.id === doc.id ? prev.revision : undefined,
          unavailable: true,
          generation: prev?.id === doc.id ? prev.generation : 0,
        }));
      }
    })();
  }, [doc.id]);

  useEffect(() => {
    if (!active) return;
    const visible = () => {
      if (document.visibilityState !== "hidden") recheck();
    };
    visible();
    window.addEventListener("focus", visible);
    document.addEventListener("visibilitychange", visible);
    return () => {
      window.removeEventListener("focus", visible);
      document.removeEventListener("visibilitychange", visible);
      inFlight.current?.abort();
    };
  }, [active, recheck, processing?.layoutRevision, finished]);

  async function update(reparse: boolean) {
    if (!revision?.changed || (submit && !finished)) return;
    const { hash } = revision;
    setAction({ id: doc.id, hash });
    try {
      if (reparse) {
        const job = await api.reparseOriginal(doc.id, hash);
        trackReparsePublication(doc, job);
        setAction((prev) =>
          prev?.id === doc.id && prev.hash === hash
            ? { ...prev, revision: job.layoutRevision, acceptedAt: job.updatedAt }
            : prev,
        );
        return;
      }
      await api.deferOriginal(doc.id, hash);
    } catch (error) {
      toast.error((error as Error).message);
    }
    setAction((prev) => (prev?.id === doc.id && prev.hash === hash ? undefined : prev));
    recheck();
  }

  const detached = revision?.detachedMarks;
  const blocked = !revision || revision.changed || !!current?.unavailable;
  return {
    blocked,
    known: !!current,
    detached,
    generation: current?.generation ?? 0,
    notice: active ? (
      <OriginalIntegrityNotice
        revision={revision}
        unavailable={current?.unavailable ?? false}
        busy={!!submit && !finished}
        parsing={!!submit?.acceptedAt && !finished}
        onDefer={() => void update(false)}
        onReparse={() => void update(true)}
        onCheck={recheck}
      />
    ) : null,
  };
}

function OriginalIntegrityNotice({
  revision,
  unavailable,
  busy,
  parsing,
  onDefer,
  onReparse,
  onCheck,
}: {
  revision?: OriginalRevision;
  unavailable: boolean;
  busy: boolean;
  parsing: boolean;
  onDefer: () => void;
  onReparse: () => void;
  onCheck: () => void;
}) {
  if (!unavailable && !revision?.changed && !revision?.detachedMarks?.length)
    return null;
  return (
    <div className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-2 border-b bg-muted/50 px-4 py-2 text-sm">
      <p className="min-w-48 flex-1" role="status">
        {unavailable
          ? "暂时无法核对原文件。批注仍保留，暂不显示在原位置。"
          : revision?.changed
            ? revision.deferred
              ? "原文件已更改，已暂缓解析。旧批注和译文可能与当前原文不对应。"
              : "原文件已在 NeoRead 外更改。旧批注和译文可能与当前原文不对应。重新解析会保留笔记和批注，不会移动批注或自动翻译。"
            : "旧版本的批注仍可在批注面板查看，未移动到新原文。"}
      </p>
      {unavailable ? (
        <Button size="sm" variant="outline" onClick={onCheck}>
          重新检查原文件
        </Button>
      ) : revision?.changed ? (
        <>
          {!revision.deferred && (
            <Button size="sm" variant="ghost" disabled={busy} onClick={onDefer}>
              稍后处理
            </Button>
          )}
          <Button size="sm" variant="outline" disabled={busy} onClick={onReparse}>
            {parsing ? "正在重新解析…" : "仅重新解析原文"}
          </Button>
        </>
      ) : null}
    </div>
  );
}
