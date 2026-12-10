package neoread

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"time"
)

const publicationWorkspace = ".publication-update"

type publicationSwap struct {
	document, key, staged, before, after string
	committed                            bool
}

func (s *Store) installPublicationSchema() error {
	if _, err := s.DB.Exec(`CREATE TABLE IF NOT EXISTS paper_publications (
 document_id TEXT PRIMARY KEY REFERENCES documents(id) ON DELETE CASCADE,
 doi TEXT NOT NULL, pdf_hash TEXT NOT NULL, token_hash TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS publication_swaps (
 document_id TEXT PRIMARY KEY REFERENCES documents(id) ON DELETE CASCADE,
 swap_key TEXT NOT NULL, staged TEXT NOT NULL, old_hash TEXT NOT NULL, new_hash TEXT NOT NULL,
 committed INTEGER NOT NULL DEFAULT 0
);`); err != nil {
		return err
	}
	if err := os.MkdirAll(filepath.Join(s.Root, publicationWorkspace), 0700); err != nil {
		return err
	}
	rows, err := s.DB.Query(`SELECT document_id,swap_key,staged,old_hash,new_hash,committed FROM publication_swaps`)
	if err != nil {
		return err
	}
	var pending []publicationSwap
	for rows.Next() {
		var p publicationSwap
		if err = rows.Scan(&p.document, &p.key, &p.staged, &p.before, &p.after, &p.committed); err != nil {
			rows.Close()
			return err
		}
		pending = append(pending, p)
	}
	rows.Close()
	if err = rows.Err(); err != nil {
		return err
	}
	for _, p := range pending {
		if err = s.finishPublicationSwap(p); err != nil {
			return fmt.Errorf("无法恢复未完成的正式 PDF 替换：%w", err)
		}
	}
	// A crash before inserting the journal can only leave a staged download.
	entries, err := os.ReadDir(filepath.Join(s.Root, publicationWorkspace))
	if err != nil {
		return err
	}
	for _, entry := range entries {
		if !entry.IsDir() && publicationStageName(entry.Name()) {
			if err := os.Remove(filepath.Join(s.Root, publicationWorkspace, entry.Name())); err != nil && !errors.Is(err, os.ErrNotExist) {
				slog.Warn("paper.publication.recovery.cleanup", "reasonCode", "staged_file")
			}
		}
	}
	return nil
}

func publicationStageName(name string) bool {
	return filepath.IsLocal(name) && filepath.Base(name) == name && strings.HasPrefix(name, "publication-") && strings.HasSuffix(name, ".pdf")
}

func (s *Store) hasPublicationPDF(ctx context.Context, document, doi, hash string) (bool, error) {
	var exists bool
	err := s.DB.QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM paper_publications WHERE document_id=? AND doi=? AND pdf_hash=?)`, document, doi, hash).Scan(&exists)
	return exists, err
}

func (s *Store) hasPublicationReceipt(ctx context.Context, document, token string) (bool, error) {
	var exists bool
	err := s.DB.QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM paper_publications p JOIN documents d ON p.document_id=d.id WHERE p.document_id=? AND p.token_hash=? AND d.library='papers' AND d.deleted_at='')`, document, token).Scan(&exists)
	return exists, err
}

func (p publicationSwap) paths(s *Store) (original, backup, staged string, err error) {
	if !filepath.IsLocal(p.document) || filepath.Base(p.document) != p.document || !validAttachmentBlobHash(p.key) || !validAttachmentBlobHash(p.before) || !validAttachmentBlobHash(p.after) || !publicationStageName(p.staged) {
		return "", "", "", errors.New("invalid publication swap journal")
	}
	return s.File(Document{ID: p.document, Type: "pdf"}), filepath.Join(s.Root, publicationWorkspace, p.key+".previous"), filepath.Join(s.Root, publicationWorkspace, p.staged), nil
}

func syncPublicationFolders(original, backup string) error {
	if runtime.GOOS == "windows" {
		// Windows does not support File.Sync on directory handles.
		return nil
	}
	for _, path := range []string{original, backup} {
		dir, err := os.Open(filepath.Dir(path))
		if err != nil {
			return err
		}
		if err = errors.Join(dir.Sync(), dir.Close()); err != nil {
			return err
		}
	}
	return nil
}

// The SQLite journal is written before the first rename and marked committed
// with the catalog, source link, receipt and deferred original revision. The
// old file remains recoverable until SQLite's outcome is known.
func (s *Store) finishPublicationSwap(p publicationSwap) error {
	original, backup, staged, err := p.paths(s)
	if err != nil {
		return err
	}
	if !p.committed {
		if _, err = os.Lstat(backup); err == nil {
			previous, _, e := observeOriginal(context.Background(), backup, "", "")
			if e != nil || previous.Hash != p.before {
				return errors.Join(errOriginalChanged, e)
			}
			current, _, e := observeOriginal(context.Background(), original, "", "")
			if !errors.Is(e, os.ErrNotExist) && (e != nil || current.Hash != p.after && current.Hash != p.before) {
				// Never overwrite unrecognized bytes even during rollback.
				return errors.Join(errOriginalChanged, e)
			}
			if current.Hash != p.before {
				if e == nil && runtime.GOOS == "windows" {
					if e = os.Remove(original); e != nil {
						return e
					}
				}
				if err = os.Rename(backup, original); err != nil {
					return err
				}
			}
		} else if !errors.Is(err, os.ErrNotExist) {
			return err
		}
	}
	for _, path := range []string{backup, staged} {
		if err := os.Remove(path); err != nil && !errors.Is(err, os.ErrNotExist) {
			return err
		}
	}
	if err = syncPublicationFolders(original, backup); err != nil {
		return err
	}
	_, err = s.DB.Exec(`DELETE FROM publication_swaps WHERE document_id=? AND swap_key=?`, p.document, p.key)
	return err
}

func (s *Server) commitPublication(ctx context.Context, ticket publicationTicket, d Document, original originalRevision, pdf publicationPDF, tokenHash string) (updated bool, err error) {
	if pdf.Path != "" {
		// Exclude resets, pending worker admissions and deletion, without holding
		// any of their locks over network requests or PDF extraction.
		s.importMu.Lock()
		defer s.importMu.Unlock()
		lock := s.annotationRecoveryLock(d.ID)
		if !lock.TryLock() {
			return false, errPublicationBusy
		}
		defer lock.Unlock()
		s.processingControlMu.Lock()
		defer s.processingControlMu.Unlock()
		s.processingMu.Lock()
		defer s.processingMu.Unlock()
		s.translationMu.Lock()
		defer s.translationMu.Unlock()
		s.documentMu.Lock()
		defer s.documentMu.Unlock()
		if s.documentClosed || s.deletingDocuments[d.ID] || len(s.documentTasks[d.ID]) != 0 || s.activeProcessing[d.ID] != nil {
			return false, errPublicationBusy
		}
	}
	s.Store.publicationFileMu.Lock()
	defer s.Store.publicationFileMu.Unlock()
	if already, err := s.Store.hasPublicationReceipt(ctx, d.ID, tokenHash); err != nil || already {
		return false, err
	}
	if !ticket.Expires.After(time.Now()) {
		return false, errPublicationConflict
	}
	fresh, raw, err := s.Store.publicationDocument(ctx, d.ID)
	if err != nil || !ticket.matches(fresh, raw) {
		return false, errPublicationConflict
	}
	if err = s.Store.verifyOriginal(ctx, d, original); err != nil {
		return false, err
	}
	var swap publicationSwap
	if pdf.Path != "" {
		swap = publicationSwap{document: d.ID, key: tokenHash, staged: filepath.Base(pdf.Path), before: original.Hash, after: pdf.Hash}
		_, err = s.Store.DB.ExecContext(ctx, `INSERT INTO publication_swaps(document_id,swap_key,staged,old_hash,new_hash) VALUES(?,?,?,?,?)`, swap.document, swap.key, swap.staged, swap.before, swap.after)
		if err != nil {
			return false, err
		}
		defer func() {
			var committed bool
			if queryErr := s.Store.DB.QueryRow(`SELECT committed FROM publication_swaps WHERE document_id=? AND swap_key=?`, swap.document, swap.key).Scan(&committed); queryErr != nil {
				err = errors.Join(err, queryErr)
				return
			}
			swap.committed = committed
			if cleanupErr := s.Store.finishPublicationSwap(swap); cleanupErr != nil {
				s.diagnosticEvent(slog.LevelError, "paper.publication.recovery.cleanup", "documentId", d.ID, "reasonCode", "swap_cleanup")
				if !committed {
					err = errors.Join(err, cleanupErr)
				}
			}
			if committed {
				updated, err = true, nil
			}
		}()
	}
	tx, err := s.Store.DB.BeginTx(ctx, nil)
	if err != nil {
		return false, err
	}
	defer tx.Rollback()
	if pdf.Path != "" {
		var busy bool
		if err = tx.QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM document_processing WHERE document_id=? AND (
 status IN ('queued','running','waiting') OR json_extract(body,'$.retranslating')=1 OR json_extract(body,'$.translating.status') IN ('queued','running','waiting') OR json_extract(body,'$.converting.status') IN ('queued','running','waiting')))
 OR EXISTS(SELECT 1 FROM translations WHERE document_id=? AND (status='running' OR (status='pending' AND priority>0)))
 OR EXISTS(SELECT 1 FROM document_corpus_jobs WHERE document_id=? AND status IN ('queued','running'))
 OR EXISTS(SELECT 1 FROM document_overview_jobs WHERE document_id=? AND status IN ('queued','running','waiting'))`, d.ID, d.ID, d.ID, d.ID).Scan(&busy); err != nil {
			return false, err
		}
		if busy {
			return false, errPublicationBusy
		}
	}
	m := fresh.Metadata
	for _, change := range ticket.Changes {
		m.set(change.Field, change.After, "publication")
	}
	for _, field := range []string{"itemType", "venue", "date", "doi", "url"} {
		if m.Sources[field] != "manual" && *m.textField(field) != "" {
			m.set(field, *m.textField(field), "publication")
		}
	}
	res, err := tx.ExecContext(ctx, `UPDATE documents SET metadata=?,size=CASE WHEN ? > 0 THEN ? ELSE size END
 WHERE id=? AND type='pdf' AND library='papers' AND deleted_at='' AND title=? AND author=? AND created_at=? AND metadata=?`, jsonText(m), pdf.Size, pdf.Size, d.ID, ticket.Title, ticket.Author, ticket.CreatedAt, raw)
	if err != nil {
		return false, err
	}
	if n, err := res.RowsAffected(); err != nil || n != 1 {
		return false, errors.Join(errPublicationConflict, err)
	}
	if _, err = tx.ExecContext(ctx, `INSERT INTO paper_attachments(id,document_id,kind,title,url,created_at) VALUES(?,?,'link','正式出版记录',?,?)
 ON CONFLICT(document_id,url) WHERE kind='link' DO NOTHING`, id(), d.ID, ticket.Citation.Evidence, now()); err != nil {
		return false, err
	}
	if pdf.Path != "" {
		if _, err = tx.ExecContext(ctx, `INSERT INTO paper_attachments(id,document_id,kind,title,url,created_at) VALUES(?,?,'link','正式论文集 PDF',?,?)
 ON CONFLICT(document_id,url) WHERE kind='link' DO NOTHING`, id(), d.ID, ticket.PDFURL, now()); err != nil {
			return false, err
		}
	}
	if _, err = tx.ExecContext(ctx, `INSERT INTO paper_publications(document_id,doi,pdf_hash,token_hash) VALUES(?,?,?,?)
 ON CONFLICT(document_id) DO UPDATE SET doi=excluded.doi,pdf_hash=excluded.pdf_hash,token_hash=excluded.token_hash`, d.ID, ticket.Citation.DOI, pdf.Hash, tokenHash); err != nil {
		return false, err
	}
	if pdf.Path != "" {
		if err = s.Store.swapPublicationPDF(ctx, tx, d, original, swap, pdf.Size); err != nil {
			return false, err
		}
	}
	if err = tx.Commit(); err != nil {
		return false, err
	}
	s.connectorRevision.Add(1)
	return true, nil
}

func (s *Store) swapPublicationPDF(ctx context.Context, tx *sql.Tx, d Document, revision originalRevision, p publicationSwap, size int64) error {
	original, backup, staged, err := p.paths(s)
	if err != nil {
		return err
	}
	stat, err := os.Lstat(staged)
	if err != nil || !stat.Mode().IsRegular() || stat.Size() != size {
		return errors.Join(errOriginalChanged, err)
	}
	if err = s.verifyOriginal(ctx, d, revision); err != nil {
		return err
	}
	// Keep the public path in place until the atomic rename where possible.
	// Some external filesystems do not support hard links; Windows cannot
	// atomically overwrite our read-only original.
	if runtime.GOOS == "windows" || os.Link(original, backup) != nil {
		if err = os.Rename(original, backup); err != nil {
			return err
		}
	}
	if err = syncPublicationFolders(original, backup); err != nil {
		return err
	}
	if err = os.Rename(staged, original); err != nil {
		return err
	}
	if err = syncPublicationFolders(original, backup); err != nil {
		return err
	}
	updated, err := os.Lstat(original)
	if err != nil || !os.SameFile(stat, updated) || updated.Size() != size {
		return errors.Join(errOriginalChanged, err)
	}
	// Keep the prior layout's accepted hash and all of its anchors. The reader
	// exposes the new PDF, but blocks old positions until opt-in reparse.
	if _, err = tx.ExecContext(ctx, `INSERT OR IGNORE INTO original_annotation_revisions(annotation_id,document_id,original_hash)
 SELECT id,document_id,? FROM annotations WHERE document_id=?`, revision.accepted, d.ID); err != nil {
		return err
	}
	res, err := tx.ExecContext(ctx, `UPDATE original_revisions SET observed_hash=?,file_stamp=?,deferred_hash=?
 WHERE document_id=? AND accepted_hash=? AND observed_hash=?`, p.after, originalFileStamp(updated), p.after, d.ID, revision.accepted, p.before)
	if err != nil {
		return err
	}
	if n, err := res.RowsAffected(); err != nil || n != 1 {
		return errors.Join(errPublicationConflict, err)
	}
	_, err = tx.ExecContext(ctx, `UPDATE publication_swaps SET committed=1 WHERE document_id=? AND swap_key=?`, p.document, p.key)
	return err
}
