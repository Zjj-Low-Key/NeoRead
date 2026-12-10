import type { StudyDiagram } from "../../../../packages/neoread-core/src/study-diagram";

function Graph({ diagram }: { diagram: Exclude<StudyDiagram, { kind: "flow" }> }) {
  const { points, label } = diagram;
  const projection = diagram.kind === "projection";
  const norm = projection ? Math.hypot(...diagram.direction) : 1;
  const [ux, uy] = projection ? diagram.direction.map(n => n / norm) : [0, 0];
  const dots = projection ? points.map(([x,y]) => x * ux + y * uy) : [];
  const reach = Math.max(1, ...dots.map(Math.abs)) * 1.12;
  const tip = [ux * reach, uy * reach] as const;
  const xs = points.map(p => p[0]);
  const ys = points.map(p => p[1]);
  const minX = Math.min(...xs, projection ? -Math.abs(tip[0]) : Infinity);
  const maxX = Math.max(...xs, projection ? Math.abs(tip[0]) : -Infinity);
  const minY = Math.min(...ys, projection ? -Math.abs(tip[1]) : Infinity);
  const maxY = Math.max(...ys, projection ? Math.abs(tip[1]) : -Infinity);
  const sx = 264 / Math.max(maxX - minX, 1e-6), sy = 96 / Math.max(maxY - minY, 1e-6);
  const x = (n: number) => 160 + (n - (maxX + minX) / 2) * (projection ? Math.min(sx, sy) : sx);
  const y = (n: number) => 79 - (n - (maxY + minY) / 2) * (projection ? Math.min(sx, sy) : sy);
  return <>
    <text x="160" y="15" textAnchor="middle" fill="currentColor">{label}</text>
    {projection ? <>
      <line x1={x(-tip[0])} y1={y(-tip[1])} x2={x(tip[0])} y2={y(tip[1])} stroke="currentColor" strokeWidth="2" />
      {points.map(([px, py], i) => {
        const qx = x(dots[i] * ux), qy = y(dots[i] * uy);
        return <g key={i}>
          <line x1={x(px)} y1={y(py)} x2={qx} y2={qy} stroke="currentColor" strokeOpacity=".6" strokeDasharray="3 3" />
          <circle cx={qx} cy={qy} r="3" fill="currentColor" />
          <circle cx={x(px)} cy={y(py)} r="4" fill="var(--card)" stroke="currentColor" strokeWidth="1.5" />
        </g>;
      })}
    </> : <>
      <path d="M28 31V127H292" fill="none" stroke="currentColor" strokeOpacity=".45" />
      <polyline points={points.map(([px,py]) => `${x(px)},${y(py)}`).join(" ")} fill="none" stroke="currentColor" strokeWidth="2" />
      <text x="28" y="144" fill="currentColor">{minX}</text><text x="292" y="144" textAnchor="end" fill="currentColor">{maxX}</text>
    </>}
  </>;
}

export function StudyDiagramFigure({ diagram, compact = false }: { diagram: StudyDiagram; compact?: boolean }) {
  const Container = compact ? "span" : "figure";
  const Caption = compact ? "span" : "figcaption";
  return <Container className="study-diagram">
    <svg viewBox="0 0 320 152" role="img" aria-label={diagram.caption}>
      {diagram.kind === "flow" ? diagram.steps.map((step, i) => {
        const y = 76 + (i - (diagram.steps.length - 1) / 2) * 34;
        return <g key={i}>
          <rect x="35" y={y - 12} width="250" height="24" rx="6" fill="none" stroke="currentColor" strokeOpacity=".6" />
          <text x="160" y={y + 4} textAnchor="middle" fill="currentColor">{step}</text>
          {i < diagram.steps.length - 1 && <path d={`M160 ${y + 12}v9m-3 -3 3 3 3 -3`} fill="none" stroke="currentColor" />}
        </g>;
      }) : <Graph diagram={diagram} />}
    </svg>
    <Caption className="study-diagram-caption"><b>教学示意</b> · {diagram.caption}</Caption>
  </Container>;
}
