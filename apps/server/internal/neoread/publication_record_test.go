package neoread

import (
	"bytes"
	"encoding/json"
	"os"
	"testing"
)

func TestPublicationRecordProtectsOriginalAndManualFields(t *testing.T) {
	s := testServer(t)
	pdf := sample(t, "reading-notes.pdf")
	rec := uploadToFolder(t, s, "paper.pdf", pdf, "papers", "")
	if rec.Code != 201 {
		t.Fatal(rec.Body.String())
	}
	var d Document
	if err := json.Unmarshal(rec.Body.Bytes(), &d); err != nil {
		t.Fatal(err)
	}
	meta := PaperMetadata{ItemType: "preprint", ArXiv: "2401.01234", DOI: "10.48550/arXiv.2401.01234", Venue: "arXiv", Date: "2024-01-04", Remark: "my note", Sources: map[string]string{"date": "manual"}}
	b, _ := json.Marshal(meta)
	if _, err := s.Store.DB.Exec(`UPDATE documents SET metadata=? WHERE id=?`, string(b), d.ID); err != nil {
		t.Fatal(err)
	}
	patch := func(fields, expected map[string]string) int {
		t.Helper()
		buf, _ := json.Marshal(map[string]any{"title": d.Title, "author": d.Author, "arxiv": meta.ArXiv, "evidence": "https://doi.org/10.1234/example", "fields": fields, "expected": expected})
		return request(t, s, "PATCH", "/api/documents/"+d.ID+"/publication", bytes.NewReader(buf)).Code
	}
	if code := patch(map[string]string{"date": "2025", "venue": "Proceedings"}, map[string]string{"date": meta.Date, "venue": meta.Venue}); code != 409 {
		t.Fatalf("manual edit: %d", code)
	}
	fields := map[string]string{"itemType": "conference", "venue": "Example Symposium", "doi": "10.1234/example"}
	old := map[string]string{"itemType": "preprint", "venue": "arXiv", "doi": meta.DOI}
	if code := patch(fields, old); code != 200 {
		t.Fatalf("promote: %d", code)
	}
	if code := patch(fields, old); code != 409 {
		t.Fatalf("stale values: %d", code)
	}
	if code := patch(nil, nil); code != 200 {
		t.Fatalf("existing citation: %d", code)
	}
	got, _ := s.Store.Document(d.ID)
	if got.Metadata.Venue != fields["venue"] || got.Metadata.Date != meta.Date || got.Metadata.Remark != meta.Remark || got.Metadata.ArXiv != meta.ArXiv || got.Metadata.Sources["venue"] != "publication" {
		t.Fatalf("unexpected fields: %+v", got.Metadata)
	}
	got.Metadata.Merge(meta, "lookup")
	if got.Metadata.Venue != fields["venue"] || got.Metadata.DOI != fields["doi"] || got.Metadata.ItemType != "conference" {
		t.Fatal("subsequent preprint lookup reverted the citation")
	}
	links, err := s.Store.paperAttachments(d.ID)
	if err != nil || len(links) != 1 || links[0].URL != "https://doi.org/10.1234/example" {
		t.Fatal("citation not deduplicated", links, err)
	}
	original, err := os.ReadFile(s.Store.File(d))
	if err != nil || !bytes.Equal(original, pdf) {
		t.Fatal("original was replaced", err)
	}
}
