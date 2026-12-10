import type {
  CouplingGraphDiagram,
  CurveDiagram,
  MatrixPanel,
  Point,
  ProjectionDiagram,
  SemanticRole,
  StudyDiagram,
} from "./study-diagram";
import { sanitizeCustomSvg } from "./custom-svg";

// Pure SVG primitives: the same geometry is used by Electron, offline WebView and file export.
const ink = "#243449",
  muted = "#526479",
  rule = "#d8e2ed",
  paper = "#ffffff";
const palette: Record<SemanticRole, [string, string]> = {
  primary: ["#DBEAFE", "#1D4ED8"],
  eliminated: ["#FEF3C7", "#B45309"],
  coupling: ["#FEE2E2", "#DC2626"],
  zero: ["#F8FAFC", "#94A3B8"],
};
const blue = palette.primary[1],
  red = palette.coupling[1];
const seq = (n: number) => Array.from({ length: n }, (_, i) => i);
function node<K extends keyof SVGElementTagNameMap>(
  tag: K,
  attrs: Record<string, string | number>,
  parent?: SVGElement,
) {
  const el = document.createElementNS("http://www.w3.org/2000/svg", tag);
  for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v));
  parent?.append(el);
  return el;
}
function box(
  g: SVGElement,
  x: number,
  y: number,
  w: number,
  h: number,
  fill = paper,
  stroke = rule,
  rx = 6,
) {
  return node("rect", { x, y, width: w, height: h, rx, fill, stroke }, g);
}
function line(
  g: SVGElement,
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  stroke = rule,
  width = 1,
  dash = "none",
) {
  return node(
    "line",
    { x1, y1, x2, y2, stroke, "stroke-width": width, "stroke-dasharray": dash },
    g,
  );
}
function dot(
  g: SVGElement,
  x: number,
  y: number,
  r: number,
  fill: string,
  stroke = fill,
) {
  return node(
    "circle",
    { cx: x, cy: y, r, fill, stroke, "stroke-width": 1.5 },
    g,
  );
}
function path(
  g: SVGElement,
  d: string,
  stroke: string,
  width = 1.5,
  dash = "none",
) {
  return node(
    "path",
    {
      d,
      fill: "none",
      stroke,
      "stroke-width": width,
      "stroke-dasharray": dash,
    },
    g,
  );
}
// Reserve a bounded label slot even for unusually long CJK labels. Full text stays accessible.
function text(
  g: SVGElement,
  x: number,
  y: number,
  s: string,
  max: number,
  size = 12,
  anchor = "middle",
  fill = ink,
) {
  const t = node(
    "text",
    { x, y, "font-size": size, "text-anchor": anchor, fill },
    g,
  );
  t.textContent = s;
  const estimate =
    Array.from(s).reduce((w, c) => w + (c.charCodeAt(0) < 128 ? 0.65 : 1), 0) *
    size;
  if (estimate > max) {
    t.setAttribute("textLength", String(max));
    t.setAttribute("lengthAdjust", "spacingAndGlyphs");
  }
  return t;
}
function legend(
  g: SVGElement,
  x: number,
  y: number,
  role: SemanticRole,
  label: string,
  width: number,
) {
  const [fill, stroke] = palette[role];
  box(g, x, y - 9, 12, 10, fill, stroke, 2);
  text(g, x + 18, y, label, width, 11, "start", muted);
}
function grid(g: SVGElement, x: number, y: number, w: number, h: number) {
  box(g, x, y, w, h);
  for (let i = 1; i < 6; i++)
    line(g, x + (i * w) / 6, y + 1, x + (i * w) / 6, y + h - 1);
  for (let j = 1; j < 4; j++)
    line(g, x + 1, y + (j * h) / 4, x + w - 1, y + (j * h) / 4);
}
function projection(g: SVGElement, d: ProjectionDiagram) {
  const norm = Math.hypot(...d.direction),
    ux = d.direction[0] / norm,
    uy = d.direction[1] / norm;
  const feet: Point[] = d.points.map(([x, y]) => {
    const a = x * ux + y * uy;
    return [a * ux, a * uy];
  });
  const radius = Math.max(
      1e-8,
      ...d.points.flat().map(Math.abs),
      ...feet.flat().map(Math.abs),
    ),
    scale = 78 / radius;
  const xy = ([x, y]: Point): Point => [202 + x * scale, 116 - y * scale];
  grid(g, 30, 22, 344, 184);
  line(g, 37, 116, 367, 116, muted);
  line(g, 202, 29, 202, 200, muted);
  text(g, 366, 110, d.xLabel ?? "x", 78, 11, "end");
  text(g, 208, 36, d.yLabel ?? "y", 74, 11, "start");
  text(g, 192, 130, "0", 14, 10);
  dot(g, 202, 116, 2, muted);
  // Clip the direction to the plotting rectangle, not to the largest single coordinate.
  const reach = Math.min(
    162 / (Math.abs(ux) || Infinity),
    84 / (Math.abs(uy) || Infinity),
  );
  const length = ux === 0 ? 84 : uy === 0 ? 162 : reach;
  const tip: Point = [202 + length * ux, 116 - length * uy];
  line(g, 202 - length * ux, 116 + length * uy, ...tip, blue, 2);
  path(
    g,
    `M${tip[0] - 7 * ux + 3 * uy},${tip[1] + 7 * uy + 3 * ux} L${tip} L${tip[0] - 7 * ux - 3 * uy},${tip[1] + 7 * uy - 3 * ux}`,
    blue,
    2,
  );
  const marks = d.points.map(xy),
    projected = feet.map(xy);
  const occupied = [...marks, ...projected].map(([x, y]) => [
    x - 5,
    y - 5,
    x + 5,
    y + 5,
  ]);
  for (const [i, [x, y]] of marks.entries()) {
    const [px, py] = projected[i],
      dist = Math.hypot(x - px, y - py);
    if (dist > 1) {
      line(g, x, y, px, py, red, 1.5, "4 3");
      if (dist > 9) {
        const a = ((x - px) * 5) / dist,
          b = ((y - py) * 5) / dist;
        path(
          g,
          `M${px + a},${py + b} l${5 * ux},${-5 * uy} l${-a},${-b}`,
          muted,
          1,
        );
      }
    }
  }
  for (const [i, [x, y]] of marks.entries()) {
    const [px, py] = projected[i];
    dot(g, x, y, 4.7, paper, ink);
    dot(g, px, py, 2.8, blue);
    const name = d.pointLabels?.[i] ?? String(i + 1),
      w = Math.min(60, Math.max(8, name.length * 10));
    const pointTitle = node("title", {}, g.lastElementChild as SVGElement);
    pointTitle.textContent = name;
    for (const [lx, ly] of [
      [x + 7, y - 6],
      [x - w - 7, y - 6],
      [x + 7, y + 16],
      [x - w - 7, y + 16],
    ]) {
      const area = [lx, ly - 11, lx + w, ly + 2];
      if (
        area[0] < 32 ||
        area[1] < 24 ||
        area[2] > 371 ||
        area[3] > 203 ||
        occupied.some(
          (b) =>
            b[0] < area[2] &&
            area[0] < b[2] &&
            b[1] < area[3] &&
            area[1] < b[3],
        )
      )
        continue;
      text(g, lx, ly, name, w, 10, "start");
      occupied.push(area);
      break;
    }
  }
  box(g, 392, 22, 222, 184);
  text(g, 408, 49, "正交投影", 160, 15, "start");
  line(g, 406, 72, 432, 72, blue, 2);
  text(g, 443, 76, d.label, 154, 12, "start", blue);
  dot(g, 419, 104, 4.7, paper, ink);
  text(g, 443, 108, "原始点", 150, 12, "start");
  dot(g, 419, 136, 3, blue);
  text(g, 443, 140, "在子空间上的投影", 150, 12, "start");
  line(g, 406, 168, 432, 168, red, 1.5, "4 3");
  text(g, 443, 172, "正交残差", 150, 12, "start", red);
}
function curve(g: SVGElement, d: CurveDiagram) {
  const a = d.points[0][0],
    b = d.points.at(-1)![0],
    ys = d.points.map((p) => p[1]),
    lo = Math.min(...ys),
    hi = Math.max(...ys);
  const sx = (x: number) => 56 + ((x - a) / (b - a)) * 358,
    sy = (y: number) => (hi === lo ? 119 : 190 - ((y - lo) / (hi - lo)) * 140);
  grid(g, 48, 41, 374, 157);
  line(g, 48, 198, 422, 198, muted);
  line(g, 48, 41, 48, 198, muted);
  text(g, 50, 25, d.yLabel ?? "y", 180, 12, "start");
  text(g, 414, 232, d.xLabel ?? "x", 200, 12, "end");
  text(g, 55, 214, String(a), 75, 10, "start");
  text(g, 415, 214, String(b), 75, 10, "end");
  node(
    "polyline",
    {
      points: d.points.map(([x, y]) => `${sx(x)},${sy(y)}`).join(" "),
      stroke: blue,
      "stroke-width": 2,
      fill: "none",
    },
    g,
  );
  for (const [x, y] of d.points) dot(g, sx(x), sy(y), 2.8, blue);
  box(g, 441, 41, 173, 157);
  text(g, 454, 63, d.label, 145, 13, "start", blue);
  for (const [i, h] of (d.highlights ?? []).entries()) {
    const j = d.points.findIndex(([x]) => x >= h.x),
      [xr, yr] = d.points[j],
      [xl, yl] = d.points[Math.max(0, j - 1)];
    const y = xr === xl ? yr : yl + (yr - yl) * ((h.x - xl) / (xr - xl));
    line(g, sx(h.x), sy(y), sx(h.x), 198, red, 1, "3 3");
    dot(g, sx(h.x), sy(y), 3.5, palette.coupling[0], red);
    text(g, 454, 85 + i * 19, `${h.label} · ${h.x}`, 148, 11, "start");
  }
}
function matrix(g: SVGElement, p: MatrixPanel, x: number) {
  const y = 51,
    size = 148,
    w = size / p.cols,
    h = size / p.rows;
  text(g, x + size / 2, 23, p.title, 225, 13);
  box(g, x, y, size, size, palette.zero[0], rule, 2);
  for (const i of seq(p.rows)) {
    if (i) line(g, x, y + i * h, x + size, y + i * h);
    if (p.rowLabels)
      text(g, x - 5, y + (i + 0.5) * h + 4, p.rowLabels[i], 48, 11, "end");
  }
  for (const i of seq(p.cols)) {
    if (i) line(g, x + i * w, y, x + i * w, y + size);
    if (p.colLabels)
      text(g, x + (i + 0.5) * w, y - 6, p.colLabels[i], w - 3, 11);
  }
  for (const b of p.blocks) {
    const [fill, stroke] = palette[b.role],
      ww = (b.c1 - b.c0) * w,
      hh = (b.r1 - b.r0) * h;
    box(
      g,
      x + b.c0 * w + 1.5,
      y + b.r0 * h + 1.5,
      ww - 3,
      hh - 3,
      fill,
      stroke,
      2,
    );
    text(
      g,
      x + ((b.c0 + b.c1) * w) / 2,
      y + ((b.r0 + b.r1) * h) / 2 + 4,
      b.label,
      ww - 6,
      12,
      "middle",
      b.role === "zero" ? muted : stroke,
    );
  }
}
function coupling(
  g: SVGElement,
  d: CouplingGraphDiagram,
  x: number,
  after: boolean,
) {
  const edges = after ? d.rightEdges : d.leftEdges;
  text(g, x + 124, 23, after ? d.rightTitle : d.leftTitle, 240, 13);
  box(g, x, 36, 248, 170);
  const pos = new Map(
    d.nodes.map((n) => [
      n.id,
      [x + 53 + n.col * 140, 59 + n.order * 42] as Point,
    ]),
  );
  const reserved = [...pos.values()].map(([nx, ny]) => [
    nx - 22,
    ny - 14,
    nx + 22,
    ny + 14,
  ]);
  for (const e of edges) {
    const [x1, y1] = pos.get(e.from)!,
      [x2, y2] = pos.get(e.to)!,
      arc = x1 === x2;
    const bend = x1 < x + 124 ? -36 : 36;
    const induced = e.role === "induced",
      color = induced ? red : muted;
    const edge = path(
      g,
      arc
        ? `M${x1},${y1} Q${x1 + bend},${(y1 + y2) / 2} ${x2},${y2}`
        : `M${x1},${y1} L${x2},${y2}`,
      color,
      induced ? 2.4 : 1.5,
      induced ? "5 3" : "none",
    );
    if (e.label) {
      node("title", {}, edge).textContent = e.label;
      const lx = (x1 + x2) / 2 + (arc ? bend / 2 : 0),
        mid = (y1 + y2) / 2;
      const w = Math.min(57, Math.max(11, e.label.length * 10));
      for (const dy of [-5, 11, -19, 23]) {
        const ly = mid + dy,
          b = [lx - w / 2, ly - 11, lx + w / 2, ly + 2];
        if (
          b[0] < x ||
          b[2] > x + 248 ||
          b[1] < 37 ||
          b[3] > 204 ||
          reserved.some(
            (r) => r[0] < b[2] && b[0] < r[2] && r[1] < b[3] && b[1] < r[3],
          )
        )
          continue;
        text(g, lx, ly, e.label, w, 10, "middle", color);
        reserved.push(b);
        break;
      }
    }
  }
  for (const n of d.nodes) {
    const [nx, ny] = pos.get(n.id)!,
      [fill, stroke] = palette[n.role],
      hidden = after && n.role === "eliminated";
    const group = node("g", { opacity: hidden ? 0.45 : 1 }, g);
    if (n.role === "primary")
      box(group, nx - 22, ny - 13, 44, 26, fill, stroke);
    else
      dot(group, nx, ny, 14, fill, stroke).setAttribute(
        "stroke-dasharray",
        hidden ? "3 2" : "none",
      );
    text(
      group,
      nx,
      ny + 4,
      n.label,
      n.role === "primary" ? 38 : 24,
      12,
      "middle",
      stroke,
    );
  }
}
export function studySvg(d: StudyDiagram): SVGSVGElement | HTMLImageElement {
  if (d.kind === "custom_svg") {
    // A separate SVG image document per illustration: fragment IDs cannot collide
    // with the host UI or another card, and model markup never becomes live page DOM.
    const image = document.createElement("img");
    image.alt = d.caption;
    image.width = 680; image.height = 260;
    const safe = sanitizeCustomSvg(d.svg);
    if (safe) image.src = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(safe);
    return image;
  }
  const svg = node("svg", {
    viewBox: "0 0 640 250",
    role: "img",
    "aria-label": d.caption,
    "font-family": "system-ui,sans-serif",
  });
  box(svg, 0, 0, 640, 250, "#F8FAFC", "none", 8);
  switch (d.kind) {
    case "projection":
      projection(svg, d);
      break;
    case "curve":
      curve(svg, d);
      break;
    case "matrix_transform":
      matrix(svg, d.left, 66);
      matrix(svg, d.right, 437);
      text(svg, 320, 110, d.opLabel, 154, 12);
      path(svg, "M255 126H384 m-8 -5 8 5 -8 5", muted);
      legend(svg, 64, 230, "primary", "保留块", 80);
      legend(svg, 184, 230, "eliminated", "被消去块", 90);
      legend(svg, 316, 230, "coupling", "新增耦合 / fill-in", 140);
      legend(svg, 506, 230, "zero", "零块", 70);
      break;
    case "coupling_graph":
      coupling(svg, d, 16, false);
      coupling(svg, d, 376, true);
      path(svg, "M286 123H354 m-8 -5 8 5 -8 5", muted);
      legend(svg, 57, 232, "primary", "主变量", 90);
      legend(svg, 207, 232, "eliminated", "被消去变量", 95);
      line(svg, 394, 228, 420, 228, red, 2, "5 3");
      text(svg, 429, 232, "新增直接耦合", 130, 11, "start");
      break;
    case "flow":
      d.steps.forEach((step, i) => {
        const y = 125 + (i - (d.steps.length - 1) / 2) * 53;
        box(svg, 170, y - 17, 300, 34);
        text(svg, 320, y + 4, step, 270);
        if (i + 1 < d.steps.length)
          path(svg, `M320 ${y + 17}v16 m-4 -4 4 4 4 -4`, muted);
      });
      break;
  }
  return svg;
}
