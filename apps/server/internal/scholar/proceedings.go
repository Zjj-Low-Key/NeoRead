package scholar

import (
	"bytes"
	"context"
	"net/http"
	"net/url"
	"regexp"
	"slices"
	"strings"
	"time"

	"golang.org/x/net/html"
)

var (
	proceedingsPath = regexp.MustCompile(`^/(?:paper_files/)?paper/([0-9]{4})/(file|hash)/([a-fA-F0-9]{32})-(Paper|Abstract)(-[A-Za-z0-9-]+)?\.(pdf|html)$`)
	cvfPath         = regexp.MustCompile(`^/(content(?:_[a-z]+_[0-9]{4}|/[A-Za-z]+[0-9]{4}))(?:/papers/|/html/)([^/]+_paper)\.(pdf|html)$`)
	pmlrPath        = regexp.MustCompile(`^/(v[0-9]+)/([a-zA-Z0-9_-]+)(?:/([a-zA-Z0-9_-]+)\.pdf|\.html)$`)
	aclPath         = regexp.MustCompile(`^/([a-zA-Z][0-9]{2}-[0-9]+|[0-9]{4}\.[a-zA-Z0-9_.-]+\.[0-9]+)(?:\.pdf|/?)$`)
)

// Normalize both the locator and the PDF linked by the proceedings page.
// The track suffix is part of the identity (e.g. Conference vs Datasets).
func proceedingsPage(raw string) string {
	u, err := url.Parse(raw)
	if err != nil || u.User != nil || (u.Scheme != "http" && u.Scheme != "https") || strings.Contains(u.Path, "..") {
		return ""
	}
	host := strings.ToLower(u.Host)
	var path string
	switch host {
	case "proceedings.iclr.cc", "proceedings.neurips.cc", "papers.nips.cc", "papers.neurips.cc":
		m := proceedingsPath.FindStringSubmatch(u.Path)
		if m == nil || !(m[2] == "file" && m[4] == "Paper" && m[6] == "pdf" || m[2] == "hash" && m[4] == "Abstract" && m[6] == "html") {
			return ""
		}
		if host != "proceedings.iclr.cc" {
			host = "proceedings.neurips.cc"
		}
		path = "/paper_files/paper/" + m[1] + "/hash/" + m[3] + "-Abstract" + m[5] + ".html"
	case "openaccess.thecvf.com":
		m := cvfPath.FindStringSubmatch(u.Path)
		if m == nil {
			return ""
		}
		path = "/" + m[1] + "/html/" + m[2] + ".html"
	case "proceedings.mlr.press":
		m := pmlrPath.FindStringSubmatch(u.Path)
		if m == nil || m[3] != "" && m[3] != m[2] {
			return ""
		}
		path = "/" + m[1] + "/" + m[2] + ".html"
	case "aclanthology.org":
		m := aclPath.FindStringSubmatch(u.Path)
		if m == nil {
			return ""
		}
		path = "/" + m[1] + "/"
	default:
		return ""
	}
	return (&url.URL{Scheme: "https", Host: host, Path: path}).String()
}

// Read only the abstract container, never site navigation or the bibliography.
func proceedingsAbstract(page []byte) string {
	z := html.NewTokenizer(bytes.NewReader(page))
	var text strings.Builder
	var container string
	depth := 0
	for {
		switch z.Next() {
		case html.ErrorToken:
			return ""
		case html.StartTagToken:
			if container != "" {
				name, _ := z.TagName()
				if string(name) == container {
					depth++
				}
				continue
			}
			t := z.Token()
			for _, attr := range t.Attr {
				if attr.Key == "id" && attr.Val == "abstract" || attr.Key == "class" && slices.ContainsFunc(strings.Fields(attr.Val), func(class string) bool {
					return class == "abstract" || class == "paper-abstract" || class == "acl-abstract"
				}) {
					container, depth = t.Data, 1
					break
				}
			}
		case html.TextToken:
			if container != "" {
				text.Write(z.Text())
			}
		case html.EndTagToken:
			if container != "" {
				name, _ := z.TagName()
				if string(name) == container {
					depth--
					if depth == 0 {
						return clean(strings.TrimPrefix(strings.TrimSpace(text.String()), "Abstract\n"))
					}
				}
				if string(name) == "h5" || string(name) == "p" {
					text.WriteByte('\n')
				}
			}
		}
	}
}

func proceedingsRecord(page string, data []byte, tags map[string][]string, links []string) (Metadata, string) {
	base, _ := url.Parse(page)
	for _, link := range append(tags["citation_pdf_url"], links...) {
		u, err := base.Parse(link)
		if err != nil || !strings.HasSuffix(u.Path, ".pdf") || proceedingsPage(u.String()) != page {
			continue
		}
		m := pageMetadata(tags, page)
		if m.Title == "" || len(m.Creators) == 0 {
			continue
		}
		if base.Host != "aclanthology.org" || m.ItemType == "" {
			m.ItemType = "conference"
		}
		if m.Abstract == "" {
			m.Abstract = proceedingsAbstract(data)
		}
		u.Scheme = "https"
		return m, u.String()
	}
	return Metadata{}, ""
}

// CitedRecord follows only recognized publisher locators actually opened by
// the search tool. Never request arbitrary model-supplied URLs.
func (c *Client) CitedRecord(ctx context.Context, raw string, hints Identifiers) (Metadata, error) {
	u, err := url.Parse(raw)
	if err != nil || u.Scheme != "https" || u.User != nil || hints.Title == "" {
		return Metadata{}, ErrNotFound
	}
	if u.Host != "doi.org" {
		return c.Proceedings(ctx, raw, hints)
	}
	doi := strings.TrimPrefix(u.Path, "/")
	if doi == "" || doiText.FindString(doi) != doi || hints.DOI != "" && !strings.EqualFold(doi, hints.DOI) {
		return Metadata{}, ErrNotFound
	}
	m, err := c.crossref(ctx, doi)
	if err != nil || !matches(hints, m) {
		return Metadata{}, ErrNotFound
	}
	m.URL = "https://doi.org/" + doi
	return m, nil
}

// Proceedings resolves saved links without re-downloading the document. A
// bookmarked URL alone is not permission to overwrite a different paper.
func (c *Client) Proceedings(ctx context.Context, raw string, hints Identifiers) (Metadata, error) {
	page := proceedingsPage(raw)
	if page == "" {
		return Metadata{}, ErrNotFound
	}
	ctx, cancel := context.WithTimeout(ctx, 6*time.Second)
	defer cancel()
	httpClient := *c.HTTP
	httpClient.CheckRedirect = func(req *http.Request, via []*http.Request) error {
		if len(via) >= 4 || req.URL.Scheme != "https" || proceedingsPage(req.URL.String()) != page {
			return ErrNotFound
		}
		return nil
	}
	client := *c
	client.HTTP = &httpClient
	data, _, final, err := client.get(ctx, page, "text/html", 3<<20)
	if err != nil {
		return Metadata{}, err
	}
	if proceedingsPage(final) != page {
		return Metadata{}, ErrNotFound
	}
	tags, links := pageMeta(data)
	m, pdf := proceedingsRecord(page, data, tags, links)
	if pdf == "" || !matchesEvidence(hints, m) || hints.Title != "" && !matches(hints, m) || hints.DOI != "" && m.DOI != "" && !strings.EqualFold(hints.DOI, m.DOI) {
		return Metadata{}, ErrNotFound
	}
	return m, nil
}
