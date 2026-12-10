import { SaxesParser } from "saxes";

export interface CustomSvgDiagram {
  kind: "custom_svg";
  svg: string;
  caption: string;
}
const ns = "http://www.w3.org/2000/svg";
const geometry = new Set(
  "g rect circle ellipse line polyline polygon path text".split(" "),
);
const elements = new Set([
  ...geometry,
  "svg",
  "defs",
  "marker",
  "linearGradient",
  "stop",
  "tspan",
]);
const ids = /^[A-Za-z_][A-Za-z0-9_.-]{0,63}$/;
const local = /^url\(#([A-Za-z_][A-Za-z0-9_.-]{0,63})\)$/;
const color =
  /^(?:#[a-f\d]{3,4}|#[a-f\d]{6}|#[a-f\d]{8}|none|transparent|white|black|currentColor)$/i;
const numeric = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?(?:px|%)?$/i;
const finiteNumber = (v: string) =>
  numeric.test(v) && Math.abs(parseFloat(v)) <= 10000;
const numbers = new Set(
  "x y x1 y1 x2 y2 dx dy cx cy r rx ry width height refX refY markerWidth markerHeight stroke-width stroke-dashoffset stroke-miterlimit stroke-opacity fill-opacity opacity offset stop-opacity font-size letter-spacing textLength".split(
    " ",
  ),
);
const words: Record<string, readonly string[]> = {
  "stroke-linecap": ["round", "butt", "square"],
  "stroke-linejoin": ["round", "miter", "bevel"],
  "text-anchor": ["start", "middle", "end"],
  "dominant-baseline": [
    "auto",
    "middle",
    "central",
    "hanging",
    "alphabetic",
    "text-after-edge",
    "text-before-edge",
  ],
  "alignment-baseline": ["middle", "central", "baseline"],
  "font-style": ["normal", "italic"],
  "font-weight": ["normal", "bold", "400", "500", "600", "650", "700", "800"],
  "fill-rule": ["nonzero", "evenodd"],
  markerUnits: ["strokeWidth", "userSpaceOnUse"],
  gradientUnits: ["userSpaceOnUse", "objectBoundingBox"],
  lengthAdjust: ["spacing", "spacingAndGlyphs"],
  "vector-effect": ["non-scaling-stroke"],
};
const escape = (s: string) =>
  s
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
const reject = (): never => {
  throw new Error("Invalid study SVG");
};

/** Rebuild passive XML only. No HTML parsing, external resource lookup, CSS, DTD or active content. */
export function sanitizeCustomSvg(raw: unknown): string | undefined {
  if (typeof raw !== "string" || raw.length > 49152 || !raw.trim()) return;
  const output: string[] = [],
    stack: string[] = [],
    definitions = new Map<string, string>(),
    refs: [string, string][] = [];
  let count = 0,
    visible = false;
  const parser = new SaxesParser({ xmlns: false });
  parser.on("error", reject);
  parser.on("doctype", reject);
  parser.on("processinginstruction", reject);
  parser.on("xmldecl", reject);
  parser.on("cdata", reject);
  parser.on("opentag", ({ name, attributes }) => {
    if (++count > 512 || stack.length > 16 || !elements.has(name)) reject();
    const parent = stack.at(-1),
      root = !parent;
    if (root) {
      if (
        name !== "svg" ||
        attributes.xmlns !== ns ||
        attributes.viewBox !== "0 0 680 260" ||
        Object.keys(attributes).length !== 2
      )
        reject();
    } else if (
      name === "svg" ||
      (name === "defs" && parent !== "svg") ||
      ((name === "marker" || name === "linearGradient") && parent !== "defs") ||
      (name === "stop" && parent !== "linearGradient") ||
      (name === "tspan" && parent !== "text" && parent !== "tspan")
    )
      reject();
    if (
      (parent === "defs" && !["marker", "linearGradient"].includes(name)) ||
      (parent === "linearGradient" && name !== "stop") ||
      ((parent === "text" || parent === "tspan") && name !== "tspan") ||
      (parent &&
        ![
          "svg",
          "g",
          "defs",
          "marker",
          "linearGradient",
          "text",
          "tspan",
        ].includes(parent))
    )
      reject();
    if (!stack.includes("defs") && geometry.has(name) && name !== "g")
      visible = true;
    output.push("<", name);
    for (const [key, v] of Object.entries(attributes)) {
      let ok = false;
      if (root) ok = true;
      else if (key === "id") {
        ok = ids.test(v) && !definitions.has(v);
        definitions.set(v, name);
      } else if (
        [
          "marker-end",
          "marker-start",
          "marker-mid",
          "fill",
          "stroke",
          "stop-color",
        ].includes(key)
      ) {
        const marker = key.startsWith("marker-"),
          ref = local.exec(v);
        if (
          ref &&
          key !== "stop-color" &&
          !(marker && stack.includes("marker"))
        ) {
          refs.push([ref[1], marker ? "marker" : "linearGradient"]);
          ok = true;
        } else ok = marker ? v === "none" : color.test(v);
      } else if (numbers.has(key)) ok = finiteNumber(v);
      else if (Object.hasOwn(words, key)) ok = words[key].includes(v);
      else if (key === "font-family")
        ok = v.length <= 96 && /^[\w\s,"'-]+$/.test(v);
      else if (key === "d")
        ok =
          name === "path" &&
          v.length <= 8192 &&
          /^[Mm][MmZzLlHhVvCcSsQqTtAaEe\d\s.,+\-]*$/.test(v);
      else if (
        key === "points" ||
        key === "stroke-dasharray" ||
        key === "viewBox"
      )
        ok =
          (key === "stroke-dasharray" && v === "none") ||
          ((key !== "viewBox" || name === "marker") &&
            v.length <= 4096 &&
            v
              .trim()
              .split(/[\s,]+/)
              .every(finiteNumber));
      else if (key === "orient")
        ok = v === "auto" || v === "auto-start-reverse" || finiteNumber(v);
      else if (key === "transform" || key === "gradientTransform")
        ok =
          v.length <= 192 &&
          /^(?:(?:matrix|translate|scale|rotate|skewX|skewY)\([\d.,+eE\s-]+\)[ ,]*)+$/.test(
            v,
          );
      if (!ok) reject();
      output.push(" ", key, '="', escape(v), '"');
    }
    output.push(">");
    stack.push(name);
  });
  parser.on("text", (s) => {
    if (stack.at(-1) === "text" || stack.at(-1) === "tspan")
      output.push(escape(s));
    else if (s.trim()) reject();
  });
  parser.on("closetag", () => output.push("</", stack.pop()!, ">"));
  try {
    parser.write(raw).close();
  } catch {
    return;
  }
  if (visible && refs.every(([id, tag]) => definitions.get(id) === tag))
    return output.join("");
}
