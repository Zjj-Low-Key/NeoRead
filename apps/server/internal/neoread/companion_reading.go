package neoread

import (
	"context"
	"encoding/json"
	"errors"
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
	ID   string `json:"id"`
	Kind string `json:"kind"`
	Text string `json:"text"`
	Note string `json:"note"`
	Page int    `json:"page,omitempty"`
}
type offlinePaperID struct {
	ID string `json:"id"`
}
type offlineReading struct {
	Paper       offlinePaperID      `json:"paper"`
	Blocks      []offlineBlock      `json:"blocks"`
	Annotations []offlineAnnotation `json:"annotations"`
	Note        string              `json:"note"`
}

// Use the desktop's existing text/translation matching, never its HTTP handlers:
// opening a cached block on the desktop can start an OCR probe. Export must not.
func (s *Server) makeOfflineReading(ctx context.Context, id string, m layoutManifest) ([]byte, []offlineFigure, error) {
	out := offlineReading{Paper: offlinePaperID{id}, Blocks: make([]offlineBlock, 0, len(m.Blocks)), Annotations: []offlineAnnotation{}}
	figures := []offlineFigure{}
	if len(m.Blocks) != 0 {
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
	rows, err := s.Store.DB.QueryContext(ctx, `SELECT id,coalesce(json_extract(body,'$.kind'),''),coalesce(json_extract(body,'$.quote'),''),coalesce(json_extract(body,'$.note'),''),coalesce(json_extract(body,'$.location.page'),0) FROM annotations WHERE document_id=? ORDER BY id`, id)
	if err != nil {
		return nil, nil, err
	}
	for rows.Next() {
		var a offlineAnnotation
		if err = rows.Scan(&a.ID, &a.Kind, &a.Text, &a.Note, &a.Page); err != nil {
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
