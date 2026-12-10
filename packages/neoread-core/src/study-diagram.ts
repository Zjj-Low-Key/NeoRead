type Point = [number, number];
export type StudyDiagram = { caption: string } & (
  | { kind: "projection"; points: Point[]; direction: Point; label: string }
  | { kind: "curve"; points: Point[]; label: string }
  | { kind: "flow"; steps: string[] }
);

export const diagramInstructions = `添加教学示意字段 diagram，不要返回图片链接、SVG 或代码。选一种：
- {kind:"projection", caption:"在正文中也解释的示例及意义", points:[[x,y],...], direction:[x,y], label:"投影方向"}（3–16 点，非零方向；程序计算投影）
- {kind:"curve", caption:"说明函数、示例参数与曲线含义", points:[[x,y],...], label:"函数名"}（3–16 点，按 x 严格递增，用正文中给出的公式算出）
- {kind:"flow", caption:"说明这些步骤之间的关系", steps:["输入", "关键操作", "输出"]}（2–4 步，每步最多 16 字）。
数值范围 [-10000,10000]，标题最多 100 字，标签最多 16 字。不编造实验数值，不把教学示意当作论文原图。数学必填；经典论文没有原文配图时必填。`;

const short = (value: unknown, max: number): value is string => typeof value === "string" && !!value.trim() && value.length <= max && !/[\r\n<>]/.test(value);
const point = (value: unknown): value is Point => Array.isArray(value) && value.length === 2 && value.every(n => typeof n === "number" && Number.isFinite(n) && Math.abs(n) <= 10000);
export function parseStudyDiagram(value: unknown): StudyDiagram | undefined {
  if (!value || typeof value !== "object") return;
  const { kind, caption, points, direction, label, steps } = value as Record<string, unknown>;
  if (!short(caption, 100)) return;
  if (kind === "flow" && Array.isArray(steps) && steps.length >= 2 && steps.length <= 4 && steps.every(s => short(s, 16)))
    return { kind, caption, steps };
  if (!short(label, 16) || !Array.isArray(points) || points.length < 3 || points.length > 16 || !points.every(point)) return;
  if (kind === "projection" && point(direction) && Math.hypot(...direction) >= 1e-6) return { kind, caption, label, points, direction };
  if (kind === "curve" && points.every((p, i) => !i || p[0] > points[i - 1][0])) return { kind, caption, label, points };
}

export function studyDiagram(value: unknown, title: string, date: string): StudyDiagram | undefined {
  return parseStudyDiagram(value) ?? (date === "2026-12-09" && title.startsWith("截断 SVD：") ? {
    kind: "projection", label: "第一右奇异向量", direction: [2, 1],
    points: [[-4.45,-1.1],[-3.55,-2.9],[-2.35,-0.3],[-1.65,-1.7],[1.65,1.7],[2.35,0.3],[3.55,2.9],[4.45,1.1]],
    caption: "教学示例：投影保留主方向上的坐标，舍弃虚线所示的垂直残差。示例点非论文实验数据。",
  } : undefined);
}
