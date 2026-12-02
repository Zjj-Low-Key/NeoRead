package neoread

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"
)

type workspaceFixture struct {
	owner        *Server
	profile, web string
	h            http.Handler
	remove       func()
}

func (f *workspaceFixture) publish(t *testing.T) {
	t.Helper()
	owner := httptest.NewServer(f.owner.Handler())
	t.Cleanup(owner.Close)
	cleanup, err := WriteDiscovery(f.owner.Store.Root, Discovery{URL: owner.URL, Token: f.owner.Token, PID: os.Getpid()})
	if err != nil {
		t.Fatal(err)
	}
	f.remove = cleanup
	t.Cleanup(cleanup)
}
func (f *workspaceFixture) connect(t *testing.T) {
	t.Helper()
	ctx, cancel := context.WithTimeout(t.Context(), time.Second)
	defer cancel()
	h, err := NewSharedWorkspace(ctx, f.owner.Store.Root, f.profile, f.web, "workspace-token")
	if err != nil {
		t.Fatal(err)
	}
	f.h = h
}
func newWorkspaceFixture(t *testing.T) *workspaceFixture {
	t.Helper()
	f := &workspaceFixture{owner: testServer(t), profile: t.TempDir(), web: t.TempDir()}
	f.publish(t)
	f.connect(t)
	return f
}
func (f *workspaceFixture) call(t *testing.T, method, path string, body io.Reader, headers map[string]string, want int) *httptest.ResponseRecorder {
	t.Helper()
	r := httptest.NewRequest(method, "http://127.0.0.1:12700"+path, body)
	r.Header.Set("Authorization", "Bearer workspace-token")
	for k, v := range headers {
		r.Header.Set(k, v)
	}
	w := httptest.NewRecorder()
	f.h.ServeHTTP(w, r)
	if w.Code != want {
		t.Fatalf("%s %s: got %d, want %d: %s", method, path, w.Code, want, w.Body.String())
	}
	return w
}
func TestSharedWorkspaceBothDirectionsAndRanges(t *testing.T) {
	f := newWorkspaceFixture(t)
	pdf := sample(t, "reading-notes.pdf")
	first := uploadToFolder(t, f.owner, "official.pdf", pdf, "papers", "")
	if first.Code != 201 {
		t.Fatal(first.Body.String())
	}
	a := decodeBody[Document](t, first.Body.Bytes())
	list := f.call(t, "GET", "/api/documents", nil, nil, 200)
	docs := decodeBody[[]Document](t, list.Body.Bytes())
	if len(docs) != 1 || docs[0].ID != a.ID {
		t.Fatal("official import not seen")
	}
	var b bytes.Buffer
	m := multipart.NewWriter(&b)
	if err := m.WriteField("library", "papers"); err != nil {
		t.Fatal(err)
	}
	part, err := m.CreateFormFile("file", "workspace.pdf")
	if err != nil {
		t.Fatal(err)
	}
	if _, err = part.Write(pdf); err != nil {
		t.Fatal(err)
	}
	io.WriteString(part, "\n%second paper\n")
	if err = m.Close(); err != nil {
		t.Fatal(err)
	}
	res := f.call(t, "POST", "/api/documents", &b, map[string]string{"Content-Type": m.FormDataContentType()}, 201)
	second := decodeBody[Document](t, res.Body.Bytes())
	existing, err := f.owner.Store.Document(second.ID)
	if err != nil || existing.Library != "papers" || second.ID == a.ID {
		t.Fatalf("workspace import not in official store: %v", err)
	}
	if rev := decodeBody[struct{ Revision int }](t, f.call(t, "GET", "/api/connector/revision", nil, nil, 200).Body.Bytes()); rev.Revision != 2 {
		t.Fatalf("revision %d", rev.Revision)
	}
	partial := f.call(t, "GET", "/pub/workspace-token/"+a.ID+"/original.pdf", nil, map[string]string{"Range": "bytes=0-4"}, 206)
	if partial.Body.String() != "%PDF-" {
		t.Fatal("wrong original bytes")
	}
	f.call(t, "GET", "/pub/other/"+a.ID+"/original.pdf", nil, nil, 403)
	f.call(t, "GET", "/api/documents", nil, map[string]string{"Authorization": ""}, 401)
	f.call(t, "POST", "/api/documents", nil, map[string]string{"Origin": "https://example.invalid"}, 403)
	f.call(t, "POST", "/api/desktop-runtime/network", nil, nil, 409)
	f.remove()
	f.call(t, "POST", "/api/documents", nil, nil, 503)
	f.owner.Token = "rotated-owner-token"
	f.publish(t)
	if len(decodeBody[[]Document](t, f.call(t, "GET", "/api/documents", nil, nil, 200).Body.Bytes())) != 2 {
		t.Fatal("failed to reconnect to same library")
	}
	if _, err := os.Stat(filepath.Join(f.profile, "neoread.sqlite")); !os.IsNotExist(err) {
		t.Fatal("workspace opened a second database")
	}
}
func TestSharedWorkspaceKeepsDisplayAndUnusedTagsLocal(t *testing.T) {
	f := newWorkspaceFixture(t)
	owner := f.owner
	request(t, owner, "PUT", "/api/settings", strings.NewReader(`{"appearance":"dark","documentTabs":false,"proOnly":17,"autoGenerateOverview":true}`))
	get := func() map[string]any {
		return decodeBody[map[string]any](t, f.call(t, "GET", "/api/settings?startup=1", nil, nil, 200).Body.Bytes())
	}
	if p := get(); p["appearance"] != "sage" || p["documentTabs"] != true || p["autoGenerateOverview"] != true {
		t.Fatal(p)
	}
	f.call(t, "PUT", "/api/settings", strings.NewReader(`{"appearance":"sepia","documentTabs":true,"autoGenerateOverview":false,"documentContextTokens":0}`), nil, 200)
	p := decodeBody[map[string]any](t, request(t, owner, "GET", "/api/settings", nil).Body.Bytes())
	if p["appearance"] != "dark" || p["documentTabs"] != false || p["proOnly"] != float64(17) || p["autoGenerateOverview"] != false {
		t.Fatal(p)
	}
	if _, err := owner.Store.DB.Exec(`INSERT INTO documents(id,type,title,author,size,created_at,last_opened_at,library,tags) VALUES('a','pdf','A','',1,'1','1','papers','["Physics"]'),('b','pdf','B','',1,'1','1','papers','["physics"]'); UPDATE documents SET deleted_at='1' WHERE id='b'`); err != nil {
		t.Fatal(err)
	}
	f.call(t, "POST", "/api/libraries/papers/tag-catalog", strings.NewReader(`{"name":"Empty"}`), nil, 204)
	f.call(t, "POST", "/api/libraries/papers/tag-catalog", strings.NewReader(`{"name":"Physics"}`), nil, 204)
	f.connect(t)
	if get()["appearance"] != "sepia" {
		t.Fatal("private appearance lost on relaunch")
	}
	catalog := func() []paperTagEntry {
		return decodeBody[[]paperTagEntry](t, f.call(t, "GET", "/api/libraries/papers/tag-catalog", nil, nil, 200).Body.Bytes())
	}
	if !slices.Equal(catalog(), []paperTagEntry{{"Empty", 0, true}, {"Physics", 2, true}}) {
		t.Fatal(catalog())
	}
	f.call(t, "POST", "/api/libraries/papers/tags", strings.NewReader(`{"from":"Physics","expectedCount":1}`), nil, 409)
	f.call(t, "POST", "/api/libraries/papers/tags", strings.NewReader(`{"from":"Physics","expectedCount":2}`), nil, 200)
	if !slices.Equal(catalog(), []paperTagEntry{{"Empty", 0, true}}) {
		t.Fatal(catalog())
	}
	ownerTags := request(t, owner, "GET", "/api/libraries/papers/tag-catalog", nil)
	if strings.Contains(ownerTags.Body.String(), "Empty") {
		t.Fatal("empty fork tag leaked to owner")
	}
}
func TestSharedWorkspaceRejectsBadDiscoveryWithoutFallback(t *testing.T) {
	f := newWorkspaceFixture(t)
	for _, url := range []string{"https://example.invalid", "http://127.0.0.1:80/path"} {
		b, _ := json.Marshal(Discovery{URL: url, Token: "private"})
		if err := os.WriteFile(filepath.Join(f.owner.Store.Root, DiscoveryFile), b, 0600); err != nil {
			t.Fatal(err)
		}
		f.call(t, "GET", "/api/documents", nil, nil, 503)
	}
	if _, err := NewSharedWorkspace(t.Context(), f.owner.Store.Root, f.owner.Store.Root, f.web, "test"); err == nil {
		t.Fatal("shared profile may not overwrite official library")
	}
}
