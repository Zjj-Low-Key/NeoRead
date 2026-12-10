package neoread

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"errors"
	"io"
	"net/http"
	"os"
	"strings"
)

var errOriginalChanged = errors.New("原文件已更改，请在阅读器中确认后重新解析")
var errOriginalUnstable = errors.New("解析期间原文件状态发生变化，请重试")

func (s *Store) installOriginalIntegritySchema() error {
	_, err := s.DB.Exec(`CREATE TABLE IF NOT EXISTS original_library_identity (
 id INTEGER PRIMARY KEY CHECK(id=1), value TEXT NOT NULL
);
INSERT OR IGNORE INTO original_library_identity(id,value) VALUES(1,lower(hex(randomblob(16))));
CREATE TABLE IF NOT EXISTS original_revisions (
 document_id TEXT PRIMARY KEY REFERENCES documents(id) ON DELETE CASCADE,
 accepted_hash TEXT NOT NULL, observed_hash TEXT NOT NULL DEFAULT '',
 file_stamp TEXT NOT NULL DEFAULT '', deferred_hash TEXT NOT NULL DEFAULT ''
);
-- Keep anchor ownership across undo/redo, which can temporarily delete a mark.
CREATE TABLE IF NOT EXISTS original_annotation_revisions (
 annotation_id TEXT PRIMARY KEY, document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
 original_hash TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS original_annotation_revisions_document ON original_annotation_revisions(document_id);`)
	return err
}

func (s *Store) originalLibraryID() (string, error) {
	var value string
	err := s.DB.QueryRow(`SELECT value FROM original_library_identity WHERE id=1`).Scan(&value)
	return value, err
}

func seedOriginalRevision(tx *sql.Tx, document, hash string) error {
	_, err := tx.Exec(`INSERT INTO original_revisions(document_id,accepted_hash) VALUES(?,?)`, document, hash)
	return err
}

type originalObservation struct {
	Hash string
	size int64
}

// Cache the digest only for a file identity that includes its change time;
// mtime and size alone miss editors that restore the original timestamp.
func observeOriginal(ctx context.Context, path, cachedStamp, cachedHash string) (originalObservation, string, error) {
	var observation originalObservation
	info, err := os.Lstat(path)
	if err != nil {
		return observation, "", err
	}
	if !info.Mode().IsRegular() || info.Size() > maxImportBytes {
		return observation, "", errors.New("原文件不是普通文件或超过 512 MB")
	}
	if stamp := originalFileStamp(info); stamp != "" && stamp == cachedStamp && cachedHash != "" {
		return originalObservation{Hash: cachedHash, size: info.Size()}, stamp, nil
	}
	file, err := os.Open(path)
	if err != nil {
		return observation, "", err
	}
	defer file.Close()
	info, err = file.Stat()
	if err != nil {
		return observation, "", err
	}
	if !info.Mode().IsRegular() || info.Size() > maxImportBytes {
		return observation, "", errors.New("原文件不是普通文件或超过 512 MB")
	}
	stamp := originalHandleStamp(file, info)
	if stamp != "" && stamp == cachedStamp && cachedHash != "" {
		return originalObservation{Hash: cachedHash, size: info.Size()}, stamp, nil
	}
	hash := sha256.New()
	size, err := io.Copy(hash, io.LimitReader(originalReader{ctx, file}, maxImportBytes+1))
	if err != nil {
		return observation, "", err
	}
	after, err := file.Stat()
	if err != nil {
		return observation, "", err
	}
	current := originalHandleStamp(file, after)
	latest, err := os.Lstat(path)
	if err != nil {
		return observation, "", err
	}
	if size != info.Size() || current != stamp || !os.SameFile(info, latest) || size != latest.Size() || !info.ModTime().Equal(latest.ModTime()) ||
		(current != "" && originalFileStamp(after) != originalFileStamp(latest)) {
		return observation, "", errOriginalChanged
	}
	return originalObservation{Hash: hex.EncodeToString(hash.Sum(nil)), size: size}, stamp, nil
}

func (s *Store) verifyOriginal(ctx context.Context, d Document, before originalRevision) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	current, stamp, err := observeOriginal(ctx, s.File(d), before.stamp, before.Hash)
	if err != nil {
		return err
	}
	if current.Hash != before.Hash {
		return errOriginalChanged
	}
	// The parser may have read a temporary replacement even if the final
	// bytes are identical to the ones approved before starting the parse.
	if before.stamp != "" && stamp != before.stamp {
		return errOriginalUnstable
	}
	return nil
}

type originalReader struct {
	ctx context.Context
	r   io.Reader
}

func (r originalReader) Read(p []byte) (int, error) {
	if err := r.ctx.Err(); err != nil {
		return 0, err
	}
	return r.r.Read(p)
}

type originalRevision struct {
	Hash          string   `json:"hash"`
	Changed       bool     `json:"changed"`
	Deferred      bool     `json:"deferred"`
	DetachedMarks []string `json:"detachedMarks,omitempty"`
	accepted      string
	observation   originalObservation
	stamp         string
}

func (s *Store) checkOriginal(ctx context.Context, d Document) (originalRevision, error) {
	s.publicationFileMu.RLock()
	defer s.publicationFileMu.RUnlock()
	var result originalRevision
	var cachedHash, deferred string
	read := func() error {
		return s.DB.QueryRowContext(ctx, `SELECT accepted_hash,observed_hash,file_stamp,deferred_hash FROM original_revisions WHERE document_id=?`, d.ID).Scan(&result.accepted, &cachedHash, &result.stamp, &deferred)
	}
	err := read()
	unseeded := errors.Is(err, sql.ErrNoRows)
	if err != nil && !unseeded {
		return result, err
	}
	observed, stamp, err := observeOriginal(ctx, s.File(d), result.stamp, cachedHash)
	if err != nil {
		return result, err
	}
	if unseeded {
		base := observed.Hash
		// Before full hashes were stored, ordinary imports used the original
		// digest prefix as their ID. EndNote hashes *before* stripping marks.
		if validLayoutRun(d.ID) && !strings.HasPrefix(observed.Hash, d.ID) {
			var transformed bool
			if err = s.DB.QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM endnote_imports WHERE document_id=?)`, d.ID).Scan(&transformed); err != nil {
				return result, err
			}
			if !transformed {
				base = d.ID
			}
		}
		if _, err = s.DB.ExecContext(ctx, `INSERT OR IGNORE INTO original_revisions(document_id,accepted_hash,observed_hash,file_stamp) VALUES(?,?,?,?)`, d.ID, base, observed.Hash, stamp); err != nil {
			return result, err
		}
		if err = read(); err != nil {
			return result, err
		}
	}
	if stamp != result.stamp || observed.Hash != cachedHash || len(result.accepted) < len(observed.Hash) && strings.HasPrefix(observed.Hash, result.accepted) {
		_, err = s.DB.ExecContext(ctx, `UPDATE original_revisions SET
 accepted_hash=CASE WHEN accepted_hash=substr(?,1,length(accepted_hash)) THEN ? ELSE accepted_hash END,
 deferred_hash=CASE WHEN observed_hash=? THEN deferred_hash ELSE '' END,
 observed_hash=?,file_stamp=? WHERE document_id=?`, observed.Hash, observed.Hash, observed.Hash, observed.Hash, stamp, d.ID)
		if err != nil {
			return result, err
		}
		if err = read(); err != nil {
			return result, err
		}
	}
	result.Hash, result.observation, result.stamp = observed.Hash, observed, stamp
	result.Changed = !strings.HasPrefix(observed.Hash, result.accepted)
	result.Deferred = result.Changed && deferred == observed.Hash
	return result, nil
}

// Use the previous anchor's full hash (or legacy prefix) to decide whether a
// stored position belongs to the current parsed original. The annotation row
// itself remains intact, even when its position cannot be displayed.
const currentOriginalAnnotation = `NOT EXISTS (SELECT 1 FROM original_annotation_revisions o
 JOIN original_revisions r ON r.document_id=o.document_id
 WHERE o.annotation_id=annotations.id AND o.original_hash<>substr(r.accepted_hash,1,length(o.original_hash)))`

func publishOriginalRevision(tx *sql.Tx, document, hash string, size int64) error {
	if hash == "" {
		// Legacy run markers did not record a source digest. Never use the
		// current file as proof of what an already-published cache parsed.
		return nil
	}
	var accepted string
	if err := tx.QueryRow(`SELECT accepted_hash FROM original_revisions WHERE document_id=?`, document).Scan(&accepted); err != nil {
		return err
	}
	if accepted == hash {
		return nil
	}
	if !strings.HasPrefix(hash, accepted) {
		if _, err := tx.Exec(`INSERT OR IGNORE INTO original_annotation_revisions(annotation_id,document_id,original_hash)
 SELECT id,document_id,? FROM annotations WHERE document_id=?`, accepted, document); err != nil {
			return err
		}
		if size > 0 {
			if _, err := tx.Exec(`UPDATE documents SET size=? WHERE id=?`, size, document); err != nil {
				return err
			}
		}
	}
	_, err := tx.Exec(`UPDATE original_revisions SET accepted_hash=?,
 deferred_hash=CASE WHEN deferred_hash=? THEN '' ELSE deferred_hash END WHERE document_id=?`, hash, hash, document)
	return err
}

func (s *Server) registerOriginalIntegrity(mux *http.ServeMux) {
	mux.HandleFunc("GET /api/documents/{id}/original-integrity", s.getOriginalIntegrity)
	mux.HandleFunc("POST /api/documents/{id}/original-integrity", s.changeOriginalIntegrity)
}

func (s *Store) originalDocument(ctx context.Context, id string) (Document, error) {
	d := Document{ID: id}
	err := s.DB.QueryRowContext(ctx, `SELECT type FROM documents WHERE id=? AND deleted_at='' AND type IN ('pdf','epub')`, id).Scan(&d.Type)
	return d, err
}

func (s *Server) getOriginalIntegrity(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	d, err := s.Store.originalDocument(r.Context(), r.PathValue("id"))
	if err != nil {
		fail(w, http.StatusNotFound, "文档不存在")
		return
	}
	result, err := s.Store.checkOriginal(r.Context(), d)
	if err != nil {
		fail(w, http.StatusConflict, "暂时无法核对原文件，请确认文件仍在书库中后重试")
		return
	}
	if !result.Changed {
		rows, err := s.Store.DB.QueryContext(r.Context(), `SELECT annotations.id FROM original_annotation_revisions o
 JOIN annotations ON annotations.id=o.annotation_id WHERE o.document_id=? AND o.original_hash<>substr(?,1,length(o.original_hash)) ORDER BY annotations.id`, d.ID, result.accepted)
		if err != nil {
			fail(w, http.StatusInternalServerError, "无法读取批注版本")
			return
		}
		defer rows.Close()
		for rows.Next() {
			var id string
			if err = rows.Scan(&id); err != nil {
				break
			}
			result.DetachedMarks = append(result.DetachedMarks, id)
		}
		if err != nil || rows.Err() != nil {
			fail(w, http.StatusInternalServerError, "无法读取批注版本")
			return
		}
	}
	respond(w, http.StatusOK, result)
}

func (s *Server) changeOriginalIntegrity(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Action string `json:"action"`
		Hash   string `json:"hash"`
	}
	if !decode(w, r, &req) {
		return
	}
	if digest, err := hex.DecodeString(req.Hash); err != nil || len(digest) != sha256.Size {
		fail(w, http.StatusBadRequest, "原文件版本无效")
		return
	}
	if req.Action == "reparse" {
		s.requestReparseAndTranslation(w, r, false, req.Hash)
		return
	}
	if req.Action != "defer" {
		fail(w, http.StatusBadRequest, "未知操作")
		return
	}
	d, err := s.Store.originalDocument(r.Context(), r.PathValue("id"))
	if err != nil {
		fail(w, http.StatusNotFound, "文档不存在")
		return
	}
	current, err := s.Store.checkOriginal(r.Context(), d)
	if err != nil || !current.Changed || current.Hash != req.Hash {
		fail(w, http.StatusConflict, errOriginalChanged.Error())
		return
	}
	result, err := s.Store.DB.ExecContext(r.Context(), `UPDATE original_revisions SET deferred_hash=? WHERE document_id=? AND observed_hash=? AND accepted_hash=?`, req.Hash, d.ID, req.Hash, current.accepted)
	if err == nil {
		if n, _ := result.RowsAffected(); n > 0 {
			w.WriteHeader(http.StatusNoContent)
			return
		}
	}
	fail(w, http.StatusConflict, "暂时无法保存，请重新检查原文件")
}
