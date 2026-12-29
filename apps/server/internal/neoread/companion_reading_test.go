package neoread

import (
	"bytes"
	"encoding/json"
	"strings"
	"testing"
)

func TestCompanionReadingContinuation(t *testing.T) {
	s := testServer(t)
	up := uploadToFolder(t, s, "continuation.pdf", sample(t, "reading-notes.pdf"), "papers", "")
	var doc Document
	if up.Code != 201 || json.Unmarshal(up.Body.Bytes(), &doc) != nil {
		t.Fatalf("import: %d", up.Code)
	}
	m := continuationFixture()
	m.InputSHA256 = strings.Repeat("a", 64)
	m.Blocks[0].MathText = "We study users’^{5}"
	m.Blocks[0].OCRLines = []pdfOCRLine{{Text: "private OCR context"}}
	items := m.translationParagraphs()[:2]
	var line struct {
		Sentences []TranslationSentence `json:"sentences"`
	}
	if err := json.Unmarshal([]byte(continuationLine), &line); err != nil {
		t.Fatal(err)
	}
	rows := decodePDFParagraph(items, line.Sentences)
	if len(rows) != 2 || rows[0].Group == nil {
		t.Fatal("expected two physical blocks in one paragraph")
	}
	rows[0].Sentences[1].ParagraphStart = true
	rows[0].Group.Generation = "private generation"
	for _, row := range rows {
		row.AttemptID, row.Error = "private attempt", "private provider error"
		if _, err := s.Store.DB.Exec(`INSERT INTO translations(document_id,block_id,source_hash,status,body) VALUES(?,?,?,?,?)`, doc.ID, row.BlockID, row.SourceHash, row.Status, jsonText(row)); err != nil {
			t.Fatal(err)
		}
	}
	read := func() []offlineBlock {
		t.Helper()
		body, _, err := s.makeOfflineReading(t.Context(), doc.ID, m.InputSHA256, m)
		if err != nil {
			t.Fatal(err)
		}
		for _, field := range []string{"private", "sourceHash", "attemptId", "ocrLines", "generation"} {
			if bytes.Contains(body, []byte(field)) {
				t.Fatalf("snapshot exposed %s", field)
			}
		}
		var reading offlineReading
		if err := json.Unmarshal(body, &reading); err != nil || len(reading.Blocks) != len(m.Blocks) {
			t.Fatal("invalid snapshot", err)
		}
		return reading.Blocks
	}
	blocks := read()
	owner, follower := blocks[0].Translation, blocks[3].Translation
	if blocks[0].MathText != m.Blocks[0].MathText || owner.Group == nil || follower.Group == nil ||
		strings.Join(owner.Group.Members, ",") != "p1-b1,p2-b2" || strings.Join(follower.Group.Members, ",") != "p1-b1,p2-b2" ||
		len(owner.Sentences) != 2 || len(follower.Sentences) != 0 || len(owner.Sentences[0].Parts) != 2 {
		t.Fatal("lost superscripts, membership or sentence ownership")
	}
	last := owner.Sentences[1]
	if !last.ParagraphStart || last.Target != "下一项。" || len(last.Parts) != 1 || last.Parts[0] != (offlinePart{BlockID: "p2-b2", Page: 2, Start: 20, End: 25}) {
		t.Fatal("lost page or paragraph boundary")
	}
	m.Blocks[3].Text = "A different continuation."
	blocks = read()
	if blocks[0].Translation.Group != nil || len(blocks[0].Translation.Sentences) != 0 || blocks[3].Translation.Group != nil {
		t.Fatal("exported stale group after the second page changed")
	}
}
