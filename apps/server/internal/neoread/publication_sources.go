package neoread

import (
	"context"
	"encoding/json"
	"encoding/xml"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"regexp"
	"strings"
	"time"
	"unicode"

	"golang.org/x/text/unicode/norm"
)

var (
	errPublicationNotFound  = errors.New("publication not found")
	errPublicationAmbiguous = errors.New("publication ambiguous")
	errPublicationSource    = errors.New("publication source unavailable")
	errPublicationWithdrawn = errors.New("publication retracted or withdrawn")
	publicationYear         = regexp.MustCompile(`\b(?:19|20)[0-9]{2}\b`)
	publicationArxivVersion = regexp.MustCompile(`v[0-9]+$`)
	publicationArxivStamp   = regexp.MustCompile(`(?i)\barxiv:\s*[0-9]{4}\.[0-9]{4,5}(?:v[0-9]+)?\b`)
	publicationNoticeTitle  = regexp.MustCompile(`(?i)^\s*(?:retraction|withdrawal|expression of concern|retracted|withdrawn|correction|erratum)\s*(?::|of\b|to\b|for\b|notice\b|\[)`)
)

const publicationMetadataLimit = 4 << 20

type publicationCitation struct {
	Title, Venue, Date, DOI, ItemType, Publisher, Volume, Issue, Pages string
	Authors                                                            []Creator
	Evidence                                                           string
}

type publicationLookup struct {
	http  http.Client
	email string
}

func (s *Server) publicationLookup() publicationLookup {
	client := s.scholarClient()
	httpClient := *client.HTTP
	// Publisher URLs are never followed across hosts, including redirects.
	httpClient.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	return publicationLookup{httpClient, client.CrossrefEmail}
}

func (p publicationLookup) open(ctx context.Context, u *url.URL, host, accept string, limit int64) (*http.Response, error) {
	switch host {
	case "api.crossref.org", "export.arxiv.org", "aclanthology.org", "openaccess.thecvf.com":
	default:
		return nil, errPublicationSource
	}
	if u.Scheme != "https" || u.Host != host || u.User != nil || u.Fragment != "" {
		return nil, errPublicationSource
	}
	request, err := http.NewRequestWithContext(ctx, http.MethodGet, u.String(), nil)
	if err != nil {
		return nil, errPublicationSource
	}
	request.Header.Set("Accept", accept)
	request.Header.Set("User-Agent", "NeoRead (publication verification)")
	response, err := p.http.Do(request)
	if err != nil {
		return nil, err
	}
	if response.StatusCode == http.StatusOK && response.ContentLength <= limit {
		return response, nil
	}
	response.Body.Close()
	if response.StatusCode == http.StatusNotFound || response.StatusCode == http.StatusGone {
		return nil, errPublicationNotFound
	}
	return nil, fmt.Errorf("%w: HTTP %d", errPublicationSource, response.StatusCode)
}

func (p publicationLookup) body(ctx context.Context, u *url.URL, host, accept string) ([]byte, error) {
	response, err := p.open(ctx, u, host, accept, publicationMetadataLimit)
	if err != nil {
		return nil, err
	}
	defer response.Body.Close()
	body, err := io.ReadAll(io.LimitReader(response.Body, publicationMetadataLimit+1))
	if err != nil {
		return nil, err
	}
	if len(body) > publicationMetadataLimit {
		return nil, errPublicationSource
	}
	return body, nil
}

func publicationDOI(value string) string {
	value = strings.ToLower(NormalizeDOI(value))
	if len(value) > 400 || !doiPattern.MatchString(value) || strings.ContainsFunc(value, unicode.IsControl) {
		return ""
	}
	for part := range strings.SplitSeq(value, "/") {
		if part == "" || part == "." || part == ".." {
			return ""
		}
	}
	return value
}

func publicationFormalDOI(value string) string {
	doi := publicationDOI(value)
	if strings.HasPrefix(doi, "10.48550/arxiv.") {
		return ""
	}
	return doi
}

func publicationArXivID(value string) string {
	value = NormalizeArXiv(value)
	if !arxivPattern.MatchString(value) {
		return ""
	}
	return strings.ToLower(publicationArxivVersion.ReplaceAllString(value, ""))
}

func publicationDOIURL(doi string) string {
	return (&url.URL{Scheme: "https", Host: "doi.org", Path: "/" + doi}).String()
}

func publicationText(text string) string { return strings.Join(strings.Fields(text), " ") }

func publicationKey(text string) string {
	var key strings.Builder
	for _, r := range norm.NFKD.String(strings.ToLower(text)) {
		if unicode.IsLetter(r) || unicode.IsDigit(r) {
			key.WriteRune(r)
		}
	}
	return key.String()
}

func publicationTitleMatch(a, b string) bool {
	return a != "" && publicationKey(a) != "" && publicationKey(a) == publicationKey(b)
}

func publicationCreator(name string) Creator {
	name = publicationText(name)
	if name == "" {
		return Creator{}
	}
	if family, given, ok := strings.Cut(name, ","); ok {
		return Creator{Family: strings.TrimSpace(family), Given: strings.TrimSpace(given)}
	}
	if i := strings.LastIndexByte(name, ' '); i > 0 && !strings.ContainsFunc(name, func(r rune) bool { return unicode.Is(unicode.Han, r) }) {
		return Creator{Given: name[:i], Family: name[i+1:]}
	}
	return Creator{Name: name}
}

func publicationCreators(author string) []Creator {
	author = strings.TrimSpace(strings.TrimSuffix(strings.TrimSuffix(author, " et al."), " et al"))
	if author == "" {
		return nil
	}
	var out []Creator
	for _, name := range strings.Split(strings.NewReplacer(" and ", ";", " & ", ";").Replace(author), ";") {
		parts := strings.Split(name, ",")
		if len(parts) == 2 && (!strings.Contains(strings.TrimSpace(parts[0]), " ") || !strings.Contains(strings.TrimSpace(parts[1]), " ")) {
			parts = []string{name}
		}
		for _, part := range parts {
			if a := publicationCreator(part); a != (Creator{}) {
				out = append(out, a)
			}
		}
	}
	return out
}

func publicationSameAuthor(a, b Creator) bool {
	if a.Name != "" {
		a = publicationCreator(a.Name)
	}
	if b.Name != "" {
		b = publicationCreator(b.Name)
	}
	if a.Name != "" || b.Name != "" {
		return publicationTitleMatch(CreatorNames([]Creator{a}), CreatorNames([]Creator{b}))
	}
	x, y := publicationKey(a.Given), publicationKey(b.Given)
	if !publicationTitleMatch(a.Family, b.Family) || x == "" || y == "" {
		return false
	}
	if x == y {
		return true
	}
	// Initials may abbreviate a name, but two different expanded names may not.
	initials := func(name string) string {
		var out strings.Builder
		for _, part := range strings.FieldsFunc(name, func(r rune) bool { return !unicode.IsLetter(r) }) {
			for _, r := range part {
				out.WriteRune(r)
				break
			}
		}
		return publicationKey(out.String())
	}
	i, j := initials(a.Given), initials(b.Given)
	return x == i && strings.HasPrefix(j, i) || y == j && strings.HasPrefix(i, j)
}

func publicationAuthorsMatch(a, b []Creator) bool {
	if len(a) == 0 || len(b) == 0 || !publicationSameAuthor(a[0], b[0]) {
		return false
	}
	if min(len(a), len(b)) == 1 {
		return true
	}
	var matches int
	for _, author := range a {
		for _, other := range b {
			if publicationSameAuthor(author, other) {
				matches++
				break
			}
		}
	}
	return matches >= (min(len(a), len(b))+1)/2 && matches >= 2
}

type publicationCrossrefDate struct {
	Parts [][]int `json:"date-parts"`
}

func (d publicationCrossrefDate) iso() string {
	if len(d.Parts) == 0 || len(d.Parts[0]) == 0 {
		return ""
	}
	p, today := d.Parts[0], time.Now().UTC()
	if p[0] < 1500 || p[0] > today.Year() {
		return ""
	}
	if len(p) >= 2 && p[1] >= 1 && p[1] <= 12 {
		if p[0] == today.Year() && time.Month(p[1]) > today.Month() {
			return ""
		}
		if len(p) >= 3 && p[2] >= 1 && p[2] <= 31 {
			if day := time.Date(p[0], time.Month(p[1]), p[2], 0, 0, 0, 0, time.UTC); day.Month() == time.Month(p[1]) {
				if day.After(today) {
					return ""
				}
				return day.Format(time.DateOnly)
			}
		}
		return fmt.Sprintf("%04d-%02d", p[0], p[1])
	}
	return fmt.Sprint(p[0])
}

type publicationCrossrefWork struct {
	DOI             string
	Type            string
	Subtype         string
	Title           []string
	Venue           []string `json:"container-title"`
	Publisher       string
	Volume          string
	Issue           string
	Page            string
	Author          []Creator
	Issued          publicationCrossrefDate
	Published       publicationCrossrefDate
	PublishedPrint  publicationCrossrefDate `json:"published-print"`
	PublishedOnline publicationCrossrefDate `json:"published-online"`
	UpdatedBy       []struct {
		Type  string
		Label string
	} `json:"updated-by"`
	UpdateTo []struct {
		Type  string
		Label string
	} `json:"update-to"`
	Relation map[string][]struct{ ID string } `json:"relation"`
}

func (w publicationCrossrefWork) invalidated() bool {
	bad := func(text string) bool {
		t := publicationKey(text)
		return strings.Contains(t, "retract") || strings.Contains(t, "withdraw") || strings.Contains(t, "expressionofconcern")
	}
	if bad(w.Subtype) || len(w.UpdateTo) != 0 || len(w.Title) != 0 && publicationNoticeTitle.MatchString(w.Title[0]) {
		return true
	}
	for _, update := range w.UpdatedBy {
		if bad(update.Type) || bad(update.Label) {
			return true
		}
	}
	for kind := range w.Relation {
		if bad(kind) {
			return true
		}
	}
	return false
}

func (w publicationCrossrefWork) citation() (publicationCitation, error) {
	doi := publicationFormalDOI(w.DOI)
	if doi == "" || len(w.Title) == 0 || len(w.Venue) == 0 || len(w.Author) == 0 {
		return publicationCitation{}, errPublicationNotFound
	}
	if w.invalidated() {
		return publicationCitation{}, errPublicationWithdrawn
	}
	switch publicationKey(w.Subtype) {
	case "acceptance", "accepted", "acceptedmanuscript", "manuscript", "preprint", "submittedmanuscript":
		return publicationCitation{}, errPublicationNotFound
	}
	var c publicationCitation
	switch w.Type {
	case "proceedings-article":
		c.ItemType = "conference"
	case "journal-article":
		c.ItemType = "journal"
	default:
		return c, errPublicationNotFound
	}
	c.Title, c.Venue, c.DOI = publicationText(w.Title[0]), publicationText(w.Venue[0]), doi
	for _, d := range []publicationCrossrefDate{w.Published, w.PublishedPrint, w.PublishedOnline, w.Issued} {
		if c.Date = d.iso(); c.Date != "" {
			break
		}
	}
	if c.Date == "" || c.Title == "" || c.Venue == "" || strings.Contains(strings.ToLower(c.Venue), "arxiv") || len(c.Title) > 2048 {
		return publicationCitation{}, errPublicationNotFound
	}
	c.Publisher, c.Volume, c.Issue, c.Pages = publicationText(w.Publisher), publicationText(w.Volume), publicationText(w.Issue), strings.ReplaceAll(publicationText(w.Page), "--", "-")
	c.Authors, c.Evidence = w.Author, publicationDOIURL(doi)
	return c, nil
}

func (p publicationLookup) crossref(ctx context.Context, doi string, query url.Values, out any) error {
	u := &url.URL{Scheme: "https", Host: "api.crossref.org", Path: "/works"}
	if doi != "" {
		u.Path += "/" + doi
		u.RawPath = "/works/" + url.PathEscape(doi)
	}
	if p.email != "" {
		if query == nil {
			query = url.Values{}
		}
		query.Set("mailto", p.email)
	}
	u.RawQuery = query.Encode()
	body, err := p.body(ctx, u, u.Host, "application/json")
	if err != nil {
		return err
	}
	if json.Unmarshal(body, out) != nil {
		return errPublicationSource
	}
	return nil
}

func (p publicationLookup) citation(ctx context.Context, doi string) (publicationCitation, error) {
	var reply struct{ Message publicationCrossrefWork }
	if err := p.crossref(ctx, doi, nil, &reply); err != nil {
		return publicationCitation{}, err
	}
	if publicationFormalDOI(reply.Message.DOI) != doi {
		return publicationCitation{}, errPublicationSource
	}
	return reply.Message.citation()
}

func (p publicationLookup) preprint(ctx context.Context, arxiv string) (publicationCitation, error) {
	u := &url.URL{Scheme: "https", Host: "export.arxiv.org", Path: "/api/query", RawQuery: url.Values{"id_list": {arxiv}}.Encode()}
	body, err := p.body(ctx, u, u.Host, "application/atom+xml")
	if err != nil {
		return publicationCitation{}, err
	}
	var feed struct {
		Entries []struct {
			ID      string   `xml:"id"`
			Title   string   `xml:"title"`
			DOI     string   `xml:"http://arxiv.org/schemas/atom doi"`
			Authors []string `xml:"author>name"`
		} `xml:"entry"`
	}
	if xml.Unmarshal(body, &feed) != nil {
		return publicationCitation{}, errPublicationSource
	}
	if len(feed.Entries) != 1 || publicationArXivID(feed.Entries[0].ID) != arxiv {
		return publicationCitation{}, errPublicationNotFound
	}
	e := feed.Entries[0]
	c := publicationCitation{Title: publicationText(e.Title), DOI: publicationFormalDOI(e.DOI)}
	for _, name := range e.Authors {
		if a := publicationCreator(name); a != (Creator{}) {
			c.Authors = append(c.Authors, a)
		}
	}
	return c, nil
}

func publicationWorkshop(venue string) bool {
	return strings.Contains(strings.ToLower(venue), "workshop")
}

func publicationEditionMatches(d Document, c publicationCitation, identified bool) bool {
	m := d.Metadata
	formal := m.ItemType == "conference" || m.ItemType == "journal"
	if formal && m.Venue != "" && publicationWorkshop(m.Venue) != publicationWorkshop(c.Venue) {
		return false
	}
	if publicationWorkshop(c.Venue) && !identified && (!formal || !publicationTitleMatch(m.Venue, c.Venue)) {
		return false
	}
	if c.ItemType == "conference" && (formal || publicationWorkshop(c.Venue)) && (!identified || publicationWorkshop(m.Venue)) {
		if y := publicationYear.FindString(m.Venue); y != "" && y != c.Date[:4] {
			return false
		}
		if y := publicationYear.FindString(m.Date); y != "" && y != c.Date[:4] {
			return false
		}
	}
	return true
}

func (p publicationLookup) find(ctx context.Context, d Document) (publicationCitation, error) {
	doi := publicationFormalDOI(d.Metadata.DOI)
	arxiv := publicationArXivID(d.Metadata.ArXiv)
	if arxiv == "" {
		if value, ok := strings.CutPrefix(publicationDOI(d.Metadata.DOI), "10.48550/arxiv."); ok {
			arxiv = publicationArXivID(value)
		}
	}
	authors := d.Metadata.Creators
	if len(authors) == 0 {
		authors = publicationCreators(d.Author)
	}
	if arxiv != "" && (doi == "" || len(authors) == 0) {
		probe, cancel := context.WithTimeout(ctx, 4*time.Second)
		preprint, err := p.preprint(probe, arxiv)
		cancel()
		if err == nil && publicationTitleMatch(d.Title, preprint.Title) && (len(authors) == 0 || publicationAuthorsMatch(authors, preprint.Authors)) {
			if len(authors) == 0 {
				authors = preprint.Authors
			}
			if doi == "" {
				doi = preprint.DOI
			}
		}
	}
	matches := func(c publicationCitation, identified bool) bool {
		return publicationTitleMatch(d.Title, c.Title) && publicationAuthorsMatch(authors, c.Authors) && publicationEditionMatches(d, c, identified)
	}
	// A saved ACL URL is only a locator. Its live canonical record must
	// independently establish title, byline, edition and publication status.
	if doi == "" {
		if page := canonicalACLPublicationPage(d.Metadata.URL); page != "" {
			c, err := p.aclCitation(ctx, page)
			if errors.Is(err, errPublicationWithdrawn) {
				return c, err
			}
			if err == nil && matches(c, true) {
				if c.DOI == "" {
					return c, nil
				}
				doi = c.DOI
			}
		}
	}
	if doi != "" {
		c, err := p.citation(ctx, doi)
		if err == nil && !matches(c, true) {
			err = errPublicationNotFound
		}
		return c, err
	}
	if usablePaperTitle(d.Title) == "" || len(authors) == 0 {
		return publicationCitation{}, errPublicationNotFound
	}
	var reply struct {
		Message struct{ Items []publicationCrossrefWork }
	}
	values := url.Values{"query.bibliographic": {d.Title}, "query.author": {CreatorNames(authors[:1])}, "rows": {"12"}}
	if err := p.crossref(ctx, "", values, &reply); err != nil {
		return publicationCitation{}, err
	}
	var accepted, linkedDOI string
	var competing, withdrawn, multiple bool
	for _, work := range reply.Message.Items {
		if len(work.Title) == 0 || !publicationTitleMatch(d.Title, work.Title[0]) || !publicationAuthorsMatch(authors, work.Author) {
			continue
		}
		c, err := work.citation()
		if err != nil {
			withdrawn = withdrawn || errors.Is(err, errPublicationWithdrawn)
			continue
		}
		var linked bool
		if arxiv != "" {
			for _, rel := range work.Relation["has-preprint"] {
				v := strings.TrimPrefix(publicationDOI(rel.ID), "10.48550/arxiv.")
				if publicationArXivID(v) == arxiv || publicationArXivID(rel.ID) == arxiv {
					linked = true
					break
				}
			}
		}
		if !publicationEditionMatches(d, c, linked) {
			// A work from a different edition is not a title-only substitute.
			competing = competing || publicationWorkshop(c.Venue)
			continue
		}
		if linked {
			if linkedDOI != "" && linkedDOI != c.DOI {
				return publicationCitation{}, errPublicationAmbiguous
			}
			linkedDOI = c.DOI
		}
		multiple = multiple || accepted != "" && accepted != c.DOI
		accepted = c.DOI
	}
	if linkedDOI != "" {
		accepted = linkedDOI
	} else if accepted == "" {
		if withdrawn {
			return publicationCitation{}, errPublicationWithdrawn
		}
		return publicationCitation{}, errPublicationNotFound
	} else if multiple || withdrawn || competing && d.Metadata.ItemType != "conference" {
		return publicationCitation{}, errPublicationAmbiguous
	}
	// Read the DOI's current record rather than using the search index as evidence.
	c, err := p.citation(ctx, accepted)
	if err == nil && !matches(c, true) {
		err = errPublicationNotFound
	}
	return c, err
}
