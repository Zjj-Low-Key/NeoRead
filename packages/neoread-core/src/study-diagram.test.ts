// @vitest-environment jsdom
import { expect, it } from "vitest";
import {
  parseStudyDiagram as parse,
  type MatrixTransformDiagram,
  type CouplingGraphDiagram,
  type ProjectionDiagram,
  type CurveDiagram,
} from "./study-diagram";
import { studySvg } from "./study-svg";
const projection: ProjectionDiagram = {
  kind: "projection",
  caption: "共享点投影",
  label: "span(u)",
  points: [
    [-1, -3],
    [-1, 1],
    [1, 1],
  ],
  direction: [1, 1],
};
const curve: CurveDiagram = {
  kind: "curve",
  caption: "衰减",
  label: "f",
  points: [
    [0, 5],
    [1, 2],
    [2, 1],
  ],
  highlights: [{ x: 0.5, label: "阈值" }],
  xLabel: "k",
  yLabel: "σ",
};
const a = { r0: 0, c0: 0, r1: 1, c1: 1, label: "A₁", role: "primary" as const };
const matrix: MatrixTransformDiagram = {
  kind: "matrix_transform",
  left: {
    title: "H",
    rows: 3,
    cols: 3,
    blocks: [
      a,
      { ...a, r0: 2, r1: 3, c0: 2, c1: 3, label: "D", role: "eliminated" },
    ],
  },
  right: {
    title: "S",
    rows: 2,
    cols: 2,
    blocks: [a, { ...a, c0: 1, c1: 2, label: "S₁₂", role: "coupling" }],
  },
  opLabel: "消去 p",
  caption: "消去共享点后出现 fill-in。",
};
const graph: CouplingGraphDiagram = {
  kind: "coupling_graph",
  leftTitle: "消元前",
  rightTitle: "消元后",
  nodes: [
    { id: "c1", label: "c₁", role: "primary", col: 0, order: 0 },
    { id: "c2", label: "c₂", role: "primary", col: 0, order: 2 },
    { id: "p", label: "p", role: "eliminated", col: 1, order: 1 },
  ],
  leftEdges: [
    { from: "c1", to: "p", role: "observation" },
    { from: "c2", to: "p", role: "observation" },
  ],
  rightEdges: [{ from: "c1", to: "c2", role: "induced", label: "fill-in" }],
  caption: "共享观测变为直接耦合。",
};
it("preserves legacy plots and makes coincident projection feet visible", () => {
  for (const direction of [
    [1, 1],
    [0, 1],
    [1, 0],
  ] as [number, number][]) {
    const d = { ...projection, direction };
    expect(parse(d)).toEqual(d);
    const svg = studySvg(d);
    expect(svg.textContent).toContain("正交残差");
    expect(svg.outerHTML).not.toMatch(/NaN|Infinity/);
    expect(
      svg.querySelectorAll('circle[fill="#1D4ED8"]').length,
    ).toBeGreaterThanOrEqual(d.points.length);
  }
  expect(
    parse({
      ...projection,
      xLabel: "x",
      yLabel: "y",
      pointLabels: ["z₁", "z₂", "z₃"],
    }),
  ).toBeDefined();
  expect(parse(null)).toBeNull();
  expect(parse(undefined)).toBeNull();
  expect(
    parse({ kind: "flow", steps: ["A", "B"], caption: "旧笔记" })?.kind,
  ).toBe("flow");
});
it("marks thresholds on the interpolated curve and handles flat data", () => {
  expect(parse(curve)).toEqual(curve);
  const svg = studySvg(curve);
  expect(svg.textContent).toContain("阈值");
  const marker = svg.querySelector('circle[stroke="#DC2626"]')!;
  expect(Number(marker.getAttribute("cy"))).toBeCloseTo(102.5);
  expect(
    studySvg({
      ...curve,
      points: [
        [0, 2],
        [1, 2],
        [2, 2],
      ],
    }).outerHTML,
  ).not.toMatch(/NaN|Infinity/);
});
it("uses matrix block roles and induced edges in a wide before/after comparison", () => {
  expect(parse(matrix)).toEqual(matrix);
  expect(parse(graph)).toEqual(graph);
  expect(
    studySvg(matrix).querySelector('rect[stroke="#DC2626"]'),
  ).not.toBeNull();
  const svg = studySvg(graph);
  expect(svg.getAttribute("viewBox")).toBe("0 0 640 250");
  expect(
    svg.querySelector('path[stroke="#DC2626"][stroke-dasharray]'),
  ).not.toBeNull();
});
const panel = (p: Partial<typeof matrix.left>) => ({
  ...matrix,
  left: { ...matrix.left, ...p },
});
it.each([
  panel({ rows: 1 }),
  panel({ cols: 9 }),
  panel({ rows: 2.5 }),
  panel({ blocks: [{ ...a, r0: -1 }] }),
  panel({ blocks: [{ ...a, r1: 0 }] }),
  panel({ blocks: [{ ...a, c0: 2, c1: 2 }] }),
  panel({ blocks: [{ ...a, r1: 4 }] }),
  panel({ blocks: [{ ...a, c1: 4 }] }),
  panel({ blocks: Array(17).fill(a) }),
  panel({ blocks: [a, a] }),
  panel({ rowLabels: ["x"] }),
  { ...graph, nodes: graph.nodes.slice(0, 1) },
  { ...graph, nodes: Array(9).fill(graph.nodes[0]) },
  { ...graph, nodes: [graph.nodes[0], { ...graph.nodes[1], order: 0 }] },
  { ...graph, nodes: [graph.nodes[0], { ...graph.nodes[1], id: "c1" }] },
  { ...graph, nodes: [graph.nodes[0], { ...graph.nodes[1], order: 4 }] },
  { ...graph, rightEdges: [{ from: "c2", to: "absent", role: "induced" }] },
  { ...projection, direction: [0, 0] },
  { ...projection, pointLabels: ["z"] },
  {
    ...projection,
    points: [
      [10001, 0],
      [0, 1],
      [1, 1],
    ],
  },
  {
    ...curve,
    points: [
      [1, 2],
      [1, 4],
      [2, 6],
    ],
  },
  { ...curve, highlights: [{ x: 3, label: "outside" }] },
])("rejects inconsistent diagram %#", (bad) => {
  expect(parse(bad)).toBeUndefined();
});
it("accepts the inclusive matrix and node limits", () => {
  expect(
    parse(
      panel({
        rows: 8,
        cols: 2,
        blocks: Array.from({ length: 16 }, (_, i) => ({
          ...a,
          r0: i >> 1,
          r1: (i >> 1) + 1,
          c0: i % 2,
          c1: (i % 2) + 1,
        })),
      }),
    ),
  ).toBeDefined();
  expect(
    parse({
      ...graph,
      nodes: Array.from({ length: 8 }, (_, i) => ({
        ...graph.nodes[0],
        id: String(i),
        col: i >> 2,
        order: i % 4,
      })),
      leftEdges: [],
      rightEdges: [],
    }),
  ).toBeDefined();
});
