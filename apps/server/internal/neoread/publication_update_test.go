package neoread

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"neoread.local/server/internal/scholar"
)

const (
	publicationBERTTitle   = "BERT: Pre-training of Deep Bidirectional Transformers for Language Understanding"
	publicationBERTDOI     = "10.18653/v1/n19-1423"
	publicationBERTVenue   = "Proceedings of the 2019 Conference of the North American Chapter of the Association for Computational Linguistics"
	publicationBERTAuthors = "Jacob Devlin, Ming-Wei Chang, Kenton Lee, Kristina Toutanova"
)

var publicationBERTCreators = []Creator{{Given: "Jacob", Family: "Devlin"}, {Given: "Ming-Wei", Family: "Chang"}, {Given: "Kenton", Family: "Lee"}, {Given: "Kristina", Family: "Toutanova"}}

type publicationRoundTrip func(*http.Request) (*http.Response, error)

func (f publicationRoundTrip) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

type publicationBERTSource struct {
	pdf         []byte
	pdfLink     string
	responseDOI string
	withdrawn   bool
	withoutDOI  bool
}

func (p *publicationBERTSource) attach(t *testing.T, s *Server) {
	t.Helper()
	s.scholar = scholar.New(maxImportBytes)
	s.scholar.HTTP.Transport = publicationRoundTrip(func(r *http.Request) (*http.Response, error) {
		body, contentType, status := "", "application/json", http.StatusOK
		switch r.URL.Host + r.URL.Path {
		case "export.arxiv.org/api/query":
			body = `<feed xmlns="http://www.w3.org/2005/Atom"><entry><id>http://arxiv.org/abs/1810.04805v2</id><title>` + publicationBERTTitle + `</title><arxiv:doi xmlns:arxiv="http://arxiv.org/schemas/atom">` + publicationBERTDOI + `</arxiv:doi>`
			for _, author := range strings.Split(publicationBERTAuthors, ", ") {
				body += `<author><name>` + author + `</name></author>`
			}
			body += `</entry></feed>`
			contentType = "application/atom+xml"
		case "api.crossref.org/works/" + publicationBERTDOI:
			doi := p.responseDOI
			if doi == "" {
				doi = publicationBERTDOI
			}
			work := map[string]any{"DOI": doi, "type": "proceedings-article", "title": []string{publicationBERTTitle}, "container-title": []string{publicationBERTVenue}, "publisher": "Association for Computational Linguistics", "author": publicationBERTCreators, "published": map[string]any{"date-parts": [][]int{{2019, 6}}}, "page": "4171-4186"}
			if p.withdrawn {
				work["updated-by"] = []any{map[string]any{"type": "retraction"}}
			}
			body = jsonText(map[string]any{"message": work})
		case "aclanthology.org/N19-1423/":
			contentType = "text/html"
			entry := func(name, value string) string {
				return fmt.Sprintf(`<meta name="citation_%s" content="%s">`, name, value)
			}
			body = entry("title", publicationBERTTitle) + entry("conference_title", publicationBERTVenue) + entry("publication_date", "2019/6") + entry("pdf_url", p.pdfLink)
			if !p.withoutDOI {
				body += entry("doi", "10.18653/v1/N19-1423")
			}
			for _, name := range strings.Split(publicationBERTAuthors, ", ") {
				body += entry("author", name)
			}
		case "aclanthology.org/N19-1423.pdf":
			body, contentType = string(p.pdf), "application/pdf"
		default:
			t.Errorf("unexpected source request: %s", r.URL)
			status = http.StatusNotFound
		}
		return &http.Response{StatusCode: status, Header: http.Header{"Content-Type": {contentType}}, ContentLength: int64(len(body)), Body: io.NopCloser(strings.NewReader(body)), Request: r}, nil
	})
}

func publicationTestBERT(t *testing.T, s *Server, preprint []byte) (Document, string) {
	t.Helper()
	uploaded := uploadToFolder(t, s, "BERT.pdf", preprint, "papers", "")
	var d Document
	if uploaded.Code != 201 || json.Unmarshal(uploaded.Body.Bytes(), &d) != nil {
		t.Fatal(uploaded.Code, uploaded.Body.String())
	}
	m := PaperMetadata{DOI: "10.48550/arXiv.1810.04805", Date: "2018-10-11", Venue: "arXiv", ItemType: "preprint", Creators: publicationBERTCreators, Remark: "本地备注", Sources: map[string]string{"date": "manual", "venue": "manual", "doi": "manual", "remark": "manual"}}
	if _, err := s.Store.DB.Exec(`UPDATE documents SET title=?,author=?,metadata=?,progress='{"type":"pdf","page":1}',percentage=.25 WHERE id=?`, publicationBERTTitle, publicationBERTAuthors, jsonText(m), d.ID); err != nil {
		t.Fatal(err)
	}
	return d, "/api/documents/" + d.ID + "/publication"
}

func publicationTestCheck(t *testing.T, s *Server, path string) publicationCheckResult {
	t.Helper()
	w := request(t, s, "POST", path+"/check", nil)
	var result publicationCheckResult
	if w.Code != http.StatusOK || json.Unmarshal(w.Body.Bytes(), &result) != nil {
		t.Fatal(w.Code, w.Body.String())
	}
	return result
}

func publicationTestApply(t *testing.T, s *Server, path, token string) *httptest.ResponseRecorder {
	t.Helper()
	return request(t, s, "POST", path+"/apply", strings.NewReader(jsonText(map[string]string{"token": token})))
}

func TestPublicationApplyDefersReplacementAndRecoversFailedCommit(t *testing.T) {
	node, err := exec.LookPath("node")
	if err != nil {
		t.Skip("Node.js is required to exercise the PDF metadata worker")
	}
	worker := t.TempDir()
	script := `import {readFileSync,writeFileSync} from "node:fs";
const get = key => process.argv[process.argv.indexOf(key)+1];
const bytes = readFileSync(get("--input"),"utf8");
const title = ` + jsonText(publicationBERTTitle) + `;
const authors = ` + jsonText(publicationBERTAuthors) + `;
const front = bytes.endsWith("ORIGINAL-VERSION") ? "arXiv:1810.04805v2 " : "";
writeFileSync(get("--output"),JSON.stringify({pages:[front+title+"\n"+authors+"\nAbstract\nSample text"]}));`
	if err = os.WriteFile(filepath.Join(worker, "paper-metadata.mjs"), []byte(script), 0600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("NEOREAD_NODE", node)
	t.Setenv("NEOREAD_PROCESSOR", filepath.Join(worker, "main.mjs"))
	s := testServer(t)
	old := append(testPDF(1), []byte("\nORIGINAL-VERSION")...)
	published := testPDF(2)
	source := publicationBERTSource{pdf: published, pdfLink: "https://aclanthology.org/N19-1423.pdf"}
	source.attach(t, s)
	d, base := publicationTestBERT(t, s, old)
	note := request(t, s, "PUT", "/api/documents/"+d.ID+"/note", strings.NewReader(`{"body":"保留笔记"}`))
	if note.Code != http.StatusOK {
		t.Fatal(note.Code, note.Body.String())
	}
	annotation := request(t, s, "POST", "/api/documents/"+d.ID+"/annotations", strings.NewReader(`{"kind":"bookmark","location":{"type":"pdf","page":1}}`))
	if annotation.Code != http.StatusCreated {
		t.Fatal(annotation.Code, annotation.Body.String())
	}
	before, _ := s.Store.Document(d.ID)
	x := publicationTestCheck(t, s, base)
	if x.Status != "candidate" || x.Candidate == nil || !x.Candidate.PDF || x.Candidate.DOI != publicationBERTDOI {
		t.Fatalf("candidate not offered: %+v %+v", x, x.Candidate)
	}
	if after, _ := s.Store.Document(d.ID); jsonText(after.Metadata) != jsonText(before.Metadata) || after.AttachmentCount != 0 {
		t.Fatalf("check changed catalog: %+v", after)
	}
	reviewedDate := false
	for _, ch := range x.Candidate.Changes {
		if ch.Field == "date" && ch.Before == before.Metadata.Date && ch.After == "2019-06" {
			reviewedDate = true
		}
	}
	if !reviewedDate {
		t.Fatal("preview omits the change from the manually entered preprint date to the publication date")
	}
	if w := publicationTestApply(t, s, base, x.Candidate.Token); w.Code != http.StatusConflict {
		t.Fatal("queued work was not protected", w.Code, w.Body.String())
	}
	if _, err = s.Store.DB.Exec(`DELETE FROM document_corpus_jobs WHERE document_id=?`, d.ID); err != nil {
		t.Fatal(err)
	}
	job := initialProcessing(d.ID)
	job.Phase, job.Status = "translating", "complete"
	if err = s.Store.saveProcessing(job); err != nil {
		t.Fatal(err)
	}
	job, _ = s.Store.processing(d.ID)
	stale := publicationTestCheck(t, s, base).Candidate
	reopened := NewServer(s.Store, s.Token, "")
	if w := publicationTestApply(t, reopened, base, x.Candidate.Token); w.Code != http.StatusConflict || !strings.Contains(w.Body.String(), "重新检查") {
		t.Fatal("old session ticket not rejected", w.Code, w.Body.String())
	}
	reopened.Close()
	source.withdrawn = true
	if w := publicationTestApply(t, s, base, x.Candidate.Token); w.Code != http.StatusConflict {
		t.Fatal("retraction not rechecked", w.Code, w.Body.String())
	}
	source.withdrawn = false
	source.pdf = testPDF(3)
	if w := publicationTestApply(t, s, base, x.Candidate.Token); w.Code != http.StatusConflict {
		t.Fatal("new PDF bytes not rechecked", w.Code, w.Body.String())
	}
	source.pdf = published
	if _, err = s.Store.DB.Exec(`CREATE TRIGGER reject_publication_commit BEFORE UPDATE OF deferred_hash ON original_revisions WHEN new.deferred_hash<>'' BEGIN SELECT RAISE(ABORT,'fixture failure'); END;`); err != nil {
		t.Fatal(err)
	}
	if w := publicationTestApply(t, s, base, x.Candidate.Token); w.Code != http.StatusInternalServerError {
		t.Fatal("publication should fail the transaction", w.Code, w.Body.String())
	}
	after, _ := s.Store.Document(d.ID)
	data, err := os.ReadFile(s.Store.File(d))
	if err != nil || !bytes.Equal(data, old) || after.Metadata.DOI != before.Metadata.DOI || after.AttachmentCount != 0 {
		t.Fatal("failed commit left the PDF and catalog inconsistent", err, after)
	}
	if _, err = s.Store.DB.Exec(`DROP TRIGGER reject_publication_commit`); err != nil {
		t.Fatal(err)
	}
	w := publicationTestApply(t, s, base, x.Candidate.Token)
	var applied publicationApplyResult
	if w.Code != http.StatusOK || json.Unmarshal(w.Body.Bytes(), &applied) != nil || !applied.Updated || !applied.PDFReplaced {
		t.Fatal(w.Code, w.Body.String())
	}
	after, _ = s.Store.Document(d.ID)
	data, err = os.ReadFile(s.Store.File(d))
	if err != nil || !bytes.Equal(data, published) || after.ID != d.ID || after.Size != int64(len(published)) || after.Metadata.DOI != publicationBERTDOI || after.Metadata.ArXiv != "1810.04805" || after.Metadata.Date != "2019-06" || after.Metadata.Sources["date"] != "publication" || after.Metadata.Remark != before.Metadata.Remark || after.Metadata.Sources["remark"] != "manual" || string(after.Progress) != string(before.Progress) || after.Percentage != before.Percentage {
		t.Fatal("publication lost progress/metadata or saved wrong file", err, after)
	}
	if notes := request(t, s, "GET", "/api/documents/"+d.ID+"/note", nil); !strings.Contains(notes.Body.String(), "保留笔记") {
		t.Fatal("note lost", notes.Body.String())
	}
	if annotations := request(t, s, "GET", "/api/documents/"+d.ID+"/annotations", nil); !strings.Contains(annotations.Body.String(), "bookmark") {
		t.Fatal("annotation lost", annotations.Body.String())
	}
	original, err := s.Store.checkOriginal(t.Context(), d)
	originalHash := sha256.Sum256(old)
	currentJob, _ := s.Store.processing(d.ID)
	if err != nil || !original.Changed || !original.Deferred || original.accepted != hex.EncodeToString(originalHash[:]) || jsonText(currentJob) != jsonText(job) {
		t.Fatalf("replacement was not deferred safely: %+v %+v %v", original, currentJob, err)
	}
	if a, err := s.Store.paperAttachments(d.ID); err != nil || len(a) != 2 {
		t.Fatalf("missing official evidence: %+v %v", a, err)
	}
	if check := publicationTestCheck(t, s, base); check.Status != "current" {
		t.Fatalf("already replaced paper was offered again: %+v", check)
	}
	if w := publicationTestApply(t, s, base, x.Candidate.Token); w.Code != http.StatusOK || !strings.Contains(w.Body.String(), `"updated":false`) {
		t.Fatal("replay should be a no-op", w.Code, w.Body.String())
	}
	if stale == nil {
		t.Fatal("missing concurrent candidate")
	}
	if w := publicationTestApply(t, s, base, stale.Token); w.Code != http.StatusConflict {
		t.Fatal("concurrent stale snapshot was not rejected", w.Code, w.Body.String())
	}
}

func TestPublicationMetadataOnlyCannotUseUntrustedPDF(t *testing.T) {
	s := testServer(t)
	pdf := testPDF(1)
	source := publicationBERTSource{pdf: testPDF(2), pdfLink: "https://untrusted.example/BERT.pdf"}
	source.attach(t, s)
	d, base := publicationTestBERT(t, s, pdf)
	source.responseDOI = "10.18653/v1/n19-9999"
	if check := publicationTestCheck(t, s, base); check.Candidate != nil {
		t.Fatalf("accepted a different DOI as the requested record: %+v", check)
	}
	source.responseDOI = ""
	check := publicationTestCheck(t, s, base)
	if check.Candidate == nil || check.Candidate.PDF || !strings.Contains(check.Message, "仅更新书目") {
		t.Fatalf("expected metadata only: %+v", check)
	}
	// The apply protocol rejects extra client-supplied evidence outright.
	bad := request(t, s, "POST", base+"/apply", strings.NewReader(jsonText(map[string]string{"token": check.Candidate.Token, "evidence": "https://untrusted.example/fake.pdf"})))
	if bad.Code != http.StatusBadRequest {
		t.Fatal("apply accepted outside evidence", bad.Code, bad.Body.String())
	}
	w := publicationTestApply(t, s, base, check.Candidate.Token)
	if w.Code != http.StatusOK || !strings.Contains(w.Body.String(), `"pdfReplaced":false`) {
		t.Fatal(w.Code, w.Body.String())
	}
	got, err := os.ReadFile(s.Store.File(d))
	if err != nil || !bytes.Equal(got, pdf) || publicationTestCheck(t, s, base).Status != "current" {
		t.Fatal("metadata-only change touched the file or kept proposing the same citation", err)
	}
}

func TestPublicationOfficialACLRecordDoesNotRequireDOI(t *testing.T) {
	s := testServer(t)
	const evidence = "https://aclanthology.org/N19-1423/"
	source := publicationBERTSource{withoutDOI: true}
	source.attach(t, s)
	d, base := publicationTestBERT(t, s, testPDF(1))
	before, err := s.Store.Document(d.ID)
	if err != nil {
		t.Fatal(err)
	}
	before.Metadata.DOI, before.Metadata.URL = "", "https://aclanthology.org/N19-1423.pdf"
	if _, err = s.Store.DB.Exec("UPDATE documents SET metadata=? WHERE id=?", jsonText(before.Metadata), d.ID); err != nil {
		t.Fatal(err)
	}
	check := publicationTestCheck(t, s, base)
	if check.Candidate == nil || check.Candidate.DOI != "" || check.Candidate.Evidence != evidence {
		t.Fatalf("official record without a DOI was not offered: %+v", check)
	}
	w := publicationTestApply(t, s, base, check.Candidate.Token)
	if w.Code != http.StatusOK {
		t.Fatal(w.Code, w.Body.String())
	}
	d, err = s.Store.Document(d.ID)
	if err != nil || d.Metadata.DOI != "" || d.Metadata.Venue != publicationBERTVenue || d.Metadata.URL != evidence {
		t.Fatalf("unverified DOI was stored or canonical evidence missing: %+v %v", d.Metadata, err)
	}
}

func TestPublicationRejectsSameTitleWithoutMatchingEdition(t *testing.T) {
	s := testServer(t)
	d, base := publicationTestBERT(t, s, testPDF(1))
	before, _ := s.Store.Document(d.ID)
	before.Metadata.DOI = ""
	if _, err := s.Store.DB.Exec("UPDATE documents SET metadata=? WHERE id=?", jsonText(before.Metadata), d.ID); err != nil {
		t.Fatal(err)
	}
	s.scholar = scholar.New(maxImportBytes)
	s.scholar.HTTP.Transport = publicationRoundTrip(func(r *http.Request) (*http.Response, error) {
		if r.URL.Host != "api.crossref.org" || r.URL.Path != "/works" {
			t.Fatalf("requested a nonmatching candidate: %s", r.URL)
		}
		work := func(doi, kind, venue string, authors []Creator) map[string]any {
			return map[string]any{"DOI": doi, "type": kind, "title": []string{publicationBERTTitle}, "container-title": []string{venue}, "author": authors, "published": map[string]any{"date-parts": [][]int{{2019, 6}}}}
		}
		body := jsonText(map[string]any{"message": map[string]any{"items": []any{
			work("10.18653/v1/n19-1111", "proceedings-article", publicationBERTVenue, []Creator{{Given: "Jane", Family: "Other"}}),
			work("10.48550/arxiv.1810.04805", "posted-content", "arXiv", publicationBERTCreators),
			work("10.18653/v1/w20-1111", "proceedings-article", "Proceedings of the 2020 NLP Workshop", publicationBERTCreators),
			work("10.18653/v1/w21-1111", "proceedings-article", "Proceedings of the 2021 NLP Workshop", publicationBERTCreators),
		}}})
		return &http.Response{StatusCode: http.StatusOK, Body: io.NopCloser(strings.NewReader(body)), ContentLength: int64(len(body)), Request: r}, nil
	})
	if got := publicationTestCheck(t, s, base); got.Status != "not-found" || got.Candidate != nil {
		t.Fatalf("same-title or preprint result promoted to publication: %+v", got)
	}
}

func TestPublicationRecoversInterruptedSwapOnReopen(t *testing.T) {
	for _, installed := range []bool{false, true} {
		t.Run(fmt.Sprintf("file-installed=%v", installed), func(t *testing.T) {
			root := t.TempDir()
			store, err := OpenStore(root)
			if err != nil {
				t.Fatal(err)
			}
			t.Cleanup(func() { _ = store.DB.Close() })
			s := NewServer(store, "test-secret", "")
			defer s.Close()
			before, after := testPDF(1), testPDF(2)
			d, _ := publicationTestBERT(t, s, before)
			oldHash, newHash := sha256.Sum256(before), sha256.Sum256(after)
			swap := publicationSwap{document: d.ID, key: publicationTokenHash(id()), staged: "publication-interrupted.pdf", before: hex.EncodeToString(oldHash[:]), after: hex.EncodeToString(newHash[:])}
			original, backup, staged, err := swap.paths(store)
			if err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(staged, after, 0o444); err != nil {
				t.Fatal(err)
			}
			if _, err = store.DB.Exec(`INSERT INTO publication_swaps(document_id,swap_key,staged,old_hash,new_hash) VALUES(?,?,?,?,?)`, swap.document, swap.key, swap.staged, swap.before, swap.after); err != nil {
				t.Fatal(err)
			}
			if err = os.Rename(original, backup); err != nil {
				t.Fatal(err)
			}
			if installed {
				if err = os.Rename(staged, original); err != nil {
					t.Fatal(err)
				}
			}
			if err := store.DB.Close(); err != nil {
				t.Fatal(err)
			}
			restored, err := OpenStore(root)
			if err != nil {
				t.Fatal(err)
			}
			defer restored.DB.Close()
			d, err = restored.Document(d.ID)
			body, fileErr := os.ReadFile(restored.File(d))
			if err != nil || fileErr != nil || !bytes.Equal(body, before) || d.Metadata.ItemType != "preprint" {
				t.Fatalf("interruption changed the catalog or original: %v %v", err, fileErr)
			}
		})
	}
}
