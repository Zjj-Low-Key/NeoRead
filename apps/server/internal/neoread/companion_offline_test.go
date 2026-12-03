package neoread

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"image"
	"image/png"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestCompanionOfflineSnapshot(t *testing.T) {
	s := testServer(t)
	pdf := sample(t, "reading-notes.pdf")
	up := uploadToFolder(t, s, "one.pdf", pdf, "papers", "")
	if up.Code != 201 {
		t.Fatalf("import: %d %s", up.Code, up.Body.String())
	}
	var doc Document
	if err := json.Unmarshal(up.Body.Bytes(), &doc); err != nil {
		t.Fatal(err)
	}
	get := func(path string) *httptest.ResponseRecorder { return request(t, s, "GET", offlineRoute+path, nil) }
	manifest := func() offlineManifest {
		t.Helper()
		w := get("manifest")
		if w.Code != 200 {
			t.Fatalf("manifest: %d %s", w.Code, w.Body.String())
		}
		var m offlineManifest
		if err := json.Unmarshal(w.Body.Bytes(), &m); err != nil {
			t.Fatal(err)
		}
		return m
	}
	first := manifest()
	if len(first.Entries) != 1 || !offlineID.MatchString(first.LibraryID) || first.Entries[0].ID != doc.ID {
		t.Fatalf("unexpected first manifest: %+v", first)
	}
	identity := get("identity")
	var ident struct {
		LibraryID string `json:"libraryId"`
	}
	if err := json.Unmarshal(identity.Body.Bytes(), &ident); err != nil || ident.LibraryID != first.LibraryID {
		t.Fatal("unstable identity")
	}
	other := testServer(t)
	otherID, err := other.Store.originalLibraryID()
	if err != nil || otherID == ident.LibraryID {
		t.Fatal("distinct stores must not share identity", err)
	}
	asset := func(kind string, a offlineAsset, code int) []byte {
		t.Helper()
		w := get("papers/" + doc.ID + "/" + kind + "/" + a.Hash)
		if w.Code != code {
			t.Fatalf("%s: status %d wanted %d: %.150s", kind, w.Code, code, w.Body.Bytes())
		}
		if code == 200 {
			sum := sha256.Sum256(w.Body.Bytes())
			if hex.EncodeToString(sum[:]) != a.Hash || int64(w.Body.Len()) != a.Bytes {
				t.Fatalf("manifest disagrees with actual %s bytes", kind)
			}
		}
		return w.Body.Bytes()
	}
	one := first.Entries[0]
	if !bytes.Equal(asset("pdf", one.PDF, 200), pdf) {
		t.Fatal("unparsed original cannot be read")
	}
	var reading offlineReading
	if err = json.Unmarshal(asset("reading", one.Reading, 200), &reading); err != nil || reading.Paper.ID != doc.ID || len(reading.Blocks) != 0 {
		t.Fatal("unparsed reading snapshot", err)
	}
	var picture bytes.Buffer
	if err = png.Encode(&picture, image.NewRGBA(image.Rect(0, 0, 3, 3))); err != nil {
		t.Fatal(err)
	}
	m := layoutManifest{Pages: 1, Blocks: []PDFBlock{{ID: "p1-b1", Page: 1, Label: "text", Text: "Original text", Bounds: pdfPageBounds{Width: .5, Height: .2}}, {ID: "p1-b2", Page: 1, Label: "image", Image: "assets/p1-b2.png", Bounds: pdfPageBounds{Width: .2, Height: .2}}}}
	layout, _ := json.Marshal(m)
	dir := s.analysisDir(doc.ID)
	if err = atomicFile(filepath.Join(dir, "assets", "p1-b2.png"), picture.Bytes()); err != nil {
		t.Fatal(err)
	}
	if err = atomicFile(filepath.Join(dir, "manifest.json"), layout); err != nil {
		t.Fatal(err)
	}
	row := newTranslation(m.Blocks[0])
	row.Status = "complete"
	row.Sentences = []TranslationSentence{{Source: "Original text", Target: "已保存译文"}}
	row.Error = "private provider context"
	raw, _ := json.Marshal(row)
	if _, err = s.Store.DB.Exec(`INSERT INTO translations(document_id,block_id,source_hash,status,body) VALUES(?,?,?,?,?)`, doc.ID, row.BlockID, row.SourceHash, row.Status, string(raw)); err != nil {
		t.Fatal(err)
	}
	if _, err = s.Store.DB.Exec(`INSERT INTO annotations(id,document_id,body) VALUES('a',?,?)`, doc.ID, `{"id":"a","kind":"highlight","quote":"quote","note":"margin","location":{"type":"pdf","page":1},"answerId":"private chat id"}`); err != nil {
		t.Fatal(err)
	}
	if w := request(t, s, "PUT", "/api/documents/"+doc.ID+"/note", strings.NewReader(`{"body":"my notes"}`)); w.Code != 200 {
		t.Fatal(w.Body.String())
	}
	two := manifest().Entries[0]
	if two.PDF != one.PDF || two.Reading == one.Reading || len(two.Images) != 1 {
		t.Fatalf("unexpected delta: %+v", two)
	}
	body := asset("reading", two.Reading, 200)
	if bytes.Contains(body, []byte("private")) || !bytes.Contains(body, []byte("已保存译文")) || !bytes.Contains(body, []byte("my notes")) || !bytes.Contains(body, []byte("margin")) {
		t.Fatalf("projection: %s", body)
	}
	if !bytes.Equal(asset("images/p1-b2", two.Images[0].offlineAsset, 200), picture.Bytes()) {
		t.Fatal("wrong image")
	}
	asset("reading", one.Reading, 409)
	if unchanged := manifest().Entries[0]; unchanged.Reading != two.Reading || unchanged.PDF != two.PDF || unchanged.Images[0] != two.Images[0] {
		t.Fatal("unchanged bytes changed identities")
	}
	if w := request(t, s, "PUT", "/api/documents/"+doc.ID+"/note", strings.NewReader(`{"body":"new notes"}`)); w.Code != 200 {
		t.Fatal(w.Body.String())
	}
	three := manifest().Entries[0]
	if three.Reading == two.Reading || !bytes.Contains(asset("reading", three.Reading, 200), []byte("new notes")) {
		t.Fatal("did not capture note-only edit")
	}
	path := s.Store.File(doc)
	// Imports are read-only. An editor that writes in place first makes its
	// copy writable. Capture the post-chmod baseline before changing the bytes.
	if err = os.Chmod(path, 0600); err != nil {
		t.Fatal(err)
	}
	if manifest().Entries[0].PDF != one.PDF {
		t.Fatal("permission-only change invalidated the PDF content identity")
	}
	before, err := os.Stat(path)
	if err != nil {
		t.Fatal(err)
	}
	mutated := bytes.Clone(pdf)
	mutated[len(mutated)/2] ^= 1
	if err = os.WriteFile(path, mutated, 0600); err != nil {
		t.Fatal(err)
	}
	if err = os.Chtimes(path, before.ModTime(), before.ModTime()); err != nil {
		t.Fatal(err)
	}
	asset("pdf", one.PDF, 409)
	four := manifest().Entries[0]
	if !bytes.Equal(asset("pdf", four.PDF, 200), mutated) {
		t.Fatal("same mtime edit not detected")
	}
	foreign := strings.Repeat("f", 32)
	if w := get("papers/" + foreign + "/pdf/" + four.PDF.Hash); w.Code != 404 {
		t.Fatal("foreign asset served", w.Code)
	}
	if _, err = s.Store.DB.Exec(`UPDATE documents SET library='books' WHERE id=?`, doc.ID); err != nil {
		t.Fatal(err)
	}
	if len(manifest().Entries) != 0 {
		t.Fatal("book exported")
	}
	asset("pdf", four.PDF, 404)
	if _, err = s.Store.DB.Exec(`UPDATE documents SET library='papers',deleted_at='removed' WHERE id=?`, doc.ID); err != nil {
		t.Fatal(err)
	}
	asset("reading", three.Reading, 404)
	if len(manifest().Entries) != 0 {
		t.Fatal("trash exported")
	}
}
