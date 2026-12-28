package neoread

import (
	"context"
	"fmt"
	"net/http"
	"path/filepath"
)

type tabletPosition struct {
	ID       string `json:"id"`
	Hash     string `json:"hash"`
	Expected string `json:"expected"`
	Page     int    `json:"page"`
}

func (s *Server) offlinePositions(w http.ResponseWriter, r *http.Request) {
	var batch struct {
		LibraryID string           `json:"libraryId"`
		Items     []tabletPosition `json:"items"`
	}
	if !decode(w, r, &batch) {
		return
	}
	id, err := s.Store.originalLibraryID()
	if err != nil || id != batch.LibraryID || len(batch.Items) == 0 || len(batch.Items) > 128 {
		fail(w, 409, "请重新同步当前书库")
		return
	}
	applied := make(map[string]string)
	for _, item := range batch.Items {
		if stamp := s.saveTabletPosition(r.Context(), item); stamp != "" {
			applied[item.ID] = stamp
		}
	}
	if len(applied) > 0 {
		s.connectorRevision.Add(1)
	}
	respond(w, 200, map[string]any{"applied": applied})
}

// The tablet only knows the page, never a desktop locator or a writable path.
// Lock in the same order as offlineDescribe during publication replacements.
func (s *Server) saveTabletPosition(ctx context.Context, p tabletPosition) string {
	if !offlineID.MatchString(p.ID) || !offlineHash.MatchString(p.Hash) || p.Page < 1 || s.Store.offlineMember(ctx, p.ID) != nil {
		return ""
	}
	cache := s.companionOffline.paper(p.ID)
	cache.mu.Lock()
	defer cache.mu.Unlock()
	s.Store.publicationFileMu.RLock()
	defer s.Store.publicationFileMu.RUnlock()
	file, asset, err := cachedOfflineFile(ctx, filepath.Join(s.Store.Root, "papers"), p.ID+".pdf", offlinePDFLimit, &cache.pdf)
	if err != nil {
		return ""
	}
	defer file.Close()
	if asset.Hash != p.Hash {
		return ""
	}
	pages, err := openPDFPageCount(file)
	if err != nil || p.Page > pages {
		return ""
	}
	stamp := now()
	res, err := s.Store.DB.ExecContext(ctx, `UPDATE documents SET progress=?, percentage=?, last_opened_at=?,
		reading_status=CASE WHEN reading_status='unread' THEN 'reading' ELSE reading_status END
		WHERE id=? AND type='pdf' AND library='papers' AND deleted_at='' AND last_opened_at=?`,
		fmt.Sprintf(`{"type":"pdf","page":%d}`, p.Page), float64(p.Page)/float64(pages), stamp, p.ID, p.Expected)
	if err != nil {
		return ""
	}
	if n, err := res.RowsAffected(); err != nil || n != 1 {
		return ""
	}
	return stamp
}
