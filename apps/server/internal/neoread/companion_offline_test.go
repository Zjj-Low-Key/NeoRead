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
	"strconv"
	"strings"
	"testing"
)

func TestCompanionTabletResume(t *testing.T) {
	s := testServer(t)
	scholarFixture(t, s)
	before := s.connectorRevision.Load()
	w := request(t, s, "POST", "/api/documents/resolve", strings.NewReader(`{"library":"papers","folder":"AI/Networks","ref":"1706.03762"}`))
	var doc Document
	if w.Code != 201 || json.Unmarshal(w.Body.Bytes(), &doc) != nil || doc.Library != "papers" || len(doc.Folders) != 1 || doc.Folders[0] != "AI/Networks" || before == s.connectorRevision.Load() {
		t.Fatalf("not imported into desktop folder: %d %s", w.Code, w.Body.String())
	}
	w = request(t, s, "GET", offlineRoute+"manifest", nil)
	var m offlineManifest
	if json.Unmarshal(w.Body.Bytes(), &m) != nil || len(m.Entries) != 1 || m.Entries[0].ID != doc.ID {
		t.Fatal(w.Body.String())
	}
	save := func(library, hash, expected string, page int) (int, string) {
		t.Helper()
		body, _ := json.Marshal(map[string]any{"libraryId": library, "items": []tabletPosition{{ID: doc.ID, Hash: hash, Expected: expected, Page: page}}})
		w := request(t, s, "POST", offlineRoute+"positions", bytes.NewReader(body))
		var ack struct{ Applied map[string]string }
		if json.Unmarshal(w.Body.Bytes(), &ack) != nil {
			t.Fatal(w.Body.String())
		}
		return w.Code, ack.Applied[doc.ID]
	}
	hash := m.Entries[0].PDF.Hash
	if code, _ := save("wrong", hash, "", 2); code != 409 {
		t.Fatal("accepted a different library")
	}
	for _, page := range []int{0, 4} {
		if _, stamp := save(m.LibraryID, hash, "", page); stamp != "" {
			t.Fatal("accepted invalid page")
		}
	}
	if _, stamp := save(m.LibraryID, strings.Repeat("0", 64), "", 1); stamp != "" {
		t.Fatal("accepted a replaced PDF")
	}
	code, stamp := save(m.LibraryID, hash, doc.LastOpenedAt, 2)
	if code != 200 || stamp == "" {
		t.Fatalf("missing position acknowledgement: %d", code)
	}
	if _, stale := save(m.LibraryID, hash, doc.LastOpenedAt, 3); stale != "" {
		t.Fatal("stale tablet overwrote new progress")
	}
	got, err := s.Store.Document(doc.ID)
	if err != nil || got.LastOpenedAt != stamp || string(got.Progress) != `{"type":"pdf","page":2}` || got.Percentage != 2.0/3 || got.ReadingStatus != "reading" {
		t.Fatalf("desktop resume: %+v %v", got, err)
	}
	status := func(fields string) int {
		body := `{"libraryId":"` + m.LibraryID + `","id":"` + doc.ID + `",` + fields + `}`
		return request(t, s, "POST", offlineRoute+"status", strings.NewReader(body)).Code
	}
	if status(`"favorite":true`) != 200 || status(`"readingStatus":"done","expected":"reading"`) != 200 ||
		status(`"readingStatus":"unread","expected":"reading"`) != 409 || status(`"title":"bad","favorite":false`) != 400 {
		t.Fatal("tablet status updates must be scoped and conditional")
	}
	var snapshot struct {
		Entry    offlineEntry
		Document Document
	}
	w = request(t, s, "GET", offlineRoute+"snapshot/"+doc.ID, nil)
	if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &snapshot) != nil || snapshot.Entry.PDF.Hash != hash ||
		!snapshot.Document.Favorite || snapshot.Document.ReadingStatus != "done" || snapshot.Document.LastOpenedAt != stamp {
		t.Fatalf("single paper did not preserve progress and changes: %s", w.Body.String())
	}
	if _, err := s.Store.DB.Exec("UPDATE documents SET deleted_at='now' WHERE id=?", doc.ID); err != nil {
		t.Fatal(err)
	}
	if status(`"favorite":false`) != 409 || request(t, s, "GET", offlineRoute+"member/"+doc.ID, nil).Code != 404 {
		t.Fatal("trash remained accessible")
	}
	if _, stamp := save(m.LibraryID, hash, stamp, 1); stamp != "" {
		t.Fatal("accepted progress for trash")
	}
}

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
	checkRange := func(from int, status int) *httptest.ResponseRecorder {
		t.Helper()
		r := httptest.NewRequest("GET", "http://127.0.0.1:17840"+offlineRoute+"papers/"+doc.ID+"/pdf/"+one.PDF.Hash, nil)
		r.Header.Set("Authorization", "Bearer "+s.Token)
		r.Header.Set("Range", "bytes="+strconv.Itoa(from)+"-")
		r.Header.Set("If-Range", `"`+one.PDF.Hash+`"`)
		w := httptest.NewRecorder()
		s.Handler().ServeHTTP(w, r)
		if w.Code != status {
			t.Fatalf("range at %d: status %d wanted %d", from, w.Code, status)
		}
		return w
	}
	resumed := checkRange(7, 206)
	if resumed.Header().Get("Content-Range") != "bytes 7-"+strconv.Itoa(len(pdf)-1)+"/"+strconv.Itoa(len(pdf)) ||
		resumed.Header().Get("ETag") != `"`+one.PDF.Hash+`"` || !bytes.Equal(resumed.Body.Bytes(), pdf[7:]) {
		t.Fatal("incorrect original PDF suffix")
	}
	checkRange(len(pdf), 416)
	var reading offlineReading
	if err = json.Unmarshal(asset("reading", one.Reading, 200), &reading); err != nil || reading.Paper.ID != doc.ID || len(reading.Blocks) != 0 || reading.LayoutPDFSHA256 != "" {
		t.Fatal("unparsed reading snapshot", err)
	}
	var picture bytes.Buffer
	if err = png.Encode(&picture, image.NewRGBA(image.Rect(0, 0, 3, 3))); err != nil {
		t.Fatal(err)
	}
	m := layoutManifest{InputSHA256: one.PDF.Hash, Pages: 1, Blocks: []PDFBlock{{ID: "p1-b1", Page: 1, Label: "text", Text: "Original text", Bounds: pdfPageBounds{Width: .5, Height: .2}}, {ID: "p1-b2", Page: 1, Label: "image", Image: "assets/p1-b2.png", Bounds: pdfPageBounds{Width: .2, Height: .2}}}}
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
	if err = json.Unmarshal(body, &reading); err != nil || reading.LayoutPDFVersion != "current" {
		t.Fatal("matching PDF and layout not marked current", err)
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
	checkRange(7, 409)
	four := manifest().Entries[0]
	if !bytes.Equal(asset("pdf", four.PDF, 200), mutated) {
		t.Fatal("same mtime edit not detected")
	}
	// Changing the original alone must not relabel old layout coordinates as new.
	if err = json.Unmarshal(asset("reading", four.Reading, 200), &reading); err != nil ||
		reading.LayoutPDFSHA256 != one.PDF.Hash || reading.LayoutPDFVersion != "stale" {
		t.Fatal("offline reading lost the layout's actual source", err)
	}
	if four.Reading == three.Reading || four.Images[0] != three.Images[0] {
		t.Fatal("replacing just the PDF must invalidate reading provenance but not the preview")
	}
	m.InputSHA256 = ""
	layout, _ = json.Marshal(m)
	if err = atomicFile(filepath.Join(dir, "manifest.json"), layout); err != nil {
		t.Fatal(err)
	}
	if _, err = s.Store.DB.Exec(`INSERT INTO original_revisions(document_id,accepted_hash,observed_hash,deferred_hash)
 VALUES(?,?,?,?) ON CONFLICT(document_id) DO UPDATE SET accepted_hash=excluded.accepted_hash,observed_hash=excluded.observed_hash,deferred_hash=excluded.deferred_hash`,
		doc.ID, one.PDF.Hash[:32], four.PDF.Hash, four.PDF.Hash); err != nil {
		t.Fatal(err)
	}
	legacy := manifest().Entries[0]
	reading = offlineReading{}
	if err = json.Unmarshal(asset("reading", legacy.Reading, 200), &reading); err != nil ||
		reading.LayoutPDFSHA256 != "" || reading.LayoutPDFVersion != "stale" {
		t.Fatal("deferred replacement hid the stale legacy layout", err)
	}
	if _, err = s.Store.DB.Exec(`UPDATE original_revisions SET accepted_hash=?,deferred_hash='' WHERE document_id=?`, four.PDF.Hash, doc.ID); err != nil {
		t.Fatal(err)
	}
	accepted := manifest().Entries[0]
	if err = json.Unmarshal(asset("reading", accepted.Reading, 200), &reading); err != nil ||
		reading.LayoutPDFVersion != "unknown" || accepted.Reading == legacy.Reading {
		t.Fatal("accepting a PDF invalidates cached legacy status but does not prove layout provenance", err)
	}
	m.InputSHA256 = four.PDF.Hash
	layout, _ = json.Marshal(m)
	if err = atomicFile(filepath.Join(dir, "manifest.json"), layout); err != nil {
		t.Fatal(err)
	}
	if _, err = s.Store.DB.Exec(`INSERT INTO original_annotation_revisions(annotation_id,document_id,original_hash) VALUES('a',?,?)`, doc.ID, one.PDF.Hash); err != nil {
		t.Fatal(err)
	}
	reparsed := manifest().Entries[0]
	if err = json.Unmarshal(asset("reading", reparsed.Reading, 200), &reading); err != nil ||
		reading.LayoutPDFVersion != "current" || len(reading.Annotations) != 1 || !reading.Annotations[0].PreviousOriginal ||
		reading.Note != "new notes" || reading.Annotations[0].Note != "margin" {
		t.Fatal("reparse should clear the warning but preserve old notes and identify old anchors", err)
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
