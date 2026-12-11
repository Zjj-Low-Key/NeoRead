import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import type { ResearchItem } from "../../../../packages/neoread-core/src/research-daily";
import { ResearchArchive, validResearchDate } from "./archive";
import { researchDay, researchDeadline, validSchedule } from "./schedule";

const math: ResearchItem = { kind: "math", id: "m", title: "矩阵", summary: "从定义开始", tags: ["代数"], source: "原文", published: "2005", url: "https://example.edu/math", sections: [{title:"定义",content:String.raw`$A^\top \ell$ 与 $m\times n$`}] };
const classic: ResearchItem = { ...math, kind: "classic", id: "c", title: "相机、多视图几何", url: "https://arxiv.org/abs/2001.00001", sections:[["定义","保留正文。"]] };
it("projects only math and classics out of old editions and can add the other kind on the same day", () => {
  const root = mkdtempSync(join(tmpdir(), "neoread-study-test-"));
  const file = join(root, "archive.sqlite"), date = "2026-12-08";
  const db = new DatabaseSync(file);
  const raw = JSON.stringify({ date, items: [{...math,sections:undefined,mathSections:{"定义":math.sections[0].content}}, { ...classic, kind: "paper" }] });
  db.exec("CREATE TABLE editions (date TEXT PRIMARY KEY,data TEXT)");
  db.prepare("INSERT INTO editions VALUES (?,?)").run(date, raw);
  db.close();
  const archive = new ResearchArchive(file);
  try {
    expect(archive.entries().math.map(entry => entry.title)).toEqual([math.title]);
    expect(archive.entries().classic).toEqual([]);
    expect(archive.note("math", { date, id: math.id })).toEqual(math);
    archive.publish(date, classic);
    expect(() => archive.publish(date, math)).toThrow("未覆盖");
    const read = new DatabaseSync(file, { readOnly: true });
    try { expect(read.prepare("SELECT data FROM editions").get()?.data).toBe(raw); } finally { read.close(); }
  } finally { archive.close(); rmSync(root, { recursive: true, force: true }); }
});

it("supplies the historical SVD teaching figure in the card and article without rewriting the note", () => {
  const archive = new ResearchArchive(":memory:");
  const date = "2026-12-09";
  const svd = { ...math, title: "截断 SVD：从最佳低秩逼近到跨场景特征分析" };
  try {
    archive.publish(date, svd);
    const card = archive.entries().math[0];
    const article = archive.note("math", { date, id: svd.id });
    expect(card.diagram?.kind).toBe("projection");
    expect(article?.diagram).toEqual(card.diagram);
    expect(article?.sections).toEqual(svd.sections);
  } finally { archive.close(); }
});

it("imports historical issues and their figures while skipping the old paper recommendations", () => {
  const root = mkdtempSync(join(tmpdir(), "neoread-study-import-"));
  const archive = new ResearchArchive(":memory:");
  const date = "2026-12-08", src = "/paper-media/chart.png";
  const media = { type: "figure", section: "定义", label: "图 1", caption: "图注", src, source: classic.url };
  try {
    mkdirSync(join(root, "public/paper-media"), { recursive: true });
    mkdirSync(join(root, "data/issues"), { recursive: true });
    writeFileSync(join(root, `data/issues/${date}.json`), JSON.stringify({ date, candidates: [math, { ...classic, media: [media] }, { ...math, kind: "paper" }] }));
    writeFileSync(join(root, "public", src), "fixture figure");
    expect(archive.importDirectory(root)).toEqual({ math: 1, classic: 1 });
    expect(archive.note("classic", { date, id: classic.id })?.media).toEqual([media]);
    expect(archive.media(src)).toBe(`data:image/png;base64,${Buffer.from("fixture figure").toString("base64")}`);
    expect(archive.importDirectory(root)).toEqual({ math: 0, classic: 0 });
  } finally { archive.close(); rmSync(root, { recursive: true, force: true }); }
});

it("respects the initial date and catches up once in the Beijing calendar", () => {
  const late = +new Date("2026-12-09T09:00:00Z");
  expect(researchDay(late)).toBe("2026-12-09");
  expect(researchDeadline(late, "13:30", false)).toBe(late);
  expect(new Date(researchDeadline(late, "08:00", false, "2026-12-10")).toISOString()).toBe("2026-12-10T00:00:00.000Z");
  expect(new Date(researchDeadline(late, "08:00", true)).toISOString()).toBe("2026-12-10T00:00:00.000Z");
  expect(researchDay(+new Date("2026-12-09T16:00:00Z"))).toBe("2026-12-10");
  expect(validSchedule({ enabled: true, time: "08:00", agent: "toString" })).toBe(false);
  expect(validResearchDate("2026-02-31")).toBe(false);
});
