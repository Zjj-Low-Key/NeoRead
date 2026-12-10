import { Ajv } from "ajv";
import legacySchema from "./study-diagram-legacy.schema.json";
import schema from "./study-diagram.schema.json";
import { sanitizeCustomSvg, type CustomSvgDiagram } from "./custom-svg";

export type Point = [number, number];
export type SemanticRole = "primary" | "eliminated" | "coupling" | "zero";
interface Plot {
  caption: string;
  label: string;
  points: Point[];
  xLabel?: string;
  yLabel?: string;
}
export interface ProjectionDiagram extends Plot {
  kind: "projection";
  direction: Point;
  pointLabels?: string[];
}
export interface CurveDiagram extends Plot {
  kind: "curve";
  highlights?: { x: number; label: string }[];
}
export interface MatrixBlock {
  r0: number;
  r1: number;
  c0: number;
  c1: number;
  label: string;
  role: SemanticRole;
}
export interface MatrixPanel {
  title: string;
  rows: number;
  cols: number;
  blocks: MatrixBlock[];
  rowLabels?: string[];
  colLabels?: string[];
}
export interface MatrixTransformDiagram {
  kind: "matrix_transform";
  left: MatrixPanel;
  right: MatrixPanel;
  opLabel: string;
  caption: string;
}
export interface CouplingNode {
  id: string;
  label: string;
  col: 0 | 1;
  order: number;
  role: "primary" | "eliminated";
}
export interface CouplingEdge {
  from: string;
  to: string;
  role: "observation" | "induced";
  label?: string;
}
export interface CouplingGraphDiagram {
  kind: "coupling_graph";
  leftTitle: string;
  rightTitle: string;
  nodes: CouplingNode[];
  leftEdges: CouplingEdge[];
  rightEdges: CouplingEdge[];
  caption: string;
}
type MathDiagram =
  | ProjectionDiagram
  | CurveDiagram
  | MatrixTransformDiagram
  | CouplingGraphDiagram;
// Flow remains readable in already published notes; it is not part of the generation schema.
export type StudyDiagram =
  MathDiagram | CustomSvgDiagram | { kind: "flow"; steps: string[]; caption: string };

export const diagramInstructions = `【diagram 自由视觉设计规范】生成协议：${JSON.stringify(schema)}。只返回 custom_svg 或 null；旧模板仅供阅读历史笔记。经典论文优先使用原图；若视觉化不比公式清楚，留空，不硬凑。
你拥有完整的 680 × 260 画布。为本课设计一幅能独立讲清机制的科研教材插画：根据数学对象选择视觉语言，禁止固定的“左图 + 右图例”、纯文字框图或装饰性几何图。标签贴近对应对象。几何/对极约束可用光心、成像面、视锥与误差向量的透视线框；矩阵/低秩近似可用矩形比例、奇异值能量谱、消元后的 fill-in；概率/优化可用等高线、协方差椭圆和切平面；因子图可对比边缘化前后的共享节点与新增边。以本课符号、手算例为准，绝不发明论文实测数据。
根为 <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 680 260">，根不写宽高或 style。仅用 g,defs,marker,linearGradient,stop,rect,circle,ellipse,line,polyline,polygon,path,text,tspan。可用同图 url(#id) 的箭头与渐变，不能用脚本、事件、CSS、图片、外链或外部字体。射线/流向用局部 marker；正交处用小直角。背景可用铺满画布的 #FAFBFC 圆角矩形和 #E2E8F0 边线，不专画图例框。
配色：主对象 #DBEAFE/#2563EB、辅助/被消去 #FEF3C7/#D97706、误差/新增耦合 #FEE2E2/#DC2626；网格 #CBD5E1，正文 #0F172A/#475569。使用 system-ui, -apple-system, sans-serif，分区标题约 12.5px、标注 11.5px、角标不小于 10px。内容在 [20,660] × [20,240] 内。按中文约 12px/字、拉丁字符约 7px/字核算每处占宽，避免标签互遮、压线或越界。caption 用一两句指出要观察的结构及含义。`;

const valid = new Ajv().compile<MathDiagram | null>(legacySchema);
const validCustom = new Ajv().compile<CustomSvgDiagram | null>(schema);
export function parseGeneratedDiagram(value: unknown): CustomSvgDiagram | null | undefined {
  if (value == null) return null;
  if (!validCustom(value) || !value) return;
  const svg = sanitizeCustomSvg(value.svg);
  if (svg) return {kind: "custom_svg", svg, caption: value.caption};
}
function validPanel({ rows, cols, rowLabels, colLabels, blocks }: MatrixPanel) {
  if (
    (rowLabels && rowLabels.length !== rows) ||
    (colLabels && colLabels.length !== cols)
  )
    return false;
  return blocks.every(
    (b, i) =>
      b.r0 < b.r1 &&
      b.c0 < b.c1 &&
      b.r1 <= rows &&
      b.c1 <= cols &&
      !blocks.some(
        (a, j) =>
          j < i && a.r0 < b.r1 && b.r0 < a.r1 && a.c0 < b.c1 && b.c0 < a.c1,
      ),
  );
}
const short = (s: unknown, n: number): s is string =>
  typeof s === "string" && !!s.trim() && s.length <= n && !/[\r\n<>]/.test(s);
export function parseStudyDiagram(
  value: unknown,
): StudyDiagram | null | undefined {
  if (value == null) return null;
  if (typeof value === "object" && "kind" in value && value.kind === "custom_svg") return parseGeneratedDiagram(value);
  if (typeof value === "object" && "kind" in value && value.kind === "flow") {
    if (
      "caption" in value &&
      short(value.caption, 100) &&
      "steps" in value &&
      Array.isArray(value.steps) &&
      value.steps.length >= 2 &&
      value.steps.length <= 4 &&
      value.steps.every((s) => short(s, 16))
    )
      return { kind: "flow", caption: value.caption, steps: value.steps };
    return;
  }
  if (!valid(value) || !value) return;
  switch (value.kind) {
    case "projection":
      if (
        Math.hypot(...value.direction) >= 1e-6 &&
        (!value.pointLabels || value.pointLabels.length === value.points.length)
      )
        return value;
      break;
    case "curve":
      if (
        value.points.every(([x], i, a) => !i || x > a[i - 1][0]) &&
        value.highlights?.some(
          (h) => h.x < value.points[0][0] || h.x > value.points.at(-1)![0],
        ) !== true
      )
        return value;
      break;
    case "matrix_transform":
      if (validPanel(value.left) && validPanel(value.right)) return value;
      break;
    case "coupling_graph": {
      const ids = new Set(value.nodes.map((n) => n.id));
      if (
        ids.size !== value.nodes.length ||
        new Set(value.nodes.map((n) => n.col * 4 + n.order)).size !== ids.size
      )
        return;
      for (const edges of [value.leftEdges, value.rightEdges]) {
        const seen = new Set<string>();
        for (const { from, to } of edges) {
          const key = JSON.stringify([from, to].sort());
          if (from === to || !ids.has(from) || !ids.has(to) || seen.has(key))
            return;
          seen.add(key);
        }
      }
      return value;
    }
  }
}

export function studyDiagram(
  value: unknown,
  title: string,
  date: string,
): StudyDiagram | undefined {
  return (
    parseStudyDiagram(value) ??
    (value === undefined &&
    date === "2026-12-09" &&
    title.startsWith("截断 SVD：")
      ? {
          kind: "projection",
          label: "第一右奇异向量",
          direction: [2, 1],
          points: [
            [-4.45, -1.1],
            [-3.55, -2.9],
            [-2.35, -0.3],
            [-1.65, -1.7],
            [1.65, 1.7],
            [2.35, 0.3],
            [3.55, 2.9],
            [4.45, 1.1],
          ],
          caption:
            "教学示例：投影保留主方向上的坐标，舍弃虚线所示的垂直残差。示例点非论文实验数据。",
        }
      : undefined)
  );
}
