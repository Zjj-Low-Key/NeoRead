package scholar

import (
	"context"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

const iclrPDF = "https://proceedings.iclr.cc/paper_files/paper/2026/file/54ba550b57d583a27a4e1e4f19e64edc-Paper-Conference.pdf"
const iclrPage = "https://proceedings.iclr.cc/paper_files/paper/2026/hash/54ba550b57d583a27a4e1e4f19e64edc-Abstract-Conference.html"

func TestProceedingsNestedAbstract(t *testing.T) {
	for _, page := range []string{
		`<div class="card-body acl-abstract"><h5>Abstract</h5><div><p>First.</p><p>Second.</p></div></div><p>References</p>`,
		`<p class="paper-abstract"><p>First. Second.</p></p><p>References</p>`,
	} {
		if got := proceedingsAbstract([]byte(page)); got != "First. Second." {
			t.Errorf("abstract = %q", got)
		}
	}
}

func TestOfficialLocators(t *testing.T) {
	for pdf, page := range map[string]string{
		iclrPDF + "?download=1#p=1": iclrPage,
		"https://papers.nips.cc/paper/2017/file/3f5ee243547dee91fbd053c1c4a845aa-Paper.pdf":                    "https://proceedings.neurips.cc/paper_files/paper/2017/hash/3f5ee243547dee91fbd053c1c4a845aa-Abstract.html",
		"https://openaccess.thecvf.com/content_cvpr_2016/papers/He_Deep_Residual_Learning_CVPR_2016_paper.pdf": "https://openaccess.thecvf.com/content_cvpr_2016/html/He_Deep_Residual_Learning_CVPR_2016_paper.html",
		"https://openaccess.thecvf.com/content/CVPR2025/papers/A_paper.pdf":                                    "https://openaccess.thecvf.com/content/CVPR2025/html/A_paper.html",
		"http://proceedings.mlr.press/v70/finn17a/finn17a.pdf":                                                 "https://proceedings.mlr.press/v70/finn17a.html",
		"https://aclanthology.org/N19-1423.pdf":                                                                "https://aclanthology.org/N19-1423/",
		"https://aclanthology.org/2024.acl-long.1.pdf":                                                         "https://aclanthology.org/2024.acl-long.1/",
		"https://proceedings.mlr.press/v70/finn17a/finn17a-supp.pdf":                                           "",
		"https://aclanthology.org.example/N19-1423.pdf":                                                        "",
		"https://aclanthology.org:123/N19-1423.pdf":                                                            "",
	} {
		if got := proceedingsPage(pdf); got != page || proceedingsPage(page) != page {
			t.Errorf("%s => %s, want %s", pdf, got, page)
		}
	}
}

type proceedingsTransport func(*http.Request) (*http.Response, error)

func (f proceedingsTransport) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

func TestProceedingsBacklinkAndImport(t *testing.T) {
	c := New(1 << 20)
	link := iclrPDF
	c.HTTP.Transport = proceedingsTransport(func(r *http.Request) (*http.Response, error) {
		var body string
		switch r.URL.String() {
		case iclrPDF:
			body = pdfBytes
		case iclrPage:
			body = `<meta name="citation_title" content="Block Recurrent Dynamics in Vision Transformers"><meta name="citation_author" content="Jacobs, Mozes"><meta name="citation_journal_title" content="International Conference on Learning Representations"><meta name="citation_publication_date" content="2026/4/20"><meta name="citation_pdf_url" content="` + link + `"><p class="paper-abstract">A <b>recurrent</b> model.</p>`
		default:
			t.Fatalf("unexpected fetch: %s", r.URL)
		}
		return &http.Response{StatusCode: 200, Request: r, Body: io.NopCloser(strings.NewReader(body)), Header: make(http.Header)}, nil
	})
	for _, raw := range []string{iclrPDF, iclrPage} {
		r, err := c.Resolve(t.Context(), raw)
		if err != nil || string(r.PDF) != pdfBytes || r.Metadata.URL != iclrPage || r.Metadata.ItemType != "conference" || r.Metadata.Abstract != "A recurrent model." || r.Metadata.Date != "2026-04-20" || r.Metadata.Creators[0].Given != "Mozes" {
			t.Fatalf("%s: %+v %v", raw, r.Metadata, err)
		}
	}
	hints := Identifiers{Title: "Block-Recurrent Dynamics in ViTs", FirstAuthor: "Jacobs", Year: "2026"}
	if m, err := c.CitedRecord(t.Context(), iclrPage, hints); err != nil || m.Venue == "" {
		t.Fatal(m, err)
	}
	for _, bad := range []Identifiers{{Title: hints.Title, Year: "2025"}, {Title: hints.Title, FirstAuthor: "Other"}, {Title: "Some unrelated paper"}} {
		if _, err := c.Proceedings(t.Context(), iclrPDF, bad); !errors.Is(err, ErrNotFound) {
			t.Fatalf("accepted conflicting evidence: %+v", bad)
		}
	}
	link = strings.Replace(iclrPDF, "54ba", "1234", 1)
	r, err := c.Resolve(t.Context(), iclrPDF)
	if err != nil || string(r.PDF) != pdfBytes || r.Metadata.Title != "" || r.Metadata.URL != iclrPDF {
		t.Fatal("wrong backlink must not break PDF import or supply metadata", r.Metadata, err)
	}
}

func TestTitleIndexes(t *testing.T) {
	const cross = `{"message":{"items":[{"title":["Block Recurrent Dynamics in Vision Transformers"],"DOI":"10.1000/test","author":[{"family":"Jacobs"}],"issued":{"date-parts":[[2026]]},"container-title":["ICLR"]}]}}`
	const alex = `{"results":[{"title":"Block Recurrent Dynamics in Vision Transformers","publication_date":"2026-04-20","authorships":[{"author":{"display_name":"Mozes Jacobs"}}],"primary_location":{"source":{"type":"conference","display_name":"ICLR"}}}]}`
	const dblp = `{"result":{"hits":{"hit":[{"info":{"title":"Block Recurrent Dynamics in Vision Transformers.","type":"Conference and Workshop Papers","year":"2026","venue":"ICLR","authors":{"author":{"text":"Mozes Jacobs 0001"}}}}]}}}`
	for _, tc := range []struct {
		name    string
		records map[string]string
		miss    bool
	}{
		{"crossref", map[string]string{"/works": cross}, false}, {"openalex", map[string]string{"/alex": alex}, false}, {"dblp", map[string]string{"/dblp": dblp}, false},
		{"conflicting authors", map[string]string{"/alex": alex, "/works": strings.Replace(cross, "Jacobs", "Other", 1)}, true},
		{"conflicting dates", map[string]string{"/dblp": dblp, "/works": strings.Replace(cross, "2026", "2025", 1)}, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			api := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.URL.Path != "/works" && r.URL.Query().Has("mailto") {
					t.Error("contact leaked")
				}
				if strings.HasPrefix(r.URL.Path, "/s2/") {
					w.WriteHeader(429)
					return
				}
				if body, ok := tc.records[r.URL.Path]; ok {
					_, _ = io.WriteString(w, body)
					return
				}
				http.NotFound(w, r)
			}))
			defer api.Close()
			c := New(1 << 20)
			c.AllowPrivateHosts = true
			c.SemanticScholar, c.Crossref, c.OpenAlex, c.DBLP = api.URL+"/s2/", api.URL+"/works/", api.URL+"/alex", api.URL+"/dblp"
			c.CrossrefEmail = "test@example.org"
			m, err := c.Lookup(context.Background(), Identifiers{Title: "Block-Recurrent Dynamics in ViTs"})
			if tc.miss {
				if !errors.Is(err, ErrNotFound) {
					t.Fatal("conflict accepted", m, err)
				}
				return
			}
			if err != nil || m.Venue != "ICLR" || !strings.HasPrefix(m.Date, "2026") || m.Creators[0].Family != "Jacobs" {
				t.Fatal(m, err)
			}
		})
	}
}
