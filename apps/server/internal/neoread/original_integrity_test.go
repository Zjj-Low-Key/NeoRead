package neoread

import (
	"bytes"
	"encoding/json"
	"errors"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func originalIntegrityForTest(t *testing.T, s *Server, id string) originalRevision {
	t.Helper()
	w := request(t, s, "GET", "/api/documents/"+id+"/original-integrity", nil)
	var status originalRevision
	if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &status) != nil || len(status.Hash) != 64 {
		t.Fatal(w.Code, w.Body.String())
	}
	return status
}

func changeOriginalForTest(t *testing.T, s *Server, id, action, hash string) *httptest.ResponseRecorder {
	t.Helper()
	body := jsonText(map[string]string{"action": action, "hash": hash})
	return request(t, s, "POST", "/api/documents/"+id+"/original-integrity", strings.NewReader(body))
}

func TestOriginalIntegrityChecksBytesWithoutFalseTimestampAlerts(t *testing.T) {
	s := testServer(t)
	original := sample(t, "reading-notes.pdf")
	uploaded := uploadToFolder(t, s, "notes.pdf", original, "papers", "")
	var d Document
	if uploaded.Code != 201 || json.Unmarshal(uploaded.Body.Bytes(), &d) != nil {
		t.Fatal(uploaded.Code, uploaded.Body.String())
	}
	path := s.Store.File(d)
	if err := os.Chmod(path, 0600); err != nil {
		t.Fatal(err)
	}
	first := originalIntegrityForTest(t, s, d.ID)
	if first.Changed || !strings.HasPrefix(first.Hash, d.ID) {
		t.Fatal(first)
	}
	mtime := time.Now().Add(-time.Hour).Truncate(time.Second)
	if err := os.Chtimes(path, mtime, mtime); err != nil {
		t.Fatal(err)
	}
	if status := originalIntegrityForTest(t, s, d.ID); status.Changed || status.Hash != first.Hash {
		t.Fatal("touch reported changed contents", status)
	}
	changed := bytes.Clone(original)
	changed[len(changed)-1] ^= 1
	if err := os.WriteFile(path, changed, 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Chtimes(path, mtime, mtime); err != nil {
		t.Fatal(err)
	}
	second := originalIntegrityForTest(t, s, d.ID)
	if !second.Changed || second.Hash == first.Hash || second.Deferred {
		t.Fatal("missed same-size, same-mtime edit", second)
	}
	if w := request(t, s, "POST", "/api/documents/"+d.ID+"/reparse", nil); w.Code != 409 {
		t.Fatal("reparse accepted a replacement without confirmation", w.Code, w.Body.String())
	}
	if w := changeOriginalForTest(t, s, d.ID, "defer", second.Hash); w.Code != 204 {
		t.Fatal(w.Code, w.Body.String())
	}
	if status := originalIntegrityForTest(t, s, d.ID); !status.Changed || !status.Deferred {
		t.Fatal("deferring accepted the edited source", status)
	}
	// Restoration is recognized without a reparse, and the same modification
	// is shown again if it is reapplied after that restoration.
	if err := os.WriteFile(path, original, 0600); err != nil {
		t.Fatal(err)
	}
	if status := originalIntegrityForTest(t, s, d.ID); status.Changed || status.Deferred || status.Hash != first.Hash {
		t.Fatal("restoration not recognized", status)
	}
	if err := os.WriteFile(path, changed, 0600); err != nil {
		t.Fatal(err)
	}
	if status := originalIntegrityForTest(t, s, d.ID); !status.Changed || status.Deferred {
		t.Fatal("a new occurrence was suppressed by the old decision", status)
	}
}

func TestOriginalIntegrityFindsEditsBeforeFirstCheckOfLegacyDocuments(t *testing.T) {
	s := testServer(t)
	data := sample(t, "the-art-of-reading.epub")
	w := upload(t, s, "upgrade.epub", data)
	var d Document
	if w.Code != 201 || json.Unmarshal(w.Body.Bytes(), &d) != nil {
		t.Fatal(w.Code, w.Body.String())
	}
	if _, err := s.Store.DB.Exec(`DELETE FROM original_revisions WHERE document_id=?`, d.ID); err != nil {
		t.Fatal(err)
	}
	if err := writeOriginal(s.Store.File(d), epubSearchPublication(t, "replacement.xhtml")); err != nil {
		t.Fatal(err)
	}
	if current := originalIntegrityForTest(t, s, d.ID); !current.Changed {
		t.Fatal("first check accepted an already-edited original", current)
	}
	if err := writeOriginal(s.Store.File(d), data); err != nil {
		t.Fatal(err)
	}
	if current := originalIntegrityForTest(t, s, d.ID); current.Changed || !strings.HasPrefix(current.Hash, d.ID) {
		t.Fatal("legacy imported revision was not recognized", current)
	}
}

func TestOriginalIntegritySafeReparseKeepsNotesAndRejectsRacingEdits(t *testing.T) {
	s, _, layout := completedTranslationFixture(t)
	d, err := s.Store.Document("doc")
	if err != nil {
		t.Fatal(err)
	}
	path := s.Store.File(d)
	original, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	oldManifest, err := os.ReadFile(filepath.Join(s.analysisDir(d.ID), "manifest.json"))
	if err != nil {
		t.Fatal(err)
	}
	const mark = `{"id":"old-mark","kind":"note","location":{"type":"pdf","page":1},"note":"old position"}`
	if _, err = s.Store.DB.Exec("INSERT INTO annotations(id,document_id,body) VALUES('old-mark',?,?)", d.ID, mark); err != nil {
		t.Fatal(err)
	}
	if _, err = s.Store.DB.Exec("INSERT INTO document_notes(document_id,body,updated_at) VALUES(?,'paper note',?)", d.ID, now()); err != nil {
		t.Fatal(err)
	}
	var paragraphs atomic.Int32
	defer reparseTranslationProvider(t, s, &paragraphs)()
	reparseSettings(t, s, `{"autoTranslateMaxPages":150}`)
	first := originalIntegrityForTest(t, s, d.ID)
	if err = writeOriginal(path, append(bytes.Clone(original), '\n')); err != nil {
		t.Fatal(err)
	}
	second := originalIntegrityForTest(t, s, d.ID)
	if !second.Changed || changeOriginalForTest(t, s, d.ID, "reparse", first.Hash).Code != 409 {
		t.Fatal("stale confirmation was accepted", second)
	}
	fresh := layout
	fresh.Blocks = slices.Clone(layout.Blocks)
	fresh.Blocks[0].Text = "Replacement text"
	reparseFixture(t, fresh)
	t.Setenv("NEOREAD_REPARSE_TEST_CHILD", "external-edit")
	run := func(hash string) Processing {
		t.Helper()
		w := changeOriginalForTest(t, s, d.ID, "reparse", hash)
		var p Processing
		if w.Code != 202 || json.Unmarshal(w.Body.Bytes(), &p) != nil {
			t.Fatal(w.Code, w.Body.String())
		}
		return p
	}
	p := run(second.Hash)
	if err = s.processTranslation(t.Context(), &p); !errors.Is(err, errOriginalChanged) || p.Status != "failed" {
		t.Fatal("edited input was published", p, err)
	}
	if body, err := os.ReadFile(filepath.Join(s.analysisDir(d.ID), "manifest.json")); err != nil || !bytes.Equal(oldManifest, body) {
		t.Fatal("failed reparse replaced live layout", err)
	}
	assertVisibleOldTranslation(t, s)
	third := originalIntegrityForTest(t, s, d.ID)
	if !third.Changed || third.Hash == second.Hash {
		t.Fatal("edit during parse was missed", third)
	}
	t.Setenv("NEOREAD_REPARSE_TEST_CHILD", "success")
	p = run(third.Hash)
	if err = s.processTranslation(t.Context(), &p); err != nil || p.Status != "paused" || p.Retranslating || paragraphs.Load() != 0 {
		t.Fatal("local reparse turned into translation", p, paragraphs.Load(), err)
	}
	if status := originalIntegrityForTest(t, s, d.ID); status.Changed || status.Hash != third.Hash || !slices.Equal(status.DetachedMarks, []string{"old-mark"}) {
		t.Fatal("annotation was considered positioned on a different original", status)
	}
	stored, err := s.Store.Document(d.ID)
	if err != nil || stored.Size != int64(len(original)+2) || stored.ID != d.ID {
		t.Fatal("replacement changed document identity or left size stale", stored, err)
	}
	var markBody, note string
	if err = s.Store.DB.QueryRow("SELECT body FROM annotations WHERE id='old-mark'").Scan(&markBody); err != nil || markBody != mark {
		t.Fatal("reparse removed or changed an annotation", markBody, err)
	}
	if err = s.Store.DB.QueryRow("SELECT body FROM document_notes WHERE document_id=?", d.ID).Scan(&note); err != nil || note != "paper note" {
		t.Fatal("reparse changed the document note", note, err)
	}
	if _, err = s.Store.DB.Exec("INSERT INTO annotations(id,document_id,body) VALUES('new-mark',?,'{\"id\":\"new-mark\"}')", d.ID); err != nil {
		t.Fatal(err)
	}
	if err = writeOriginal(path, original); err != nil {
		t.Fatal(err)
	}
	p = run(first.Hash)
	if err = s.processTranslation(t.Context(), &p); err != nil {
		t.Fatal(err)
	}
	if status := originalIntegrityForTest(t, s, d.ID); status.Changed || !slices.Equal(status.DetachedMarks, []string{"new-mark"}) {
		t.Fatal("reverting did not restore the original annotation positions", status)
	}
}

func TestOriginalLibraryIdentitySurvivesReopeningAndMovingTheLibrary(t *testing.T) {
	parent := t.TempDir()
	root := filepath.Join(parent, "before")
	store, err := OpenStore(root)
	if err != nil {
		t.Fatal(err)
	}
	before, err := store.originalLibraryID()
	if closeErr := store.DB.Close(); closeErr != nil || err != nil || !validLayoutRun(before) {
		t.Fatal(before, err, closeErr)
	}
	moved := filepath.Join(parent, "after")
	if err = os.Rename(root, moved); err != nil {
		t.Fatal(err)
	}
	store, err = OpenStore(moved)
	if err != nil {
		t.Fatal(err)
	}
	defer store.DB.Close()
	if after, err := store.originalLibraryID(); err != nil || after != before {
		t.Fatal("library move changed identity", after, err)
	}
	other := testServer(t)
	if distinct, err := other.Store.originalLibraryID(); err != nil || distinct == before {
		t.Fatal("independent libraries shared identity", distinct, err)
	}
}
