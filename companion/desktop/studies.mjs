import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { Failure } from './neoread.mjs';

const checksum = bytes => createHash('sha256').update(bytes).digest('hex');
const fields = (item, names) => Object.fromEntries(names.filter(k => item[k] != null).map(k => [k, item[k]]));
const maxBytes = 32 * 1024 * 1024;

// Only published notes and raster media explicitly referenced by a note leave this profile.
// Keep locators and checksums in memory, not the entire illustrated archive.
export function studyExport(path) {
  let db, media, one, version, index, locators = new Map();
  function body(data) {
    const note = JSON.parse(data);
    const result = fields(note, ['title', 'en', 'authors', 'institution', 'source', 'published', 'summary', 'tags', 'sections', 'diagram', 'stages', 'documentId']);
    let total = Buffer.byteLength(data);
    result.media = (note.media || []).map(m => {
      const figure = fields(m, ['label', 'caption', 'section', 'headers', 'rows', 'pdfPage']);
      if (typeof m.src === 'string') {
        const asset = media.get(m.src);
        if (asset && /^image\/(png|jpeg|webp|gif)$/.test(asset.mime)) {
          total += 4 * Math.ceil(asset.data.byteLength / 3);
          if (total > maxBytes) throw new Failure(413, '研习笔记超过单篇离线上限');
          figure.image = `data:${asset.mime};base64,${Buffer.from(asset.data.buffer, asset.data.byteOffset, asset.data.byteLength).toString('base64')}`;
        }
      }
      return figure;
    });
    const bytes = Buffer.from(JSON.stringify(result));
    if (bytes.length > maxBytes) throw new Failure(413, '研习笔记超过单篇离线上限');
    return bytes;
  }
  return {
    manifest() {
      if (!db) {
        if (!existsSync(path)) return [];
        db = new DatabaseSync(path, { readOnly: true });
        media = db.prepare('SELECT mime,data FROM media WHERE ref=?');
        one = db.prepare('SELECT data FROM study_notes WHERE kind=? AND date=? AND id=?');
      }
      const next = db.prepare('PRAGMA data_version').get().data_version;
      if (index && next === version) return index;
      const rows = [], refs = new Map();
      db.exec('BEGIN');
      try {
        for (const {kind,date,id,data} of db.prepare("SELECT kind,date,id,data FROM study_notes WHERE kind IN ('classic','math') ORDER BY date DESC,position,id").iterate()) {
          const bytes = body(data), hash = checksum(bytes);
          const note = JSON.parse(data);
          rows.push({ kind, date, hash, bytes: bytes.length, ...fields(note, ['title','en','authors','tags','summary']) });
          refs.set(hash, [kind,date,id]);
        }
      } finally { db.exec('ROLLBACK'); }
      locators = refs; version = next; index = rows;
      return rows;
    },
    fetch(hash) {
      const key = locators.get(hash), row = key && one.get(...key);
      if (row) {
        const bytes = body(row.data);
        if (checksum(bytes) === hash) return bytes;
      }
      throw new Failure(409, '研习笔记有变动，请重新同步');
    },
  };
}
