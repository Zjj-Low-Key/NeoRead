package neoread

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"io"
	"mime"
	"net/url"
	"os"
	"regexp"
	"strconv"
	"strings"
	"time"

	"golang.org/x/net/html"
)

const publicationPDFLimit = 50 << 20

var (
	aclPublicationID           = regexp.MustCompile(`^(?:[a-z][0-9]{2}-[0-9]+|[0-9]{4}\.[a-z0-9_.-]+\.[0-9]+)$`)
	cvfPublicationPath         = regexp.MustCompile(`(?i)^/content(?:_(cvpr|iccv|wacv)_([0-9]{4})|/(cvpr|iccv|wacv)([0-9]{4}))/html/[^/]+_paper\.html$`)
	publicationAbstractHeading = regexp.MustCompile(`(?im)^[ \t]*abstract[ \t]*\r?$`)
)

type publicationPDF struct {
	Path string
	Hash string
	Size int64
}

func (p publicationPDF) remove() {
	if p.Path != "" {
		_ = os.Remove(p.Path)
	}
}

func aclPublicationPage(doi string) string {
	id, ok := strings.CutPrefix(doi, "10.18653/v1/")
	if !ok || !aclPublicationID.MatchString(id) {
		return ""
	}
	if len(id) > 0 && id[0] >= 'a' && id[0] <= 'z' {
		id = strings.ToUpper(id[:1]) + id[1:]
	}
	return "https://aclanthology.org/" + id + "/"
}

func canonicalACLPublicationPage(raw string) string {
	u, err := url.Parse(raw)
	if err != nil || u.Host != "aclanthology.org" || !trustedPublicationPageURL(u) {
		return ""
	}
	articleID := strings.TrimSuffix(strings.TrimSuffix(strings.TrimPrefix(u.Path, "/"), "/"), ".pdf")
	if !aclPublicationID.MatchString(strings.ToLower(articleID)) {
		return ""
	}
	return aclPublicationPage("10.18653/v1/" + strings.ToLower(articleID))
}

func cvfPublicationEdition(c publicationCitation) (string, string) {
	if c.ItemType != "conference" || publicationWorkshop(c.Venue) {
		return "", ""
	}
	venue := strings.ToLower(c.Venue)
	var conf string
	switch {
	case strings.Contains(venue, "computer vision and pattern recognition") || strings.Contains(venue, "(cvpr)"):
		conf = "CVPR"
	case strings.Contains(venue, "international conference on computer vision") || strings.Contains(venue, "(iccv)"):
		conf = "ICCV"
	case strings.Contains(venue, "winter conference on applications of computer vision") || strings.Contains(venue, "(wacv)"):
		conf = "WACV"
	}
	if conf == "" {
		return "", ""
	}
	year := publicationYear.FindString(c.Venue)
	if year == "" {
		year = c.Date[:4]
	}
	return conf, year
}

func cvfPublicationEditionMatches(path, conf, year string) bool {
	m := cvfPublicationPath.FindStringSubmatch(path)
	return m != nil && strings.EqualFold(m[1]+m[3], conf) && m[2]+m[4] == year
}

func (p publicationLookup) publicationPDFPage(ctx context.Context, c publicationCitation) string {
	if c.DOI == "" {
		return canonicalACLPublicationPage(c.Evidence)
	}
	if page := aclPublicationPage(c.DOI); page != "" {
		return page
	}
	conf, year := cvfPublicationEdition(c)
	if conf == "" {
		return ""
	}
	index := &url.URL{Scheme: "https", Host: "openaccess.thecvf.com", Path: "/" + conf + year, RawQuery: "day=all"}
	body, err := p.body(ctx, index, index.Host, "text/html")
	if err != nil {
		return ""
	}
	page := ""
	doc, err := html.Parse(bytes.NewReader(body))
	if err != nil {
		return ""
	}
	for node := range doc.Descendants() {
		if node.Type != html.ElementNode || node.Data != "a" {
			continue
		}
		href, err := index.Parse(publicationHTMLAttr(node, "href"))
		if err != nil || !trustedPublicationPageURL(href) || href.Host != index.Host || !cvfPublicationEditionMatches(href.Path, conf, year) {
			continue
		}
		var text strings.Builder
		for child := range node.Descendants() {
			if child.Type == html.TextNode {
				text.WriteString(child.Data)
			}
		}
		if !publicationTitleMatch(text.String(), c.Title) {
			continue
		}
		if next := href.String(); page != "" && page != next {
			return ""
		} else {
			page = next
		}
	}
	return page
}

func publicationHTMLAttr(node *html.Node, key string) string {
	for _, attribute := range node.Attr {
		if attribute.Namespace == "" && attribute.Key == key {
			return attribute.Val
		}
	}
	return ""
}

func trustedPublicationPageURL(u *url.URL) bool {
	return u.Scheme == "https" && u.User == nil && u.Fragment == "" && u.RawQuery == "" && !u.ForceQuery && u.RawPath == ""
}

type publicationLanding struct {
	citation publicationCitation
	pdf      string
}

func (p publicationLookup) readPublicationLanding(ctx context.Context, u *url.URL) (publicationLanding, error) {
	var landing publicationLanding
	body, err := p.body(ctx, u, u.Host, "text/html")
	if err != nil {
		return landing, err
	}
	doc, err := html.Parse(bytes.NewReader(body))
	if err != nil {
		return landing, errPublicationSource
	}
	meta := map[string][]string{}
	for node := range doc.Descendants() {
		if node.Type != html.ElementNode {
			continue
		}
		for _, class := range strings.Fields(publicationHTMLAttr(node, "class")) {
			switch class {
			case "acl-retracted", "acl-withdrawn", "acl-retraction", "acl-withdrawal", "retracted", "withdrawn":
				return landing, errPublicationWithdrawn
			}
		}
		if node.Data == "meta" {
			if key := strings.ToLower(publicationHTMLAttr(node, "name")); strings.HasPrefix(key, "citation_") {
				meta[key] = append(meta[key], publicationHTMLAttr(node, "content"))
			}
		}
	}
	one := func(key string) string {
		if v := meta["citation_"+key]; len(v) == 1 {
			return v[0]
		}
		return ""
	}
	title := publicationText(one("title"))
	if publicationNoticeTitle.MatchString(title) || strings.Contains(strings.ToLower(one("status")), "withdraw") || strings.Contains(strings.ToLower(one("status")), "retract") {
		return landing, errPublicationWithdrawn
	}
	venue, kind := publicationText(one("conference_title")), "conference"
	if journal := publicationText(one("journal_title")); journal != "" {
		venue, kind = journal, "journal"
	}
	var parts []int
	for part := range strings.FieldsSeq(strings.NewReplacer("/", " ", "-", " ").Replace(one("publication_date"))) {
		n, err := strconv.Atoi(part)
		if err != nil || len(parts) == 3 {
			break
		}
		parts = append(parts, n)
	}
	date := (publicationCrossrefDate{Parts: [][]int{parts}}).iso()
	if title == "" || venue == "" || date == "" {
		return landing, errPublicationNotFound
	}
	authors := make([]Creator, 0, len(meta["citation_author"]))
	for _, a := range meta["citation_author"] {
		if a := publicationCreator(a); a != (Creator{}) {
			authors = append(authors, a)
		}
	}
	if len(authors) == 0 {
		return landing, errPublicationNotFound
	}
	doi := publicationFormalDOI(one("doi"))
	if doi == "" && len(meta["citation_doi"]) != 0 {
		return landing, errPublicationNotFound
	}
	pages := one("firstpage")
	if end := one("lastpage"); pages != "" && end != "" && end != pages {
		pages += "-" + end
	}
	landing.citation = publicationCitation{Title: title, Venue: venue, Date: date, DOI: doi, ItemType: kind, Authors: authors,
		Evidence: u.String(), Volume: publicationText(one("volume")), Issue: publicationText(one("issue")), Pages: publicationText(pages)}
	landing.pdf = one("pdf_url")
	return landing, nil
}

func (p publicationLookup) aclCitation(ctx context.Context, page string) (publicationCitation, error) {
	if page == "" || canonicalACLPublicationPage(page) != page {
		return publicationCitation{}, errPublicationNotFound
	}
	u, _ := url.Parse(page)
	landing, err := p.readPublicationLanding(ctx, u)
	c := landing.citation
	c.Publisher = "Association for Computational Linguistics"
	return c, err
}

func (p publicationLookup) officialPDFURL(ctx context.Context, c publicationCitation, page string) (*url.URL, error) {
	u, err := url.Parse(page)
	if err != nil || !trustedPublicationPageURL(u) {
		return nil, errPublicationNotFound
	}
	var expected string
	switch u.Host {
	case "aclanthology.org":
		if c.DOI != "" && page != aclPublicationPage(c.DOI) || c.DOI == "" && (page != c.Evidence || page != canonicalACLPublicationPage(page)) {
			return nil, errPublicationNotFound
		}
		expected = strings.TrimSuffix(u.Path, "/") + ".pdf"
	case "openaccess.thecvf.com":
		conf, year := cvfPublicationEdition(c)
		if !cvfPublicationEditionMatches(u.Path, conf, year) {
			return nil, errPublicationNotFound
		}
		expected = strings.Replace(strings.TrimSuffix(u.Path, ".html"), "/html/", "/papers/", 1) + ".pdf"
	default:
		return nil, errPublicationNotFound
	}
	landing, err := p.readPublicationLanding(ctx, u)
	if err != nil {
		return nil, err
	}
	record := landing.citation
	if !publicationTitleMatch(record.Title, c.Title) || !publicationAuthorsMatch(record.Authors, c.Authors) || record.ItemType != c.ItemType || publicationWorkshop(record.Venue) != publicationWorkshop(c.Venue) {
		return nil, errPublicationNotFound
	}
	if (u.Host == "aclanthology.org" || record.DOI != "") && record.DOI != c.DOI {
		return nil, errPublicationNotFound
	}
	if year := record.Date[:4]; year != c.Date[:4] && !strings.Contains(c.Venue, year) {
		return nil, errPublicationNotFound
	}
	if ref := landing.pdf; ref != "" {
		pdf, err := u.Parse(ref)
		if err == nil && trustedPublicationPageURL(pdf) && pdf.Host == u.Host && pdf.Path == expected {
			return pdf, nil
		}
		// Old CVF records advertise the former hosting domain in Highwire.
		// Only the exact corresponding file on today's official host is used.
		if err == nil && u.Host == "openaccess.thecvf.com" && (pdf.Host == "www.cv-foundation.org" || pdf.Host == "cv-foundation.org") &&
			(pdf.Scheme == "http" || pdf.Scheme == "https") && pdf.User == nil && pdf.RawQuery == "" && pdf.Fragment == "" && pdf.Path == "/openaccess"+expected {
			return &url.URL{Scheme: "https", Host: u.Host, Path: expected}, nil
		}
	}
	return nil, errPublicationNotFound
}

func publicationFrontMatter(text string) string {
	if i := publicationAbstractHeading.FindStringIndex(text); i != nil && i[0] >= 24 {
		text = text[:i[0]]
	}
	return text[:min(len(text), 4000)]
}

func publicationPDFMatches(probe quickPaperMetadata, c publicationCitation) bool {
	if len(probe.Pages) == 0 {
		return false
	}
	front := publicationFrontMatter(probe.Pages[0])
	return !publicationArxivStamp.MatchString(probe.Pages[0]) && !publicationNoticeTitle.MatchString(strings.TrimSpace(front)) && publicationPDFByline(front, c)
}

func publicationPDFByline(front string, c publicationCitation) bool {
	key, title := publicationKey(front), publicationKey(c.Title)
	if len(c.Authors) == 0 || title == "" || !strings.Contains(key, title) {
		return false
	}
	// The source must contain the title and the author byline, not merely an
	// untrusted PDF property or a reference to the work on a later page.
	first := c.Authors[0]
	given, family := publicationKey(first.Given), publicationKey(first.Family)
	if first.Name != "" {
		if name := publicationKey(first.Name); name == "" || !strings.Contains(key, name) {
			return false
		}
	} else if family == "" || given == "" || !strings.Contains(key, given+family) && !strings.Contains(key, family+given) {
		return false
	}
	if len(c.Authors) == 1 {
		return true
	}
	for _, author := range c.Authors[1:] {
		if family := publicationKey(author.Family + author.Name); family != "" && strings.Contains(key, family) {
			return true
		}
	}
	return false
}

func (s *Server) downloadPublicationPDF(ctx context.Context, p publicationLookup, u *url.URL, c publicationCitation, dir string) (publicationPDF, error) {
	var pdf publicationPDF
	response, err := p.open(ctx, u, u.Host, "application/pdf", publicationPDFLimit)
	if err != nil {
		return pdf, err
	}
	defer response.Body.Close()
	media, _, _ := mime.ParseMediaType(response.Header.Get("Content-Type"))
	if media != "application/pdf" && media != "application/octet-stream" {
		return pdf, errPublicationNotFound
	}
	var header [5]byte
	if _, err = io.ReadFull(response.Body, header[:]); err != nil || string(header[:]) != "%PDF-" {
		return pdf, errPublicationNotFound
	}
	file, err := os.CreateTemp(dir, "publication-*.pdf")
	if err != nil {
		return pdf, err
	}
	pdf.Path = file.Name()
	success := false
	defer func() {
		if !success {
			pdf.remove()
		}
	}()
	hash := sha256.New()
	writer := io.MultiWriter(file, hash)
	_, err = writer.Write(header[:])
	if err == nil {
		pdf.Size, err = io.Copy(writer, io.LimitReader(response.Body, publicationPDFLimit-int64(len(header))+1))
		pdf.Size += int64(len(header))
	}
	if err == nil && dir != "" {
		err = file.Chmod(0o444)
		if err == nil {
			err = file.Sync()
		}
	}
	if err = errors.Join(err, file.Close()); err != nil {
		return publicationPDF{}, err
	}
	if pdf.Size > publicationPDFLimit || (response.ContentLength >= 0 && pdf.Size != response.ContentLength) {
		return publicationPDF{}, errPublicationNotFound
	}
	probe, stop := context.WithTimeout(ctx, 8*time.Second)
	defer stop()
	metadata, err := s.readQuickPaperMetadata(probe, pdf.Path)
	if err != nil || !publicationPDFMatches(metadata, c) {
		return publicationPDF{}, errPublicationNotFound
	}
	pdf.Hash = hex.EncodeToString(hash.Sum(nil))
	success = true
	return pdf, nil
}
