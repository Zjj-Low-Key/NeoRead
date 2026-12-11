import { readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import { studyDiagram } from "../../../../packages/neoread-core/src/study-diagram";
import { extname, isAbsolute, join, relative, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { isStudyKind, parseStudySections, type ACPSelection, type ResearchACPAgent, type ResearchAgent, type ResearchConnection, type ResearchItem, type ResearchSchedule, type StudyAgentProfiles, type StudyEntry, type StudyKind, type StudyOverview, type StudyRef } from "../../../../packages/neoread-core/src/research-daily";

const mimeTypes: Record<string, string> = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp", ".gif": "image/gif" };
const localMedia = /^\/paper-media\/[a-z0-9._/-]+$/i;

export function validResearchDate(value: unknown): value is string {
  if (typeof value !== "string" || !/^\d{4}-\d\d-\d\d$/.test(value)) return false;
  const clock = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(+clock) && clock.toISOString().startsWith(value);
}

interface StoredConfiguration {
  pendingClassic?: import("./classic-pdf").ImportedClassic;
  schedule: ResearchSchedule;
  path: string;
  antigravity: ACPSelection;
  ompPath: string;
  omp: ACPSelection;
  studyLastRuns: StudyOverview["lastRuns"];
  studyAutoAttempts: Partial<Record<StudyKind, string>>;
  studyAgentProfiles: StudyAgentProfiles<ACPSelection>;
  studyChatAgent: ResearchAgent | "";
  studyCatalogs: Partial<Record<ResearchACPAgent, ResearchConnection>>;
  studyProfileCatalogs: StudyAgentProfiles<ResearchConnection>;
  studyHiddenModels: Record<string, string[]>;
}

const optional = <T>(fn: () => T) => {
  try { return fn(); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
};

export class ResearchArchive {
  private db: DatabaseSync;

  constructor(path: string) {
    this.db = new DatabaseSync(path);
    this.db.exec(`PRAGMA journal_mode=WAL;
      CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS media (ref TEXT PRIMARY KEY, mime TEXT NOT NULL, data BLOB NOT NULL);
      CREATE TABLE IF NOT EXISTS study_notes (
        kind TEXT NOT NULL, date TEXT NOT NULL, id TEXT NOT NULL, position INTEGER NOT NULL,
        data TEXT NOT NULL, PRIMARY KEY(kind,date,id)
      );`);
    this.migrateEditions();
    // Older SVD notes predate stored diagrams. Persist their existing illustration for offline readers too.
    for (const row of this.db.prepare(`SELECT id, json_extract(data,'$.title') AS title FROM study_notes
      WHERE kind='math' AND date='2026-12-09' AND json_type(data,'$.diagram') IS NULL`).all()) {
      const diagram = studyDiagram(undefined, String(row.title), "2026-12-09");
      if (diagram) this.db.prepare(`UPDATE study_notes SET data=json_set(data,'$.diagram',json(?))
        WHERE kind='math' AND date='2026-12-09' AND id=?`).run(JSON.stringify(diagram), row.id);
    }
  }

  private transaction<T>(fn: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = fn();
      this.db.exec("COMMIT");
      return result;
    } catch (error) { this.db.exec("ROLLBACK"); throw error; }
  }

  private migrateEditions() {
    if (this.db.prepare("SELECT 1 FROM settings WHERE key='studyArchiveV1'").get() ||
        !this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='editions'").get()) return;
    this.transaction(() => this.db.exec(`
      INSERT OR IGNORE INTO study_notes
      SELECT json_extract(j.value, '$.kind'), e.date, json_extract(j.value, '$.id'), j.key, j.value
      FROM editions AS e, json_each(e.data, '$.items') AS j
      WHERE json_extract(j.value, '$.kind') IN ('math','classic') AND json_type(j.value, '$.id')='text';
      INSERT INTO settings VALUES('studyArchiveV1','true');`));
  }

  configuration(): StoredConfiguration {
    const entries = this.db.prepare(`SELECT key,value FROM settings WHERE key IN ('pendingClassic','schedule','path','antigravity','ompPath','omp','studyLastRuns','studyAutoAttempts','studyAgentProfiles','studyChatAgent','studyCatalogs','studyProfileCatalogs','studyHiddenModels')`).all();
    const settings = Object.fromEntries(entries.map(entry => [entry.key, JSON.parse(entry.value as string)]));
    return {
      pendingClassic: settings.pendingClassic,
      schedule: settings.schedule ?? { enabled: false, time: "13:30", agent: "antigravity" },
      path: settings.path ?? "", ompPath: settings.ompPath ?? "",
      antigravity: settings.antigravity ?? { model: "", thought: "" },
      omp: settings.omp ?? { model: "", thought: "" },
      studyLastRuns: settings.studyLastRuns ?? {}, studyAutoAttempts: settings.studyAutoAttempts ?? {},
      studyAgentProfiles: settings.studyAgentProfiles ?? {}, studyChatAgent: settings.studyChatAgent ?? "",
      studyCatalogs: settings.studyCatalogs ?? {},
      studyProfileCatalogs: settings.studyProfileCatalogs ?? {},
      studyHiddenModels: settings.studyHiddenModels ?? {},
    };
  }

  setting<K extends keyof StoredConfiguration>(key: K, value: StoredConfiguration[K]) {
    this.db.prepare("INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(key, JSON.stringify(value));
  }

  prompt(kind: StudyKind): string | undefined {
    const row = this.db.prepare("SELECT value FROM settings WHERE key=?").get(`prompt:${kind}`);
    return row ? JSON.parse(String(row.value)) : undefined;
  }

  setPrompt(kind: StudyKind, value: string | null) {
    const key = `prompt:${kind}`;
    if (value === null) this.db.prepare("DELETE FROM settings WHERE key=?").run(key);
    else this.db.prepare("INSERT OR REPLACE INTO settings VALUES (?,?)").run(key, JSON.stringify(value));
  }

  entries(): StudyOverview["entries"] {
    const entries: StudyOverview["entries"] = { math: [], classic: [] };
    for (const row of this.db.prepare(`SELECT kind,date,id,json_extract(data,'$.title') AS title,json_extract(data,'$.en') AS en,
      json_extract(data,'$.authors') AS authors,json_extract(data,'$.summary') AS summary,json_extract(data,'$.tags') AS tags
      ,coalesce(json_extract(data,'$.cover.src'), (SELECT json_extract(value,'$.src') FROM json_each(data,'$.media')
        WHERE json_extract(value,'$.type')='figure' AND json_type(value,'$.src')='text' LIMIT 1)) AS coverSource
      ,CASE WHEN json_type(data,'$.diagram') IS NOT NULL THEN json_quote(json_extract(data,'$.diagram')) END AS diagram
      FROM study_notes ORDER BY date DESC, position, id`).iterate()) {
      const { kind, tags, diagram, ...entry } = row as unknown as Omit<StudyEntry, "tags" | "diagram"> & { kind: StudyKind; tags: string | null; diagram: string | null };
      entries[kind].push({ ...entry, tags: tags ? JSON.parse(tags) : [], diagram: studyDiagram(diagram ? JSON.parse(diagram) : undefined, entry.title, entry.date) });
    }
    return entries;
  }

  note(kind: StudyKind, { date, id }: StudyRef): ResearchItem | null {
    const row = this.db.prepare("SELECT data FROM study_notes WHERE kind=? AND date=? AND id=?").get(kind, date, id);
    if (!row) return null;
    const note = JSON.parse(row.data as string) as ResearchItem & { mathSections?: unknown };
    if (note.kind === "math") {
      note.sections = parseStudySections(note);
      delete note.mathSections;
    }
    const diagram = studyDiagram(note.diagram, note.title, date);
    if (diagram) note.diagram = diagram;
    else delete note.diagram;
    return note;
  }

  references(kind: StudyKind): { url: string; title: string; en?: string }[] {
    return this.db.prepare(`SELECT json_extract(data, '$.url') AS url, json_extract(data, '$.title') AS title,
      json_extract(data, '$.en') AS en FROM study_notes WHERE kind=? AND json_type(data,'$.url')='text' ORDER BY date DESC`).all(kind) as { url: string; title: string; en?: string }[];
  }

  has(kind: StudyKind, date: string) {
    return !!this.db.prepare("SELECT 1 FROM study_notes WHERE kind=? AND date=? LIMIT 1").get(kind, date);
  }

  publish(date: string, item: ResearchItem, images?: ReadonlyMap<string, Buffer>, replace = false) {
    this.transaction(() => {
      // The installed mobile companion also reads this database directly. Keep its
      // lossless [title, Markdown] wire format while exposing named sections to the app.
      const data = JSON.stringify(item.kind === "math" ? { ...item, sections: item.sections.map(s => [s.title, s.content]) } : item);
      const changes = replace
        ? this.db.prepare("UPDATE study_notes SET data=? WHERE kind=? AND date=? AND id=?").run(data, item.kind, date, item.id).changes
        : this.db.prepare("INSERT INTO study_notes SELECT ?,?,?,0,? WHERE NOT EXISTS (SELECT 1 FROM study_notes WHERE kind=? AND date=?)")
          .run(item.kind, date, item.id, data, item.kind, date).changes;
      if (!changes) throw new Error(replace ? "原笔记不存在，未保存。" : "当天已有内容，未覆盖已发布的研习笔记。");
      if (!images?.size) return;
      const put = this.db.prepare("INSERT OR IGNORE INTO media VALUES (?,'image/png',?)");
      for (const ref of new Set(item.media?.map(m => m.src))) {
        const bytes = ref && images.get(ref);
        if (ref && bytes) put.run(ref, bytes);
      }
    });
  }

  media(ref: string): string | null {
    if (!localMedia.test(ref)) return null;
    const row = this.db.prepare("SELECT mime,data FROM media WHERE ref=?").get(ref);
    return row ? `data:${row.mime as string};base64,${Buffer.from(row.data as Uint8Array).toString("base64")}` : null;
  }

  private importMedia(root: string, item: ResearchItem) {
    const has = this.db.prepare("SELECT 1 FROM media WHERE ref=?");
    const put = this.db.prepare("INSERT OR IGNORE INTO media VALUES (?,?,?)");
    for (const src of [item.cover?.src, ...(item.media || []).map(media => media?.src)]) {
      if (typeof src !== "string" || !localMedia.test(src) || src.split("/").includes("..") || has.get(src)) continue;
      const mime = mimeTypes[extname(src).toLowerCase()];
      if (!mime) continue;
      const path = optional(() => realpathSync(join(root, src)));
      if (!path) continue;
      const leaf = relative(root, path);
      if (isAbsolute(leaf) || leaf === ".." || leaf.startsWith(`..${sep}`)) continue;
      const stat = statSync(path);
      if (stat.isFile() && stat.size <= 8 * 1024 * 1024) put.run(src, mime, readFileSync(path));
    }
  }

  importDirectory(directory: string) {
    const base = join(directory, ".wrangler", "state", "v3", "d1", "miniflare-D1DatabaseObject");
    const issues = join(directory, "data", "issues");
    const publicDir = optional(() => realpathSync(join(directory, "public")));
    const insert = this.db.prepare("INSERT OR IGNORE INTO study_notes VALUES (?,?,?,?,?)");
    const counts = { math: 0, classic: 0 };
    const loadedDates = new Set<string>();
    let found = false;
    const copy = (date: unknown, items: unknown) => {
      if (!validResearchDate(date) || !Array.isArray(items)) throw new Error("原有日报归档格式无效。");
      found = true;
      items.forEach((item, position) => {
        if (!isStudyKind(item?.kind)) return;
        if (item.kind === "math") {
          item.sections = parseStudySections(item).map(s => [s.title, s.content]);
          delete item.mathSections;
        }
        if (typeof item.id !== "string" || typeof item.title !== "string" || !Array.isArray(item.sections) ||
            !item.sections.every((section: unknown) => Array.isArray(section) && typeof section[0] === "string" && typeof section[1] === "string"))
          throw new Error("原有研习笔记格式无效。");
        if (insert.run(item.kind, date, item.id, position, JSON.stringify(item)).changes) counts[item.kind as StudyKind]++;
        if (publicDir) this.importMedia(publicDir, item);
      });
      loadedDates.add(date);
    };
    const copyJSON = (raw: string, date?: string) => {
      const issue = JSON.parse(raw);
      if (date && issue?.date !== date) throw new Error("原有日报归档日期不一致。");
      copy(issue?.date, issue?.items ?? issue?.candidates);
    };
    return this.transaction(() => {
      for (const name of optional(() => readdirSync(base)) ?? []) {
        if (!/^[a-f0-9]+\.sqlite$/i.test(name)) continue;
        const legacy = new DatabaseSync(join(base, name), { readOnly: true });
        try {
          legacy.exec("PRAGMA trusted_schema=OFF; BEGIN");
          const tables = new Set(legacy.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(row => row.name));
          if (["edition_meta", "articles_index", "articles_body"].every(table => tables.has(table))) {
            const records = legacy.prepare(`SELECT i.id,i.kind,i.title,i.en,i.summary,i.source,i.published,i.url,i.authors,i.institution,i.code,i.project,
              i.tags,i.cover,b.sections,b.media,b.stages FROM articles_index i JOIN articles_body b ON b.id=i.id AND b.date=i.date
              WHERE i.date=? AND i.kind IN ('math','classic') ORDER BY i.pos`);
            for (const { date } of legacy.prepare("SELECT date FROM edition_meta ORDER BY date").iterate()) {
              if (!validResearchDate(date) || loadedDates.has(date)) continue;
              const rows = records.all(date);
              if (!rows.length) continue;
              const parse = (raw: unknown, fallback: unknown) => raw ? JSON.parse(raw as string) : fallback;
              copy(date, rows.map(row => ({ ...row, tags: parse(row.tags, []), cover: parse(row.cover, null),
                sections: parse(row.sections, []), media: parse(row.media, []), stages: parse(row.stages, []) })));
            }
          }
          if (tables.has("editions")) for (const { date, data } of legacy.prepare("SELECT date,data FROM editions ORDER BY date").iterate()) {
            if (validResearchDate(date) && !loadedDates.has(date)) copyJSON(data as string, date);
          }
        } finally { legacy.close(); }
      }
      for (const name of optional(() => readdirSync(issues)) ?? []) {
        if (!name.endsWith(".json")) continue;
        const date = name.slice(0, -5);
        if (validResearchDate(date) && !loadedDates.has(date)) copyJSON(readFileSync(join(issues, name), "utf8"), date);
      }
      const seed = optional(() => readFileSync(join(directory, "data", "first-issue.json"), "utf8"));
      if (seed) {
        const { date, items, candidates } = JSON.parse(seed);
        if (!loadedDates.has(date)) copy(date, items ?? candidates);
      }
      if (!found) throw new Error("没有找到旧研习内容。请选择原来的 research-daily 文件夹。");
      return counts;
    });
  }

  close() { this.db.close(); }
}
