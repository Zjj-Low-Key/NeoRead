package scholar

import (
	"context"
	"encoding/json"
	"errors"
	"net/url"
	"regexp"
	"slices"
	"strings"
	"time"
	"unicode"
)

// Expand only whole domain terms. Never equate unrelated models by removing
// numbers, qualifiers or workshop names from a title.
func titleTokens(title string) []string {
	parts := strings.FieldsFunc(strings.ToLower(title), func(r rune) bool { return !unicode.IsLetter(r) && !unicode.IsDigit(r) })
	out := make([]string, 0, len(parts))
	for _, part := range parts {
		switch part {
		case "vit", "vits":
			out = append(out, "vision", "transformer")
		case "transformers":
			out = append(out, "transformer")
		case "cnns", "cnn":
			out = append(out, "convolutional", "neural", "network")
		case "networks":
			out = append(out, "network")
		case "sfm":
			out = append(out, "structure", "from", "motion")
		case "slam":
			out = append(out, "simultaneous", "localization", "and", "mapping")
		default:
			out = append(out, part)
		}
	}
	return out
}

func authorKey(author Creator) string {
	if author.Family == "" {
		author = splitName(author.Name)
	}
	return strings.ToLower(clean(author.Family + author.Name))
}

func matchesEvidence(ids Identifiers, candidate Metadata) bool {
	if ids.Year != "" && candidate.Date != "" && !strings.HasPrefix(candidate.Date, ids.Year) {
		return false
	}
	if ids.FirstAuthor != "" && (len(candidate.Creators) == 0 || !strings.EqualFold(ids.FirstAuthor, authorKey(candidate.Creators[0]))) {
		return false
	}
	return true
}

func matches(ids Identifiers, candidate Metadata) bool {
	if candidate.Title == "" || ids.Title == "" || !matchesEvidence(ids, candidate) {
		return false
	}
	if slices.Equal(titleTokens(ids.Title), titleTokens(candidate.Title)) {
		return true
	}
	// Near matches require independent corroboration, not just word overlap.
	return ids.FirstAuthor != "" && ids.Year != "" && candidate.Date != "" && TitleSimilarity(ids.Title, candidate.Title) >= 0.8
}

func (c *Client) crossrefTitles(ctx context.Context, title string) ([]Metadata, error) {
	q := url.Values{"query.title": {title}, "rows": {"5"}}
	if c.CrossrefEmail != "" {
		q.Set("mailto", c.CrossrefEmail)
	}
	var response struct {
		Message struct{ Items []crossrefWork }
	}
	if err := c.searchJSON(ctx, strings.TrimSuffix(c.Crossref, "/"), q, &response); err != nil {
		return nil, err
	}
	var results []Metadata
	for _, work := range response.Message.Items {
		if m, err := work.metadata(work.DOI); err == nil {
			if m.DOI != "" {
				m.URL = "https://doi.org/" + m.DOI
			}
			results = append(results, m)
		}
	}
	return results, nil
}

func (c *Client) searchJSON(ctx context.Context, endpoint string, params url.Values, out any) error {
	data, _, _, err := c.get(ctx, endpoint+"?"+params.Encode(), "application/json", 3<<20)
	if err != nil {
		return err
	}
	return json.Unmarshal(data, out)
}

func (c *Client) openAlexTitles(ctx context.Context, title string) ([]Metadata, error) {
	var response struct {
		Results []struct {
			Title, DOI  string
			Date        string `json:"publication_date"`
			Retracted   bool   `json:"is_retracted"`
			Authorships []struct {
				Author struct {
					Name string `json:"display_name"`
				}
			}
			Location struct {
				URL    string `json:"landing_page_url"`
				Source struct {
					Name string `json:"display_name"`
					Type string
				}
			} `json:"primary_location"`
		} `json:"results"`
	}
	q := url.Values{"search": {title}, "per_page": {"5"}, "select": {"title,doi,publication_date,is_retracted,authorships,primary_location"}}
	if err := c.searchJSON(ctx, c.OpenAlex, q, &response); err != nil {
		return nil, err
	}
	var results []Metadata
	for _, row := range response.Results {
		if row.Retracted {
			continue
		}
		m := Metadata{Title: clean(row.Title), DOI: strings.TrimPrefix(row.DOI, "https://doi.org/"), Date: row.Date, URL: row.Location.URL}
		if source := row.Location.Source; source.Type == "conference" || source.Type == "journal" {
			m.Venue, m.ItemType = clean(source.Name), source.Type
		}
		for _, a := range row.Authorships {
			if name := splitName(a.Author.Name); name != (Creator{}) {
				m.Creators = append(m.Creators, name)
			}
		}
		results = append(results, m)
	}
	return results, nil
}

var dblpDisambiguator = regexp.MustCompile(` [0-9]{4}$`)

func (c *Client) dblpTitles(ctx context.Context, title string) ([]Metadata, error) {
	type author struct{ Text string }
	var response struct {
		Result struct {
			Hits struct {
				Hit []struct {
					Info struct {
						Title, Year, DOI, URL, Type, Venue, Pages string
						Authors                                   struct{ Author json.RawMessage }
					}
				}
			}
		}
	}
	if err := c.searchJSON(ctx, c.DBLP, url.Values{"q": {title}, "format": {"json"}, "h": {"5"}}, &response); err != nil {
		return nil, err
	}
	var results []Metadata
	for _, hit := range response.Result.Hits.Hit {
		i := hit.Info
		m := Metadata{Title: strings.TrimSuffix(clean(i.Title), "."), Date: i.Year, DOI: i.DOI, URL: i.URL, Venue: i.Venue, Pages: i.Pages}
		switch i.Type {
		case "Conference and Workshop Papers":
			m.ItemType = "conference"
		case "Journal Articles":
			m.ItemType = "journal"
		default:
			continue
		}
		var authors []author
		if json.Unmarshal(i.Authors.Author, &authors) != nil {
			var single author
			if json.Unmarshal(i.Authors.Author, &single) != nil {
				continue
			}
			authors = []author{single}
		}
		for _, a := range authors {
			if name := splitName(dblpDisambiguator.ReplaceAllString(a.Text, "")); name != (Creator{}) {
				m.Creators = append(m.Creators, name)
			}
		}
		results = append(results, m)
	}
	return results, nil
}

// Keep the fast path to one request. A slow or rate-limited Semantic Scholar
// must not consume the whole deadline or trigger a burst of identical retries.
func (c *Client) lookupTitle(ctx context.Context, ids Identifiers) (Metadata, error) {
	ctx, stop := context.WithTimeout(ctx, 8*time.Second)
	defer stop()
	probe, cancel := context.WithTimeout(ctx, 2500*time.Millisecond)
	p, err := c.s2Search(probe, ids.Title)
	cancel()
	if err == nil {
		m := p.metadata()
		if matches(ids, m) {
			if m.DOI != "" {
				if pub, e := c.crossref(ctx, m.DOI); e == nil && matches(ids, pub) {
					return overlay(m, pub), nil
				}
			}
			return m, nil
		}
		err = ErrNotFound
	}
	if ctx.Err() != nil {
		return Metadata{}, ctx.Err()
	}
	type search func(context.Context, string) ([]Metadata, error)
	indexes := []struct {
		endpoint string
		find     search
	}{{c.Crossref, c.crossrefTitles}, {c.OpenAlex, c.openAlexTitles}, {c.DBLP, c.dblpTitles}}
	type reply struct {
		index int
		rows  []Metadata
		err   error
	}
	answers := make(chan reply, len(indexes))
	query := vitTerm.ReplaceAllString(ids.Title, "Vision Transformers")
	pending := 0
	for i, index := range indexes {
		if index.endpoint != "" {
			pending++
			go func() {
				rows, e := index.find(ctx, query)
				answers <- reply{i, rows, e}
			}()
		}
	}
	var best Metadata
	bestRank := -1
	for range pending {
		answer := <-answers
		if answer.err != nil {
			if errors.Is(err, ErrNotFound) && !errors.Is(answer.err, ErrNotFound) {
				err = answer.err
			}
			continue
		}
		for _, row := range answer.rows {
			if len(row.Creators) == 0 || !matches(ids, row) {
				continue
			}
			if bestRank >= 0 && (authorKey(best.Creators[0]) != authorKey(row.Creators[0]) || best.DOI != "" && row.DOI != "" && !strings.EqualFold(best.DOI, row.DOI) || differentYears(best.Date, row.Date)) {
				return Metadata{}, ErrNotFound
			}
			rank := len(indexes) - answer.index
			if row.Venue != "" {
				rank += len(indexes)
			}
			if rank > bestRank {
				best, bestRank = row, rank
			}
		}
	}
	if bestRank >= 0 {
		return best, nil
	}
	return Metadata{}, err
}

var vitTerm = regexp.MustCompile(`(?i)\bvits?\b`)

func differentYears(a, b string) bool {
	if len(a) < 4 || len(b) < 4 {
		return false
	}
	return a[:4] != b[:4]
}
