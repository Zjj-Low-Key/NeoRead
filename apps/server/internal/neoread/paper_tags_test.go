package neoread

import (
	"encoding/json"
	"slices"
	"strings"
	"testing"
)

const paperTagPath = "/api/libraries/papers/tag-catalog"

func readPaperTagCatalog(t *testing.T, s *Server) []paperTagEntry {
	t.Helper()
	w := request(t, s, "GET", paperTagPath, nil)
	var tags []paperTagEntry
	if w.Code != 200 || json.Unmarshal(w.Body.Bytes(), &tags) != nil {
		t.Fatalf("catalog: %d %s", w.Code, w.Body.String())
	}
	return tags
}

func TestPaperTagCatalogSurvivesReopenWithoutAssignments(t *testing.T) {
	root := t.TempDir()
	open := func(t *testing.T) *Server {
		t.Helper()
		db, err := OpenStore(root)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { db.DB.Close() })
		s := NewServer(db, "test-secret", "")
		t.Cleanup(s.Close)
		return s
	}
	t.Run("create", func(t *testing.T) {
		s := open(t)
		for _, name := range []string{"  Étude \t", "étude"} {
			b, _ := json.Marshal(map[string]string{"name": name})
			if w := request(t, s, "POST", paperTagPath, strings.NewReader(string(b))); w.Code != 204 {
				t.Fatalf("save: %d %s", w.Code, w.Body.String())
			}
		}
		for _, name := range []string{"   ", "a\nb", strings.Repeat("字", 41)} {
			b, _ := json.Marshal(map[string]string{"name": name})
			if w := request(t, s, "POST", paperTagPath, strings.NewReader(string(b))); w.Code != 400 {
				t.Fatalf("invalid tag %q: %d", name, w.Code)
			}
		}
	})
	t.Run("reopen", func(t *testing.T) {
		s := open(t)
		want := []paperTagEntry{{Name: "Étude", Saved: true}}
		if got := readPaperTagCatalog(t, s); !slices.Equal(got, want) {
			t.Fatalf("reopened catalog: %+v", got)
		}
		if w := request(t, s, "POST", "/api/libraries/papers/tags", strings.NewReader(`{"from":"étude"}`)); w.Code != 200 {
			t.Fatal(w.Body.String())
		}
		if got := readPaperTagCatalog(t, s); len(got) != 0 {
			t.Fatalf("deleted unused tag still offered: %+v", got)
		}
	})
}

func TestPaperTagCatalogDeletesOnlyMatchingPaperLabels(t *testing.T) {
	s := testServer(t)
	if w := request(t, s, "POST", paperTagPath, strings.NewReader(`{"name":"ML"}`)); w.Code != 204 {
		t.Fatal(w.Body.String())
	}
	_, err := s.Store.DB.Exec(`INSERT INTO documents(id,type,title,author,size,created_at,last_opened_at,library,tags,folders,deleted_at) VALUES
		('live','pdf','live','',1,'t','','papers','[" ML ","ml","ML/other"]','["ML"]',''),
		('bin','pdf','bin','',1,'t','','papers','["mL","Legacy"]','[]','t'),
		('book','epub','book','',1,'t','','books','["ML","Book only"]','[]','')`)
	if err != nil {
		t.Fatal(err)
	}
	want := []paperTagEntry{{Name: "Legacy", Count: 1}, {Name: "ML", Count: 2, Saved: true}, {Name: "ML/other", Count: 1}}
	if got := readPaperTagCatalog(t, s); !slices.Equal(got, want) {
		t.Fatalf("catalog before delete: %+v", got)
	}
	if w := request(t, s, "POST", "/api/libraries/papers/tags", strings.NewReader(`{"from":"ML","expectedCount":1}`)); w.Code != 409 || !slices.Equal(readPaperTagCatalog(t, s), want) {
		t.Fatalf("stale confirmation should not delete: %d %s", w.Code, w.Body.String())
	}
	remove := func() int {
		return request(t, s, "POST", "/api/libraries/papers/tags", strings.NewReader(`{"from":" ml ","expectedCount":2}`)).Code
	}
	// A catalog failure must not partially strip labels from documents.
	if _, err = s.Store.DB.Exec(`CREATE TRIGGER fail_tag BEFORE DELETE ON paper_tag_names BEGIN SELECT RAISE(ABORT,'locked'); END`); err != nil {
		t.Fatal(err)
	}
	if code := remove(); code != 500 || !slices.Equal(readPaperTagCatalog(t, s), want) {
		t.Fatalf("failed delete was not atomic (status %d)", code)
	}
	if _, err = s.Store.DB.Exec(`DROP TRIGGER fail_tag`); err != nil {
		t.Fatal(err)
	}
	if code := remove(); code != 200 {
		t.Fatalf("delete: %d", code)
	}
	if w := request(t, s, "POST", "/api/documents/bin/restore", nil); w.Code != 200 {
		t.Fatal(w.Body.String())
	}
	for id, tags := range map[string][]string{"live": {"ML/other"}, "bin": {"Legacy"}, "book": {"ML", "Book only"}} {
		doc, err := s.Store.Document(id)
		if err != nil || doc.DeletedAt != "" || !slices.Equal(doc.Tags, tags) || id == "live" && !slices.Equal(doc.Folders, []string{"ML"}) {
			t.Fatalf("document %s: %+v, %v", id, doc, err)
		}
	}
	if got := readPaperTagCatalog(t, s); !slices.Equal(got, []paperTagEntry{want[0], want[2]}) {
		t.Fatalf("catalog after restore: %+v", got)
	}
}
