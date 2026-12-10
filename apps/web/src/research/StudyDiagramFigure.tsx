import { useLayoutEffect, useRef } from "react";
import type { StudyDiagram } from "../../../../packages/neoread-core/src/study-diagram";
import { studySvg } from "../../../../packages/neoread-core/src/study-svg";

export function StudyDiagramFigure({
  diagram,
  compact = false,
}: {
  diagram?: StudyDiagram | null;
  compact?: boolean;
}) {
  const host = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    if (diagram && host.current)
      host.current.replaceChildren(studySvg(diagram));
  }, [diagram, compact]);
  if (!diagram) return null;
  const Container = compact ? "span" : "figure";
  const Caption = compact ? "span" : "figcaption";
  return (
    <Container className={diagram.kind === "custom_svg" ? "study-diagram study-custom-art" : "study-diagram"}>
      <span ref={host} />
      <Caption className="study-diagram-caption">
        <b>教学示意</b> · {diagram.caption}
      </Caption>
    </Container>
  );
}
