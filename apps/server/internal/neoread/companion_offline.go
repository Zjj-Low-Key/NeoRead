package neoread

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"time"
)

const offlineRoute = "/api/companion/offline/"
const offlineMembers = ` FROM documents WHERE type='pdf' AND library='papers' AND deleted_at=''`
const offlinePDFLimit int64 = 2 << 30
const offlineReadingLimit int64 = 128 << 20
const offlineImageLimit int64 = 16 << 20

var offlineID = regexp.MustCompile(`^[0-9a-f]{32}$`)
var offlineHash = regexp.MustCompile(`^[0-9a-f]{64}$`)
var errOfflineChange = errors.New("offline snapshot changed")

type offlineAsset struct {
	Hash  string `json:"hash"`
	Bytes int64  `json:"bytes"`
}
type offlineImage struct {
	ID string `json:"id"`
	offlineAsset
}
type offlineEntry struct {
	ID      string         `json:"id"`
	PDF     offlineAsset   `json:"pdf"`
	Reading offlineAsset   `json:"reading"`
	Images  []offlineImage `json:"images"`
}
type offlineManifest struct {
	Version   int            `json:"version"`
	LibraryID string         `json:"libraryId"`
	Entries   []offlineEntry `json:"entries"`
}
type stampedAsset struct {
	stamp string
	offlineAsset
}
type offlineShelf struct {
	mu   sync.Mutex
	docs map[string]*offlinePaperCache
}
type offlineFigure struct {
	id, filename string
	asset        stampedAsset
}
type offlinePaperCache struct {
	mu           sync.Mutex
	pdf, reading stampedAsset
	layoutStamp  string
	readingPDF   string
	revision     int64
	figures      []offlineFigure
}

// Only papers requested for export get a revision row. Triggers also see edits
// from compatible local writers and do not scan or fingerprint content on writes.
func (s *Store) installCompanionOfflineSchema() error {
	tx, err := s.DB.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if _, err = tx.Exec(`CREATE TABLE IF NOT EXISTS companion_offline_revision(document_id TEXT PRIMARY KEY REFERENCES documents(id) ON DELETE CASCADE,revision INTEGER NOT NULL DEFAULT 0)`); err != nil {
		return err
	}
	for _, table := range []string{"translations", "translation_previous", "document_notes", "annotations", "original_revisions", "original_annotation_revisions"} {
		for _, op := range []string{"INSERT", "UPDATE", "DELETE"} {
			row := "NEW"
			if op == "DELETE" {
				row = "OLD"
			}
			stmt := fmt.Sprintf(`CREATE TRIGGER IF NOT EXISTS offline_rev_%s_%s AFTER %s ON %s BEGIN UPDATE companion_offline_revision SET revision=revision+1 WHERE document_id=%s.document_id; END`, table, op, op, table, row)
			if _, err = tx.Exec(stmt); err != nil {
				return err
			}
		}
	}
	return tx.Commit()
}
func (s *Server) registerCompanionOffline(mux *http.ServeMux) {
	mux.HandleFunc("GET "+offlineRoute+"identity", func(w http.ResponseWriter, r *http.Request) {
		id, err := s.Store.originalLibraryID()
		if err != nil {
			offlineFailure(w, err)
			return
		}
		respond(w, http.StatusOK, map[string]string{"libraryId": id})
	})
	mux.HandleFunc("GET "+offlineRoute+"manifest", s.offlineManifest)
	mux.HandleFunc("GET "+offlineRoute+"member/{id}", s.offlinePaper)
	mux.HandleFunc("GET "+offlineRoute+"snapshot/{id}", s.offlinePaper)
	mux.HandleFunc("POST "+offlineRoute+"status", s.offlineStatus)
	mux.HandleFunc("POST "+offlineRoute+"positions", s.offlinePositions)
	mux.HandleFunc("GET "+offlineRoute+"papers/{id}/{kind}/{hash}", s.offlineDownload)
	mux.HandleFunc("GET "+offlineRoute+"papers/{id}/images/{block}/{hash}", s.offlineDownload)
}
func (s *offlineShelf) paper(id string) *offlinePaperCache {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.docs == nil {
		s.docs = make(map[string]*offlinePaperCache)
	}
	if s.docs[id] == nil {
		s.docs[id] = &offlinePaperCache{}
	}
	return s.docs[id]
}
func (s *Store) offlinePaperIDs(ctx context.Context) ([]string, error) {
	rows, err := s.DB.QueryContext(ctx, `SELECT id`+offlineMembers+` ORDER BY id`)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	ids := []string{}
	for rows.Next() {
		var id string
		if err = rows.Scan(&id); err != nil {
			return nil, err
		}
		if !offlineID.MatchString(id) {
			return nil, errOfflineChange
		}
		ids = append(ids, id)
	}
	return ids, rows.Err()
}
func (s *Store) offlineMember(ctx context.Context, id string) error {
	var n int
	return s.DB.QueryRowContext(ctx, `SELECT 1`+offlineMembers+` AND id=?`, id).Scan(&n)
}
func offlineFailure(w http.ResponseWriter, err error) {
	switch {
	case errors.Is(err, sql.ErrNoRows):
		fail(w, 404, "论文不存在或不在共享书库中")
	case errors.Is(err, errOfflineChange), errors.Is(err, os.ErrNotExist):
		fail(w, 409, "文件或书库已变化，未提交不完整的副本。请重新同步；若反复出现，请检查 Mac 上的原件。")
	case errors.Is(err, context.Canceled):
		return
	default:
		fail(w, 500, "无法准备离线副本。请检查 Mac 书库文件、大小和剩余空间。")
	}
}
// Job notifications only need a membership check. Only materialize the
// changed paper's assets when the tablet actually requests its snapshot.
func (s *Server) offlinePaper(w http.ResponseWriter, r *http.Request) {
	ctx, id := r.Context(), r.PathValue("id")
	if !offlineID.MatchString(id) {
		offlineFailure(w, sql.ErrNoRows)
		return
	}
	library, err := s.Store.originalLibraryID()
	if err != nil {
		offlineFailure(w, err)
		return
	}
	if err := s.Store.offlineMember(ctx, id); err != nil {
		offlineFailure(w, err)
		return
	}
	if strings.HasPrefix(r.URL.Path, offlineRoute+"member/") {
		respond(w, 200, map[string]string{"libraryId": library})
		return
	}
	entry, err := s.offlineDescribe(ctx, id)
	if err != nil {
		offlineFailure(w, err)
		return
	}
	doc, err := scanDocument(s.Store.DB.QueryRowContext(ctx, `SELECT `+documentColumns+offlineMembers+` AND id=?`, id))
	if err != nil {
		offlineFailure(w, err)
		return
	}
	respond(w, 200, map[string]any{"libraryId": library, "entry": entry, "document": doc})
}

// Update exactly one field and only if it still has the value the user saw.
func (s *Server) offlineStatus(w http.ResponseWriter, r *http.Request) {
	var v struct {
		LibraryID string `json:"libraryId"`
		ID        string `json:"id"`
		Favorite  *bool  `json:"favorite"`
		Status    string `json:"readingStatus"`
		Expected  string `json:"expected"`
	}
	if !decode(w, r, &v) {
		return
	}
	library, err := s.Store.originalLibraryID()
	if err != nil || library != v.LibraryID || !offlineID.MatchString(v.ID) {
		fail(w, 409, "书库已变更")
		return
	}
	const member = ` WHERE id=? AND type='pdf' AND library='papers' AND deleted_at='' AND `
	var result sql.Result
	switch {
	case v.Favorite != nil && v.Status == "" && v.Expected == "":
		result, err = s.Store.DB.ExecContext(r.Context(), `UPDATE documents SET favorite=?`+member+`favorite=?`, *v.Favorite, v.ID, !*v.Favorite)
	case v.Favorite == nil && validReadingStatus(v.Status) && validReadingStatus(v.Expected):
		result, err = s.Store.DB.ExecContext(r.Context(), `UPDATE documents SET reading_status=?`+member+`reading_status=?`, v.Status, v.ID, v.Expected)
	default:
		fail(w, 400, "请选择星标或阅读状态")
		return
	}
	if err != nil {
		offlineFailure(w, err)
		return
	}
	if n, err := result.RowsAffected(); err != nil || n != 1 {
		fail(w, 409, "论文状态已变更")
		return
	}
	s.connectorRevision.Add(1)
	respond(w, 200, map[string]bool{"ok": true})
}

func (s *Server) offlineManifest(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	libraryID, err := s.Store.originalLibraryID()
	if err != nil {
		offlineFailure(w, err)
		return
	}
	ids, err := s.Store.offlinePaperIDs(ctx)
	if err != nil {
		offlineFailure(w, err)
		return
	}
	manifest := offlineManifest{Version: 1, LibraryID: libraryID, Entries: make([]offlineEntry, 0, len(ids))}
	seen := make(map[string]bool, len(ids))
	for _, id := range ids {
		seen[id] = true
		entry, err := s.offlineDescribe(ctx, id)
		if err != nil {
			offlineFailure(w, err)
			return
		}
		manifest.Entries = append(manifest.Entries, entry)
	}
	// Never advertise a paper moved out of the share while preparing a cold cache.
	current, err := s.Store.offlinePaperIDs(ctx)
	if err != nil {
		offlineFailure(w, err)
		return
	}
	if len(ids) != len(current) {
		offlineFailure(w, errOfflineChange)
		return
	}
	for i := range ids {
		if current[i] != ids[i] {
			offlineFailure(w, errOfflineChange)
			return
		}
	}
	s.companionOffline.mu.Lock()
	for id := range s.companionOffline.docs {
		if !seen[id] {
			delete(s.companionOffline.docs, id)
		}
	}
	s.companionOffline.mu.Unlock()
	w.Header().Set("Cache-Control", "no-store")
	respond(w, 200, manifest)
}
func (s *Server) offlineDescribe(ctx context.Context, id string) (offlineEntry, error) {
	entry := offlineEntry{ID: id, Images: []offlineImage{}}
	cache := s.companionOffline.paper(id)
	cache.mu.Lock()
	defer cache.mu.Unlock()
	if err := s.refreshOfflinePair(ctx, id, cache); err != nil {
		return entry, err
	}
	entry.PDF = cache.pdf.offlineAsset
	entry.Reading = cache.reading.offlineAsset
	for i := range cache.figures {
		f := &cache.figures[i]
		file, asset, err := cachedOfflineFile(ctx, s.analysisDir(id), f.filename, offlineImageLimit, &f.asset)
		if err != nil {
			return entry, err
		}
		file.Close()
		entry.Images = append(entry.Images, offlineImage{f.id, asset})
	}
	return entry, nil
}

// Pair the original bytes and the reading's version status on the same side
// of a publication swap. No lock is held while serving the resulting files.
func (s *Server) refreshOfflinePair(ctx context.Context, id string, c *offlinePaperCache) error {
	s.Store.publicationFileMu.RLock()
	defer s.Store.publicationFileMu.RUnlock()
	file, _, err := cachedOfflineFile(ctx, filepath.Join(s.Store.Root, "papers"), id+".pdf", offlinePDFLimit, &c.pdf)
	if err != nil {
		return err
	}
	file.Close()
	return s.refreshOfflineReading(ctx, id, c)
}

type offlineContextReader struct {
	ctx context.Context
	r   io.Reader
}

func (r offlineContextReader) Read(b []byte) (int, error) {
	if err := r.ctx.Err(); err != nil {
		return 0, err
	}
	return r.r.Read(b)
}

// Return the same open file we checked; renaming a newer version over its path
// can never switch the stream. A phone will also reject in-place edits by hash.
func cachedOfflineFile(ctx context.Context, dir, name string, limit int64, cache *stampedAsset) (*os.File, offlineAsset, error) {
	if err := ctx.Err(); err != nil {
		return nil, offlineAsset{}, err
	}
	root, err := os.OpenRoot(dir)
	if err != nil {
		return nil, offlineAsset{}, err
	}
	defer root.Close()
	l, err := root.Lstat(name)
	if err != nil {
		return nil, offlineAsset{}, err
	}
	if !l.Mode().IsRegular() || l.Size() <= 0 || l.Size() > limit {
		return nil, offlineAsset{}, errors.New("unsupported offline asset")
	}
	f, err := root.Open(name)
	if err != nil {
		return nil, offlineAsset{}, err
	}
	st, err := f.Stat()
	if err != nil || !os.SameFile(l, st) {
		f.Close()
		return nil, offlineAsset{}, errOfflineChange
	}
	stamp := originalFileStamp(st)
	if stamp != "" && stamp == cache.stamp {
		return f, cache.offlineAsset, nil
	}
	h := sha256.New()
	n, err := io.Copy(h, io.LimitReader(offlineContextReader{ctx, f}, limit+1))
	if err != nil {
		f.Close()
		return nil, offlineAsset{}, err
	}
	after, err := f.Stat()
	if err != nil || n != st.Size() || n > limit || !after.ModTime().Equal(st.ModTime()) || originalFileStamp(after) != stamp {
		f.Close()
		return nil, offlineAsset{}, errOfflineChange
	}
	if _, err = f.Seek(0, io.SeekStart); err != nil {
		f.Close()
		return nil, offlineAsset{}, err
	}
	*cache = stampedAsset{stamp, offlineAsset{hex.EncodeToString(h.Sum(nil)), n}}
	return f, cache.offlineAsset, nil
}
func (s *Server) offlineDownload(w http.ResponseWriter, r *http.Request) {
	ctx := r.Context()
	id, kind, want, block := r.PathValue("id"), r.PathValue("kind"), r.PathValue("hash"), r.PathValue("block")
	if !offlineID.MatchString(id) || !offlineHash.MatchString(want) || (block != "" && !blockIDPattern.MatchString(block)) || (block == "" && kind != "pdf" && kind != "reading") {
		fail(w, 404, "资源不存在")
		return
	}
	if err := s.Store.offlineMember(ctx, id); err != nil {
		offlineFailure(w, err)
		return
	}
	cache := s.companionOffline.paper(id)
	f, asset, media, err := s.openOfflineDownload(ctx, id, kind, block, cache)
	if err != nil {
		offlineFailure(w, err)
		return
	}
	defer f.Close()
	if asset.Hash != want {
		offlineFailure(w, errOfflineChange)
		return
	}
	if err = s.Store.offlineMember(ctx, id); err != nil {
		offlineFailure(w, err)
		return
	}
	w.Header().Set("Cache-Control", "private, no-store")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Content-Type", media)
	w.Header().Set("ETag", `"`+want+`"`)
	http.ServeContent(w, r, "", time.Time{}, f)
}
func (s *Server) openOfflineDownload(ctx context.Context, id, kind, block string, c *offlinePaperCache) (*os.File, offlineAsset, string, error) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if kind == "pdf" {
		s.Store.publicationFileMu.RLock()
		defer s.Store.publicationFileMu.RUnlock()
		f, a, e := cachedOfflineFile(ctx, filepath.Join(s.Store.Root, "papers"), id+".pdf", offlinePDFLimit, &c.pdf)
		return f, a, "application/pdf", e
	}
	if kind == "reading" || c.pdf.Hash == "" {
		if err := s.refreshOfflinePair(ctx, id, c); err != nil {
			return nil, offlineAsset{}, "", err
		}
	} else if err := s.refreshOfflineReading(ctx, id, c); err != nil {
		return nil, offlineAsset{}, "", err
	}
	if kind == "reading" {
		f, a, e := cachedOfflineFile(ctx, filepath.Join(s.Store.Root, "cache", id), offlineReadingFilename, offlineReadingLimit, &c.reading)
		return f, a, "application/json", e
	}
	for i := range c.figures {
		b := &c.figures[i]
		if b.id == block {
			f, a, e := cachedOfflineFile(ctx, s.analysisDir(id), b.filename, offlineImageLimit, &b.asset)
			return f, a, "image/png", e
		}
	}
	return nil, offlineAsset{}, "", sql.ErrNoRows
}

// Distinguish never parsed (a perfectly readable original PDF) from a layout
// that is currently being replaced. Empty stamp on unsupported systems disables cache hits.
func offlineLayoutStamp(path string) (string, error) {
	info, err := os.Lstat(path)
	if os.IsNotExist(err) {
		return "absent", nil
	}
	if err != nil {
		return "", err
	}
	if !info.Mode().IsRegular() {
		return "", errOfflineChange
	}
	return originalFileStamp(info), nil
}

const offlineReadingFilename = "companion-reading-v1.json"

func (s *Store) offlineRevision(ctx context.Context, id string) (int64, error) {
	var n int64
	err := s.DB.QueryRowContext(ctx, `SELECT revision FROM companion_offline_revision WHERE document_id=?`, id).Scan(&n)
	if !errors.Is(err, sql.ErrNoRows) {
		return n, err
	}
	_, err = s.DB.ExecContext(ctx, `INSERT OR IGNORE INTO companion_offline_revision(document_id) SELECT id`+offlineMembers+` AND id=?`, id)
	if err != nil {
		return 0, err
	}
	err = s.DB.QueryRowContext(ctx, `SELECT revision FROM companion_offline_revision WHERE document_id=?`, id).Scan(&n)
	return n, err
}
func (s *Server) refreshOfflineReading(ctx context.Context, id string, c *offlinePaperCache) error {
	rev, err := s.Store.offlineRevision(ctx, id)
	if err != nil {
		return err
	}
	path := filepath.Join(s.analysisDir(id), "manifest.json")
	layout, err := offlineLayoutStamp(path)
	if err != nil {
		return err
	}
	target := filepath.Join(s.Store.Root, "cache", id, offlineReadingFilename)
	if c.reading.Hash != "" && layout != "" && layout == c.layoutStamp && rev == c.revision && c.pdf.Hash == c.readingPDF {
		if info, e := os.Lstat(target); e == nil && c.reading.stamp != "" && originalFileStamp(info) == c.reading.stamp {
			return nil
		}
	}
	var m layoutManifest
	if layout != "absent" {
		m, err = s.readLayout(id)
		if err != nil {
			return err
		}
	}
	data, figures, err := s.makeOfflineReading(ctx, id, c.pdf.Hash, m)
	if err != nil {
		return err
	}
	endRev, err := s.Store.offlineRevision(ctx, id)
	if err != nil {
		return err
	}
	endLayout, err := offlineLayoutStamp(path)
	if err != nil {
		return err
	}
	if endRev != rev || endLayout != layout {
		return errOfflineChange
	}
	if err = atomicFile(target, data); err != nil {
		return err
	}
	st, err := os.Lstat(target)
	if err != nil {
		return err
	}
	h := sha256.Sum256(data)
	c.reading = stampedAsset{originalFileStamp(st), offlineAsset{hex.EncodeToString(h[:]), int64(len(data))}}
	c.figures, c.layoutStamp, c.revision, c.readingPDF = figures, layout, rev, c.pdf.Hash
	return nil
}

func offlineHasContent(b PDFBlock) bool { return b.Image != "" || strings.TrimSpace(b.Text) != "" }
