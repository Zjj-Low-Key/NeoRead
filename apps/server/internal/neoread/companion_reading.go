package neoread

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"strings"
)

type offlineTranslation struct {
	Status          string                `json:"status"`
	FormulaMarkdown string                `json:"formulaMarkdown,omitempty"`
	TableMarkdown   string                `json:"tableMarkdown,omitempty"`
	Sentences       []TranslationSentence `json:"sentences"`
}
type offlineBlock struct {
	ID          string              `json:"id"`
	Page        int                 `json:"page"`
	Label       string              `json:"label"`
	Bounds      pdfPageBounds       `json:"bounds"`
	Text        string              `json:"text"`
	Caption     string              `json:"caption,omitempty"`
	Image       bool                `json:"image"`
	Translation *offlineTranslation `json:"translation,omitempty"`
}
type offlineAnnotation struct {
	ID               string `json:"id"`
	Kind             string `json:"kind"`
	Text             string `json:"text"`
	Note             string `json:"note"`
	Page             int    `json:"page,omitempty"`
	PreviousOriginal bool   `json:"previousOriginal,omitempty"`
}
type offlinePaperID struct {
	ID string `json:"id"`
}
type offlineReading struct {
	Paper            offlinePaperID      `json:"paper"`
	Blocks           []offlineBlock      `json:"blocks"`
	Annotations      []offlineAnnotation `json:"annotations"`
	Note             string              `json:"note"`
	LayoutPDFSHA256  string              `json:"layoutPdfSha256,omitempty"`
	LayoutPDFVersion string              `json:"layoutPdfVersion,omitempty"`
}

func (s *Store) companionLayoutVersion(ctx context.Context, id, pdfHash, layoutHash string) (string, error) {
	if layoutHash != "" {
		if layoutHash == pdfHash {
			return "current", nil
		}
		return "stale", nil
	}
	// Legacy manifests may predate layout fingerprints. The accepted digest (or
	// its import-time prefix) can prove a mismatch, never a matching layout.
	var accepted, deferred string
	err := s.DB.QueryRowContext(ctx, `SELECT accepted_hash,deferred_hash FROM original_revisions WHERE document_id=?`, id).Scan(&accepted, &deferred)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return "", err
	}
	if (deferred != "" && deferred == pdfHash) || (accepted != "" && !strings.HasPrefix(pdfHash, accepted)) {
		return "stale", nil
	}
	return "unknown", nil
}

// Use the desktop's existing text/translation matching, never its HTTP handlers:
// opening a cached block on the desktop can start an OCR probe. Export must not.
func (s *Server) makeOfflineReading(ctx context.Context, id, pdfHash string, m layoutManifest) ([]byte, []offlineFigure, error) {
	out := offlineReading{Paper: offlinePaperID{id}, Blocks: make([]offlineBlock, 0, len(m.Blocks)), Annotations: []offlineAnnotation{}}
	if offlineHash.MatchString(m.InputSHA256) {
		out.LayoutPDFSHA256 = m.InputSHA256
	}
	figures := []offlineFigure{}
	if len(m.Blocks) != 0 {
		version, err := s.Store.companionLayoutVersion(ctx, id, pdfHash, out.LayoutPDFSHA256)
		if err != nil {
			return nil, nil, err
		}
		out.LayoutPDFVersion = version
		items, err := s.visibleTranslations(id, m)
		if err != nil {
			return nil, nil, err
		}
		tr := make(map[string]*TranslationBlock, len(items))
		for i := range items {
			tr[items[i].BlockID] = &items[i]
		}
		for _, b := range m.Blocks {
			if !offlineHasContent(b) {
				continue
			}
			row := offlineBlock{ID: b.ID, Page: b.Page, Label: b.Label, Bounds: b.Bounds, Text: b.Text, Caption: b.Caption, Image: b.Image != ""}
			if t := tr[b.ID]; t != nil {
				row.Translation = &offlineTranslation{t.Status, t.FormulaMarkdown, t.TableMarkdown, t.Sentences}
			}
			out.Blocks = append(out.Blocks, row)
			if row.Image {
				figures = append(figures, offlineFigure{id: b.ID, filename: b.Image})
			}
		}
	}
	// Only export fields displayed to the phone. In particular no chat session,
	// diagnostic/provider errors, local paths, image filenames or credentials.
	rows, err := s.Store.DB.QueryContext(ctx, `SELECT id,coalesce(json_extract(body,'$.kind'),''),coalesce(json_extract(body,'$.quote'),''),coalesce(json_extract(body,'$.note'),''),coalesce(json_extract(body,'$.location.page'),0),
 EXISTS (SELECT 1 FROM original_annotation_revisions o WHERE o.annotation_id=annotations.id AND o.original_hash<>substr(?,1,length(o.original_hash)))
 FROM annotations WHERE document_id=? ORDER BY id`, pdfHash, id)
	if err != nil {
		return nil, nil, err
	}
	for rows.Next() {
		var a offlineAnnotation
		if err = rows.Scan(&a.ID, &a.Kind, &a.Text, &a.Note, &a.Page, &a.PreviousOriginal); err != nil {
			rows.Close()
			return nil, nil, err
		}
		out.Annotations = append(out.Annotations, a)
	}
	err = rows.Err()
	rows.Close()
	if err != nil {
		return nil, nil, err
	}
	note, err := s.Store.readDocumentNote(ctx, id)
	if err != nil {
		return nil, nil, err
	}
	out.Note = note.Body
	body, err := json.Marshal(out)
	if err != nil {
		return nil, nil, err
	}
	if int64(len(body)) > offlineReadingLimit {
		return nil, nil, errors.New("offline reading exceeds size limit")
	}
	return body, figures, nil
}
