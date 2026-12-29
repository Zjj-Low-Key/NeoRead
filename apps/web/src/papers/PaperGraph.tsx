import {
  Fragment,
  use,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { CSSProperties, KeyboardEvent } from "react";
import { RelatedNavigationContext } from "../related-navigation";
import type { Document } from "@neoread/core";
import { Button } from "@neoread/ui/components/button";
import { Input } from "@neoread/ui/components/input";
import { Maximize, Minus, Plus, ExternalLink, Search, X } from "lucide-react";
import {
  allGraphRelations,
  buildPaperGraph,
  graphText,
  createPaperSimulation,
} from "./graph";
import type { PaperGraphEdge, PaperGraphNode, PaperGraphRelation } from "./graph";
import "./paper-graph.css";
import { reducedMotion, subscribeMotion } from "../motion";
import { displayTitleTranslation } from "../library";

const directions = {
  ArrowLeft: [-1, 0],
  ArrowRight: [1, 0],
  ArrowUp: [0, -1],
  ArrowDown: [0, 1],
} as const;
const labelLimit = 240;
const labelGap = 24;
const maxAnimatedEdges = 24;

function labelWidth(label: string) {
  let width = 16;
  for (const char of label) {
    width += char.charCodeAt(0) > 255 ? 14 : 8;
    if (width >= labelLimit) return labelLimit;
  }
  return width;
}

// A fixed-size screen grid makes placement independent of the number of dots
// sharing a cell. In particular, fitting a dense hub never scans cell occupants.
function labelGrid(width: number, height: number) {
  const cell = 8;
  const cols = Math.ceil(width / cell);
  const rows = Math.ceil(height / cell);
  const grid = new Uint8Array(cols * rows);
  return (left: number, top: number, right: number, bottom: number, mark: boolean) => {
    const firstCol = Math.max(0, Math.floor(left / cell));
    const lastCol = Math.min(cols, Math.ceil(right / cell));
    const firstRow = Math.max(0, Math.floor(top / cell));
    const lastRow = Math.min(rows, Math.ceil(bottom / cell));
    for (let row = firstRow; row < lastRow; row++) {
      for (let col = firstCol; col < lastCol; col++) {
        const index = row * cols + col;
        if (mark) grid[index] = 1;
        else if (grid[index]) return false;
      }
    }
    return true;
  };
}

const labels: Record<PaperGraphRelation | "paper", string> = {
  paper: "论文",
  author: "作者",
  venue: "出处",
  manual: "手动关联",
};

export function PaperGraph({
  documents,
  selectedId,
  showBilingualTitles,
  onSelect,
  onOpen,
  onDetails,
}: {
  documents: Document[];
  selectedId: string | null;
  showBilingualTitles: boolean;
  onSelect: (doc: Document) => void;
  onOpen: (doc: Document) => void;
  onDetails: (doc: Document) => void;
}) {
  const navigation = use(RelatedNavigationContext);
  const saved = navigation?.returning?.panel.graph;
  const [filters, setFilters] = useState(saved?.filters ?? allGraphRelations);
  const [query, setQuery] = useState(saved?.query ?? "");
  const [selection, setSelection] = useState<{
    baseline: string | null;
    id: string | null;
  } | undefined>(() => saved && { baseline: selectedId, id: saved.nodeId });
  const [hovered, setHovered] = useState<string | null>(null);
  const [focused, setFocused] = useState<string | null>(null);
  const [tabStop, setTabStop] = useState<string | null>(null);
  const [exploring, setExploring] = useState(saved?.exploring ?? false);
  const graph = useMemo(
    () => buildPaperGraph(documents, filters),
    [documents, filters],
  );
  // Background job/metadata refreshes must not reset a user's dragged layout.
  const topology = useMemo(
    () =>
      JSON.stringify([
        graph.nodes.map(({ id, kind }) => [id, kind]),
        graph.edges.map(({ id, source, target, kind }) => [
          id,
          source,
          target,
          kind,
        ]),
      ]),
    [graph],
  );
  const layout = useMemo(() => createPaperSimulation(graph), [topology]);
  const byId = useMemo(
    () => new Map(graph.nodes.map((node) => [node.id, node])),
    [graph],
  );
  const translations = useMemo(() => {
    const result = new Map<string, string>();
    if (showBilingualTitles)
      for (const node of graph.nodes) {
        const title = node.document && displayTitleTranslation(node.document);
        if (title) result.set(node.id, title);
      }
    return result;
  }, [graph, showBilingualTitles]);
  const paperNodes = useMemo(
    () => graph.nodes.filter((node) => node.kind === "paper"),
    [graph],
  );
  const selectedNodeId =
    selection?.baseline === selectedId
      ? selection.id
      : selectedId && `paper:${selectedId}`;
  const currentNode = selectedNodeId ? byId.get(selectedNodeId) : undefined;
  const current = currentNode?.id;
  const terms = useMemo(
    () => graphText(query).split(" ").filter(Boolean),
    [query],
  );
  const matches = useMemo(
    () =>
      terms.length
        ? graph.nodes.filter((node) => {
            const title = graphText(node.label);
            const translation = graphText(
              node.document?.metadata.translatedTitle ?? "",
            );
            return terms.every(
              (term) => title.includes(term) || translation.includes(term),
            );
          })
        : [],
    [graph, terms],
  );
  const focusId =
    (hovered && byId.has(hovered) && hovered) ||
    (focused && byId.has(focused) && focused) ||
    current;
  // Hubs are one hop from a paper; papers sharing a hub are two.
  const distance = useMemo(() => {
    const result = new Map<string, number>();
    if (!focusId) return result;
    result.set(focusId, 0);
    for (const neighbor of graph.adjacency.get(focusId)!) {
      result.set(neighbor, 1);
      if (byId.get(neighbor)?.kind !== "paper")
        for (const paper of graph.adjacency.get(neighbor)!)
          if (!result.has(paper)) result.set(paper, 2);
    }
    return result;
  }, [focusId, graph, byId]);
  const highlighted = useMemo(() => {
    const result = new Set(distance.keys());
    for (const match of matches) result.add(match.id);
    return result;
  }, [distance, matches]);
  const flowIds = useMemo(() => {
    const result = new Set<string>();
    if (!focusId) return result;
    // Keep every active edge visible, but bound the animated subset and favor
    // the links that originate directly at the focused node.
    for (const direct of [true, false])
      for (const { id, source, target } of graph.edges) {
        if (
          distance.has(source) &&
          distance.has(target) &&
          (source === focusId || target === focusId) === direct
        )
          result.add(id);
        if (result.size === maxAnimatedEdges) return result;
      }
    return result;
  }, [distance, focusId, graph]);
  const related = useMemo(() => {
    const result = new Map<string, Set<string>>();
    if (!currentNode) return result;
    const add = (id: string, relation: string) => {
      const descriptions = result.get(id);
      if (descriptions) descriptions.add(relation);
      else result.set(id, new Set([relation]));
    };
    for (const id of graph.adjacency.get(currentNode.id)!) {
      const node = byId.get(id)!;
      if (node.kind === "paper")
        add(
          id,
          currentNode.kind === "paper" ? labels.manual : labels[currentNode.kind],
        );
      else {
        const relation = `${labels[node.kind]} · ${node.label}`;
        for (const paper of graph.adjacency.get(id)!)
          if (paper !== currentNode.id) add(paper, relation);
      }
    }
    return result;
  }, [byId, currentNode, graph]);
  const incident = useMemo(() => {
    const result = new Map<string, PaperGraphEdge[]>();
    for (const edge of graph.edges)
      for (const id of [edge.source, edge.target]) {
        const links = result.get(id);
        if (links) links.push(edge);
        else result.set(id, [edge]);
      }
    return result;
  }, [graph]);
  const labelOrder = useMemo(() => {
    const { adjacency } = graph;
    return [...graph.nodes].sort((a, b) => {
      if ((a.kind === "paper") !== (b.kind === "paper"))
        return a.kind === "paper" ? -1 : 1;
      return adjacency.get(b.id)!.size - adjacency.get(a.id)!.size;
    });
  }, [graph]);
  const nodeSizes = useMemo(() => {
    const maxDegree = { paper: 1, author: 1, venue: 1 };
    for (const node of graph.nodes)
      maxDegree[node.kind] = Math.max(
        maxDegree[node.kind],
        graph.adjacency.get(node.id)!.size,
      );
    return new Map(
      graph.nodes.map((node) => {
        const strength = Math.sqrt(
          graph.adjacency.get(node.id)!.size / maxDegree[node.kind],
        );
        return [
          node.id,
          node.kind === "paper" ? 14 + strength * 9 : 13 + strength * 7,
        ];
      }),
    );
  }, [graph]);
  const viewport = useRef<HTMLDivElement>(null);
  const scene = useRef<HTMLDivElement>(null);
  const zoomOutput = useRef<HTMLOutputElement>(null);
  const paintedScale = useRef(0);
  const inspector = useRef<HTMLElement>(null);
  const searchButton = useRef<HTMLButtonElement>(null);
  const searchInput = useRef<HTMLInputElement>(null);
  const view = useRef({
    x: 0,
    y: 0,
    scale: 1,
    fit: 1,
    width: 0,
    height: 0,
    edited: false,
  });
  const registerPanel = navigation?.registerPanel;
  const restoreView = useRef(saved?.view);
  const results = useRef<HTMLUListElement>(null);
  useLayoutEffect(() => {
    if (!saved) return;
    if (inspector.current) inspector.current.scrollTop = saved.inspectorTop;
    if (results.current) results.current.scrollTop = saved.resultsTop;
  }, [saved]);
  useLayoutEffect(
    () =>
      registerPanel?.(() => ({
        graph: {
          filters,
          query,
          nodeId: selectedNodeId,
          exploring,
          inspectorTop: inspector.current?.scrollTop ?? 0,
          resultsTop: results.current?.scrollTop ?? 0,
          view: { ...view.current },
        },
      })),
    [registerPanel, filters, query, selectedNodeId, exploring],
  );
  const drag = useRef<{
    id: number;
    x: number;
    y: number;
    startX: number;
    startY: number;
    nodeId?: string;
    originX: number;
    originY: number;
    moved: boolean;
    capture: HTMLElement;
  } | null>(null);
  const nodes = useRef(new Map<string, HTMLButtonElement>());
  const edges = useRef(new Map<string, SVGPathElement>());
  const flows = useRef(new Map<string, SVGPathElement>());
  const animation = useRef(0);
  const systemMotion = useRef<MediaQueryList | null>(null);
  const shownLabels = useRef(new Set<HTMLButtonElement>());
  const refreshLabels = useRef<() => void>(() => {});
  const labelsTimer = useRef<number | undefined>(undefined);
  const suppressClick = useRef<string | null>(null);
  const inputId = useId();
  const hintId = useId();
  const inspectorId = useId();
  const inspectorOpen = exploring || !!currentNode;
  const tabbableId =
    tabStop && byId.has(tabStop) ? tabStop : current ?? paperNodes[0]?.id;

  useLayoutEffect(() => {
    if (exploring) searchInput.current?.focus();
  }, [exploring]);

  useLayoutEffect(() => {
    refreshLabels.current = () => {
      const element = viewport.current;
      if (!element) return;
      const { clientWidth: width, clientHeight: height } = element;
      if (!width || !height) return;
      const { x, y, scale } = view.current;
      const occupied = labelGrid(width, height);
      for (const point of layout.positions.values()) {
        const left = x + point.x * scale;
        const top = y + point.y * scale;
        occupied(left - 16, top - 16, left + 16, top + 16, true);
      }
      const shown = new Set<HTMLButtonElement>();
      const limit = Math.min(60, Math.max(1, Math.floor((width * height) / 5600)));
      const place = (id: string, priority: boolean) => {
        const element = nodes.current.get(id);
        const point = layout.positions.get(id);
        if (!element || !point || shown.has(element)) return;
        const left = x + point.x * scale;
        const top = y + point.y * scale;
        if (left < 0 || left > width || top < 0 || top > height) return;
        const translated = translations.get(id);
        const labelHeight = translated ? 43 : 27;
        const limitWidth = Math.max(
          labelWidth(byId.get(id)!.label),
          translated ? labelWidth(translated) : 0,
        );
        const roomRight = width - left - labelGap - 4;
        const roomLeft = left - labelGap - 4;
        const labelY = Math.max(4, Math.min(height - labelHeight - 4, top - labelHeight / 2));
        // Prefer a side fitting the full title, then the roomier clipped side.
        const preferRight = roomRight >= limitWidth || roomRight >= roomLeft;
        for (const right of [preferRight, !preferRight]) {
          const labelSize = Math.floor(Math.min(limitWidth, right ? roomRight : roomLeft));
          if (labelSize < Math.min(limitWidth, priority ? 40 : 72)) continue;
          const labelX = right ? left + labelGap : left - labelGap - labelSize;
          const endX = labelX + labelSize;
          const endY = labelY + labelHeight;
          if (!priority && !occupied(labelX, labelY, endX, endY, false)) continue;
          occupied(labelX, labelY, endX, endY, true);
          element.dataset.labelled = right ? "right" : "left";
          element.style.setProperty("--graph-label-width", `${labelSize}px`);
          element.style.setProperty("--graph-label-y", `${labelY - top}px`);
          shown.add(element);
          break;
        }
      };
      if (focusId) place(focusId, true);
      if (current && current !== focusId) place(current, false);
      for (const match of matches) {
        if (shown.size >= limit) break;
        place(match.id, false);
      }
      if (focusId) {
        for (const id of distance.keys()) {
          if (shown.size >= limit) break;
          place(id, false);
        }
      } else if (!matches.length) {
        for (const node of labelOrder) {
          if (shown.size >= limit) break;
          place(node.id, false);
        }
      }
      for (const element of shownLabels.current)
        if (!shown.has(element)) delete element.dataset.labelled;
      shownLabels.current = shown;
    };
    refreshLabels.current();
  }, [byId, current, distance, focusId, labelOrder, layout, matches, translations]);

  function paint(deferLabels = false) {
    const { x, y, scale, fit } = view.current;
    if (scene.current) {
      scene.current.style.transform = `translate(${x}px, ${y}px) scale(${scale})`;
      if (paintedScale.current !== scale) {
        paintedScale.current = scale;
        scene.current.style.setProperty(
          "--graph-inverse-scale",
          String(1 / scale),
        );
      }
    }
    if (zoomOutput.current) {
      const text = `${Math.round((scale / fit) * 100)}%`;
      if (zoomOutput.current.textContent !== text)
        zoomOutput.current.textContent = text;
    }
    window.clearTimeout(labelsTimer.current);
    if (deferLabels)
      labelsTimer.current = window.setTimeout(() => refreshLabels.current(), 80);
    else refreshLabels.current();
  }
  function paintNode(id: string, point = layout.positions.get(id)!) {
    const element = nodes.current.get(id);
    if (element) {
      element.style.left = `${point.x}px`;
      element.style.top = `${point.y}px`;
    }
  }
  function paintEdge(edge: PaperGraphEdge) {
    const a = layout.positions.get(edge.source)!;
    const b = layout.positions.get(edge.target)!;
    const d = `M${a.x},${a.y} L${b.x},${b.y}`;
    edges.current.get(edge.id)?.setAttribute("d", d);
    flows.current.get(edge.id)?.setAttribute("d", d);
  }
  function paintMoved(id: string) {
    paintNode(id);
    const links = incident.get(id);
    if (links) for (const edge of links) paintEdge(edge);
  }
  function stopAnimation() {
    if (animation.current) cancelAnimationFrame(animation.current);
    animation.current = 0;
    layout.dispose();
    viewport.current?.removeAttribute("data-rearranging");
  }
  function animateLayout() {
    if (animation.current || reducedMotion() || systemMotion.current?.matches)
      return;
    // Large graphs keep direct manipulation responsive without re-running the
    // global forces or repainting every edge for each dragged frame.
    if (layout.positions.size > 600 || graph.edges.length > 2400) return;
    viewport.current?.setAttribute("data-rearranging", "");
    const step = () => {
      const active = layout.tick();
      for (const [id, point] of layout.positions) paintNode(id, point);
      for (const edge of graph.edges) paintEdge(edge);
      if (active) animation.current = requestAnimationFrame(step);
      else {
        animation.current = 0;
        viewport.current?.removeAttribute("data-rearranging");
        refreshLabels.current();
      }
    };
    animation.current = requestAnimationFrame(step);
  }
  function finishDrag() {
    const previous = drag.current;
    if (!previous) return;
    drag.current = null;
    previous.capture.removeAttribute("data-dragging");
    viewport.current?.removeAttribute("data-panning");
    if (previous.capture.hasPointerCapture?.(previous.id))
      previous.capture.releasePointerCapture(previous.id);
    if (!previous.moved) return;
    if (previous.nodeId) {
      suppressClick.current = previous.nodeId;
      layout.release(previous.nodeId);
      animateLayout();
      if (!animation.current) layout.dispose();
    }
    refreshLabels.current();
  }
  function reset() {
    const element = viewport.current;
    if (!element) return;
    const { clientWidth: width, clientHeight: height } = element;
    if (!width || !height) return;
    let minX = Infinity,
      minY = Infinity,
      maxX = -Infinity,
      maxY = -Infinity;
    for (const { x, y } of layout.positions.values()) {
      minX = Math.min(minX, x);
      minY = Math.min(minY, y);
      maxX = Math.max(maxX, x);
      maxY = Math.max(maxY, y);
    }
    const fit = layout.positions.size
      ? Math.min(
          1,
          Math.max(1, width - 52) / Math.max(1, maxX - minX),
          Math.max(1, height - 52) / Math.max(1, maxY - minY),
        )
      : 1;
    view.current = {
      x: layout.positions.size ? (width - (minX + maxX) * fit) / 2 : 0,
      y: layout.positions.size ? (height - (minY + maxY) * fit) / 2 : 0,
      scale: fit,
      fit,
      width,
      height,
      edited: false,
    };
    paint();
  }
  function pan(dx: number, dy: number, deferLabels = false) {
    const v = view.current;
    v.x += dx;
    v.y += dy;
    v.edited = true;
    paint(deferLabels);
  }
  function zoom(factor: number, x?: number, y?: number, deferLabels = false) {
    const element = viewport.current;
    if (!element) return;
    const v = view.current;
    const next = Math.min(8, Math.max(v.fit * 0.35, v.scale * factor));
    if (next === v.scale) return;
    const ratio = next / v.scale;
    const cx = x ?? element.clientWidth / 2;
    const cy = y ?? element.clientHeight / 2;
    v.x = cx - (cx - v.x) * ratio;
    v.y = cy - (cy - v.y) * ratio;
    v.scale = next;
    v.edited = true;
    paint(deferLabels);
  }
  function reveal(id: string) {
    const point = layout.positions.get(id)!;
    const element = viewport.current;
    if (!element?.clientWidth || !element.clientHeight) return;
    const { x, y, scale } = view.current;
    const left = x + point.x * scale;
    const top = y + point.y * scale;
    const insetX = Math.min(32, element.clientWidth / 2);
    const insetY = Math.min(32, element.clientHeight / 2);
    const dx =
      Math.max(insetX, Math.min(element.clientWidth - insetX, left)) - left;
    const dy =
      Math.max(insetY, Math.min(element.clientHeight - insetY, top)) - top;
    if (dx || dy) pan(dx, dy);
  }
  useLayoutEffect(() => {
    const element = viewport.current;
    if (!element) return;
    const savedView = restoreView.current;
    restoreView.current = undefined;
    if (savedView) {
      view.current = { ...savedView };
      paint();
    } else reset();
    const observer =
      typeof ResizeObserver === "undefined"
        ? null
        : new ResizeObserver(() => {
            const v = view.current;
            const { clientWidth: width, clientHeight: height } = element;
            if (!width || !height || (v.width === width && v.height === height))
              return;
            if (!v.edited) {
              reset();
              return;
            }
            v.x += (width - v.width) / 2;
            v.y += (height - v.height) / 2;
            v.width = width;
            v.height = height;
            paint();
          });
    observer?.observe(element);
    const wheel = (event: WheelEvent) => {
      event.preventDefault();
      const rect = element.getBoundingClientRect();
      zoom(
        Math.exp(-Math.max(-100, Math.min(100, event.deltaY)) * 0.003),
        event.clientX - rect.left,
        event.clientY - rect.top,
        true,
      );
    };
    element.addEventListener("wheel", wheel, { passive: false });
    const media = window.matchMedia?.("(prefers-reduced-motion: reduce)");
    systemMotion.current = media ?? null;
    const updateMotion = () => {
      if (!reducedMotion() && !media?.matches) return;
      stopAnimation();
      refreshLabels.current();
    };
    media?.addEventListener("change", updateMotion);
    const unsubscribe = subscribeMotion(updateMotion);
    return () => {
      observer?.disconnect();
      element.removeEventListener("wheel", wheel);
      unsubscribe();
      media?.removeEventListener("change", updateMotion);
      systemMotion.current = null;
      window.clearTimeout(labelsTimer.current);
      stopAnimation();
      if (drag.current) {
        const { capture, id } = drag.current;
        drag.current = null;
        capture.removeAttribute("data-dragging");
        element.removeAttribute("data-panning");
        if (capture.hasPointerCapture?.(id)) capture.releasePointerCapture(id);
      }
    };
  }, [layout]); // Only graph/layout changes reset the viewport; selection does not.
  function choose(node: PaperGraphNode) {
    setSelection({ baseline: selectedId, id: node.id });
    if (node.document) onSelect(node.document);
  }
  function clearSelection() {
    const panel = inspector.current;
    if (panel?.contains(panel.ownerDocument.activeElement))
      searchButton.current?.focus({ preventScroll: true });
    setSelection({ baseline: selectedId, id: null });
    setQuery("");
    setFocused(null);
    setHovered(null);
    setExploring(false);
  }
  function center(node: PaperGraphNode) {
    const point = layout.positions.get(node.id)!;
    const element = viewport.current;
    if (!element) return;
    const v = view.current;
    v.scale = Math.max(v.scale, 0.85);
    v.x = element.clientWidth / 2 - point.x * v.scale;
    v.y = element.clientHeight / 2 - point.y * v.scale;
    v.edited = true;
    paint();
    choose(node);
  }
  function cameraKey(event: KeyboardEvent<HTMLDivElement>) {
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    const direction = directions[event.key as keyof typeof directions];
    if (event.key === "+" || event.key === "=") zoom(1.25);
    else if (event.key === "-") zoom(1 / 1.25);
    else if (event.key === "0") reset();
    else if (event.key === "Escape" && inspectorOpen) clearSelection();
    else if (direction && event.target === event.currentTarget) {
      const step = event.shiftKey ? 160 : 64;
      pan(-direction[0] * step, -direction[1] * step);
    } else return;
    event.preventDefault();
  }
  function nodeKey(event: KeyboardEvent<HTMLButtonElement>, id: string) {
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    const direction = directions[event.key as keyof typeof directions];
    if (!direction) return;
    event.preventDefault();
    event.stopPropagation();
    const point = layout.positions.get(id)!;
    if (event.shiftKey) {
      const step = 20 / view.current.scale;
      layout.pin(id, point.x + direction[0] * step, point.y + direction[1] * step);
      paintMoved(id);
      layout.release(id);
      animateLayout();
      if (!animation.current) {
        layout.dispose();
        refreshLabels.current();
      }
      reveal(id);
      return;
    }
    setHovered(null);
    let next: string | undefined;
    let best = Infinity;
    for (const [candidate, neighbor] of layout.positions) {
      const dx = neighbor.x - point.x;
      const dy = neighbor.y - point.y;
      const along = dx * direction[0] + dy * direction[1];
      if (along <= 0) continue;
      const across = Math.abs(dx * direction[1] - dy * direction[0]);
      const score = along + 2 * across;
      if (score < best) {
        best = score;
        next = candidate;
      }
    }
    if (next) nodes.current.get(next)?.focus({ preventScroll: true });
  }
  const list = useMemo(
    () =>
      terms.length
        ? matches
        : currentNode
          ? [...related.keys()].map((id) => byId.get(id)!)
          : paperNodes,
    [byId, currentNode, matches, paperNodes, related, terms],
  );
  return (
    <div
      className="paper-graph"
      data-exploring={inspectorOpen || undefined}
    >
      <div className="paper-graph-toolbar">
        <span className="paper-graph-gesture-hint" aria-hidden="true">
          拖动空白平移 · 滚轮缩放
        </span>
        <div className="paper-graph-zoom">
          <Button
            ref={searchButton}
            variant="ghost"
            size="icon-sm"
            aria-label="搜索图谱"
            title="搜索和文字视图"
            aria-controls={inspectorId}
            aria-expanded={inspectorOpen}
            onClick={() => {
              if (inspectorOpen) clearSelection();
              else setExploring(true);
            }}
          >
            <Search aria-hidden="true" />
          </Button>
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label="缩小图谱"
            title="缩小（−）"
            onClick={() => zoom(1 / 1.25)}
          >
            <Minus aria-hidden="true" />
          </Button>
          <output ref={zoomOutput} aria-label="图谱缩放" aria-live="off">
            100%
          </output>
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label="放大图谱"
            title="放大（+）"
            onClick={() => zoom(1.25)}
          >
            <Plus aria-hidden="true" />
          </Button>
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label="复位图谱"
            title="适应画布（0）"
            onClick={reset}
          >
            <Maximize aria-hidden="true" />
          </Button>
        </div>
      </div>
      <div className="paper-graph-caption">
        <span id={hintId}>
          {paperNodes.length} 篇论文 ·{" "}
          {graph.edges.length} 条关系
          <span className="sr-only">
            。拖动空白平移，滚轮缩放。画布方向键平移，加号与减号缩放，0 适应画布。
            节点上按方向键切换，按 Shift 与方向键移动节点，按回车选择。
          </span>
        </span>
        <span className="paper-graph-legend">
          <span
            className="paper-graph-legend-mark"
            data-kind="paper"
            aria-hidden="true"
          />
          论文 · 关联越多越大
        </span>
        <div
          className="paper-graph-legend-toggles"
          role="group"
          aria-label="图谱关系类型"
        >
          {(["author", "venue", "manual"] as const).map((kind) => (
            <Button
              key={kind}
              data-kind={kind}
              variant="ghost"
              size="xs"
              className="paper-graph-legend-toggle"
              aria-pressed={filters[kind]}
              title={`${filters[kind] ? "隐藏" : "显示"}${labels[kind]}关系`}
              onClick={() =>
                setFilters((previous) => ({
                  ...previous,
                  [kind]: !previous[kind],
                }))
              }
            >
              <span
                className="paper-graph-legend-mark"
                data-kind={kind}
                aria-hidden="true"
              />
              {labels[kind]}
            </Button>
          ))}
        </div>
      </div>
      <div className="paper-graph-body">
        <div
          className="paper-graph-viewport"
          ref={viewport}
          role="group"
          tabIndex={0}
          aria-label="图谱画布"
          onKeyDown={cameraKey}
          aria-describedby={hintId}
          onPointerDown={(event) => {
            if (
              event.button !== 0 ||
              drag.current ||
              (event.target as Element).closest("button")
            )
              return;
            drag.current = {
              id: event.pointerId,
              x: event.clientX,
              y: event.clientY,
              startX: event.clientX,
              startY: event.clientY,
              originX: 0,
              originY: 0,
              moved: false,
              capture: event.currentTarget,
            };
            event.currentTarget.setPointerCapture(event.pointerId);
            event.currentTarget.setAttribute("data-panning", "");
          }}
          onPointerMove={(event) => {
            const previous = drag.current;
            if (!previous || previous.id !== event.pointerId) return;
            const dx = event.clientX - previous.startX,
              dy = event.clientY - previous.startY;
            if (!previous.moved && Math.hypot(dx, dy) < 4) return;
            previous.moved = true;
            if (previous.nodeId) {
              previous.capture.setAttribute("data-dragging", "");
              layout.pin(
                previous.nodeId,
                previous.originX + dx / view.current.scale,
                previous.originY + dy / view.current.scale,
              );
              paintMoved(previous.nodeId);
              animateLayout();
            } else {
              pan(event.clientX - previous.x, event.clientY - previous.y, true);
            }
            previous.x = event.clientX;
            previous.y = event.clientY;
          }}
          onPointerUp={(event) => {
            if (drag.current?.id === event.pointerId) finishDrag();
          }}
          onPointerCancel={(event) => {
            if (drag.current?.id === event.pointerId) finishDrag();
          }}
          onLostPointerCapture={(event) => {
            if (drag.current?.id === event.pointerId) finishDrag();
          }}
        >
          <div
            ref={scene}
            className="paper-graph-scene"
            style={{ width: layout.width, height: layout.height }}
          >
            <svg
              className="paper-graph-edges"
              width={layout.width}
              height={layout.height}
              aria-hidden="true"
            >
              {graph.edges.map((edge) => {
                const a = layout.positions.get(edge.source)!,
                  b = layout.positions.get(edge.target)!;
                const active =
                  !highlighted.size ||
                  (highlighted.has(edge.source) &&
                    highlighted.has(edge.target));
                const near =
                  distance.has(edge.source) && distance.has(edge.target);
                const line = `M${a.x},${a.y} L${b.x},${b.y}`;
                return (
                  <Fragment key={edge.id}>
                    <path
                      className="paper-graph-edge"
                      ref={(element) => {
                        if (element) edges.current.set(edge.id, element);
                        else edges.current.delete(edge.id);
                      }}
                      data-kind={edge.kind}
                      data-dim={!active || undefined}
                      data-active={near || undefined}
                      d={line}
                    />
                    {flowIds.has(edge.id) && (
                      <path
                        className="paper-graph-flow"
                        ref={(element) => {
                          if (element) flows.current.set(edge.id, element);
                          else flows.current.delete(edge.id);
                        }}
                        data-kind={edge.kind}
                        data-reverse={
                          distance.get(edge.target)! <
                            distance.get(edge.source)! || undefined
                        }
                        d={line}
                      />
                    )}
                  </Fragment>
                );
              })}
            </svg>
            {graph.nodes.map((node) => {
              const point = layout.positions.get(node.id)!;
              const translated = translations.get(node.id);
              return (
                <button
                  key={node.id}
                  ref={(element) => {
                    if (element) nodes.current.set(node.id, element);
                    else nodes.current.delete(node.id);
                  }}
                  type="button"
                  className="paper-graph-node"
                  data-kind={node.kind}
                  data-selected={current === node.id || undefined}
                  data-dim={
                    (highlighted.size > 0 && !highlighted.has(node.id)) ||
                    undefined
                  }
                  style={
                    {
                      left: point.x,
                      top: point.y,
                      "--node-size": `${nodeSizes.get(node.id)}px`,
                    } as CSSProperties
                  }
                  title={translated ? `${node.label}\n${translated}` : node.label}
                  aria-label={`${labels[node.kind]}：${node.label}${translated ? `，译名：${translated}` : ""}`}
                  tabIndex={tabbableId === node.id ? 0 : -1}
                  aria-pressed={current === node.id}
                  data-focus={focusId === node.id || undefined}
                  onMouseEnter={() => setHovered(node.id)}
                  onMouseLeave={() => setHovered(null)}
                  onFocus={() => {
                    setTabStop(node.id);
                    setFocused(node.id);
                    if (!drag.current) reveal(node.id);
                  }}
                  onBlur={() => setFocused(null)}
                  onPointerDown={(event) => {
                    if (event.button !== 0 || drag.current) return;
                    event.stopPropagation();
                    suppressClick.current = null;
                    const point = layout.positions.get(node.id)!;
                    drag.current = {
                      id: event.pointerId,
                      nodeId: node.id,
                      x: event.clientX,
                      y: event.clientY,
                      startX: event.clientX,
                      startY: event.clientY,
                      originX: point.x,
                      originY: point.y,
                      moved: false,
                      capture: event.currentTarget,
                    };
                    event.currentTarget.setPointerCapture(event.pointerId);
                  }}
                  onClick={(event) => {
                    if (suppressClick.current === node.id) {
                      suppressClick.current = null;
                      if (event.detail !== 0) return;
                    }
                    choose(node);
                  }}
                  onKeyDown={(event) => nodeKey(event, node.id)}
                  onDoubleClick={() => {
                    if (node.document) onOpen(node.document);
                  }}
                >
                  <span className="paper-graph-dot" aria-hidden="true" />
                  <span className="paper-graph-node-label">
                    <span className="truncate">{node.label}</span>
                    {translated && (
                      <span className="paper-graph-node-translation truncate">
                        {translated}
                      </span>
                    )}
                  </span>
                </button>
              );
            })}
          </div>
          {!graph.nodes.length && (
            <p className="paper-graph-empty">当前筛选中没有论文</p>
          )}
        </div>
        <aside
          ref={inspector}
          id={inspectorId}
          className="paper-graph-inspector"
          aria-label="图谱文字视图"
        >
          <label htmlFor={inputId}>搜索图谱</label>
          <Input
            ref={searchInput}
            id={inputId}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="论文、作者或出处"
          />
          {currentNode && (
            <div className="paper-graph-current">
              <span>
                {labels[currentNode.kind]} · {currentNode.label}
                {translations.has(currentNode.id) && (
                  <span className="paper-graph-inspector-translation">
                    {translations.get(currentNode.id)}
                  </span>
                )}
              </span>
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label="清除图谱聚焦"
                onClick={clearSelection}
              >
                <X aria-hidden="true" />
              </Button>
            </div>
          )}
          {currentNode?.document && (
            <div className="paper-graph-inspector-actions">
              <Button
                variant="outline"
                size="sm"
                onClick={() => onDetails(currentNode.document!)}
              >
                论文详情
              </Button>
              <Button
                variant="outline"
                size="sm"
                onClick={() => onOpen(currentNode.document!)}
              >
                打开选中论文
              </Button>
            </div>
          )}
          <h3>
            {terms.length ? "搜索结果" : currentNode ? "相关论文" : "全部论文"}{" "}
            <span>{list.length}</span>
          </h3>
          <ul ref={results} className="paper-graph-results" role="list">
            {list.map((node) => (
              <li key={node.id}>
                <Button
                  variant="ghost"
                  className="paper-graph-result"
                  onClick={() => center(node)}
                  onFocus={() => setFocused(node.id)}
                  onBlur={() => setFocused(null)}
                  aria-pressed={current === node.id}
                >
                  <span>{node.label}</span>
                  {translations.has(node.id) && (
                    <span className="paper-graph-inspector-translation">
                      {translations.get(node.id)}
                    </span>
                  )}
                  <small>
                    {related.has(node.id) && !terms.length
                      ? [...related.get(node.id)!].join("；")
                      : labels[node.kind]}
                  </small>
                </Button>
                {node.document && (
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    aria-label={`打开论文：${node.label}`}
                    onClick={() => onOpen(node.document!)}
                  >
                    <ExternalLink aria-hidden="true" />
                  </Button>
                )}
              </li>
            ))}
          </ul>
          {!list.length && (
            <p className="paper-graph-no-results">
              {terms.length
                ? "未找到匹配节点"
                : currentNode
                  ? "没有当前已启用类型的关联"
                  : "暂无论文"}
            </p>
          )}
        </aside>
      </div>
    </div>
  );
}

export default PaperGraph;
