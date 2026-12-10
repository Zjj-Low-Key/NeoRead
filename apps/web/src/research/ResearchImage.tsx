import { useEffect, useRef, useState } from "react";
import type { StudyDesktop } from "../../../../packages/neoread-core/src/research-daily";
import { researchURL } from "./source-link";

export function ResearchImage({ bridge, source, alt, className, credit, eager = false }: {
  bridge: StudyDesktop;
  source: string;
  alt: string;
  className?: string;
  credit?: string;
  eager?: boolean;
}) {
  const anchor = useRef<HTMLSpanElement>(null);
  const [local, setLocal] = useState<{ source: string; url: string }>();
  const [loaded, setLoaded] = useState("");
  const [failed, setFailed] = useState("");
  const remote = researchURL(source);
  const url = remote || (local?.source === source ? local.url : "");
  useEffect(() => {
    if (remote || !source.startsWith("/paper-media/")) return;
    let cancelled = false;
    const load = () => {
      void bridge.media(source).then(url => {
        if (!cancelled && url) setLocal({ source, url });
      }).catch(() => {});
    };
    const target = anchor.current;
    if (eager || !target || typeof IntersectionObserver === "undefined") {
      load();
      return () => { cancelled = true; };
    }
    const observer = new IntersectionObserver(([entry]) => {
      if (!entry.isIntersecting) return;
      observer.disconnect();
      load();
    }, { rootMargin: "200px 0px" });
    observer.observe(target);
    return () => { cancelled = true; observer.disconnect(); };
  }, [bridge, eager, remote, source]);
  return <span ref={anchor} className={className}>
    {url && failed !== url && <img src={url} alt={alt} loading={eager ? "eager" : "lazy"}
      decoding="async" referrerPolicy="no-referrer" onLoad={() => setLoaded(url)} onError={() => setFailed(url)} />}
    {credit && url && loaded === url && failed !== url && <small className="research-cover-credit">{credit}</small>}
  </span>;
}
