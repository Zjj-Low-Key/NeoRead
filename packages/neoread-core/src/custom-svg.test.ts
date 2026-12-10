// @vitest-environment jsdom
import { expect, it } from "vitest";
import { parseGeneratedDiagram, parseStudyDiagram } from "./study-diagram";
import { sanitizeCustomSvg } from "./custom-svg";
import { studySvg } from "./study-svg";
const root = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 680 260">';
const wrap = (body: string) => root + body + "</svg>";
const graphic = wrap(
  '<defs><linearGradient id="heat"><stop offset="20%" stop-color="#DBEAFE"/></linearGradient><marker id="arrow" viewBox="0 0 8 8"><path d="M0 0L8 4L0 8Z"/></marker></defs><rect width="680" height="260" fill="url(#heat)"/><line x2="20" marker-end="url(#arrow)"/><text x="23" y="34">S₁₂ &amp; S₂₁</text>',
);
it("round trips local gradients, markers and Unicode as an isolated image, including for archives", () => {
  const d = parseGeneratedDiagram({
    kind: "custom_svg",
    svg: graphic,
    caption: "填充块",
  });
  expect(d?.kind).toBe("custom_svg");
  expect(parseStudyDiagram(d)).toEqual(d);
  const im = studySvg(d!) as HTMLImageElement;
  expect(im.localName).toBe("img");
  expect(decodeURIComponent(im.src.split(",").slice(1).join(","))).toBe(d!.svg);
  expect(im.alt).toBe("填充块");
});
it.each([
  "<foreignObject/>",
  "<script/>",
  '<rect onload="disabled"/>',
  '<rect style="fill:red"/>',
  '<rect fill="url(https://example.invalid/a)"/>',
  '<path marker-end="url(#missing)"/>',
  "<image/>",
  '<g xmlns="urn:other"><circle/></g>',
  "<rect/><svg/>",
  "<g>".repeat(20) + "</g>".repeat(20),
  "<circle/>".repeat(513),
  "<text>broken & unescaped</text>",
])("rejects non-passive or unsupported input %#", (v) => {
  expect(sanitizeCustomSvg(wrap(v))).toBeUndefined();
});
it("rejects document declarations, invalid viewport and oversize data; old shapes are archive-only", () => {
  for (const bad of [
    "<!DOCTYPE svg>" + graphic,
    graphic.replace("680 260", "640 250"),
    graphic.replace("viewBox=", 'width="680" viewBox='),
    graphic + " ".repeat(49152),
  ])
    expect(sanitizeCustomSvg(bad)).toBeUndefined();
  const old = {
    kind: "curve",
    caption: "曲线",
    label: "f",
    points: [
      [0, 0],
      [1, 1],
      [2, 4],
    ],
  };
  expect(parseStudyDiagram(old)).toEqual(old);
  expect(parseGeneratedDiagram(old)).toBeUndefined();
  expect(parseGeneratedDiagram(null)).toBeNull();
});
