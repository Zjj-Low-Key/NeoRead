package neoread

import (
	"database/sql"
	"encoding/json"
	"net/http"
	"sort"
	"strings"
)

type paperTagEntry struct {
	Name  string `json:"name"`
	Count int    `json:"count"`
	Saved bool   `json:"saved"`
}

// Read the explicit names and current memberships in one SQLite snapshot. Tags
// on imported papers need no backfill, and a paper in the trash still counts.
func (s *Server) paperTagCatalog(w http.ResponseWriter, r *http.Request) {
	rows, err := s.Store.DB.QueryContext(r.Context(), `SELECT name,NULL FROM paper_tag_names
		UNION ALL SELECT NULL,tags FROM documents WHERE library='papers' AND tags!='[]'`)
	if err != nil {
		fail(w, 500, "无法读取论文标签")
		return
	}
	defer rows.Close()
	entries := map[string]paperTagEntry{}
	for rows.Next() {
		var name, raw sql.NullString
		if err = rows.Scan(&name, &raw); err != nil {
			fail(w, 500, "无法读取论文标签")
			return
		}
		if name.Valid {
			key := strings.ToLower(name.String)
			e := entries[key]
			e.Name, e.Saved = name.String, true
			entries[key] = e
			continue
		}
		var tags []string
		if err = json.Unmarshal([]byte(raw.String), &tags); err != nil {
			fail(w, 500, "论文标签数据损坏")
			return
		}
		seen := map[string]bool{}
		for _, tag := range tags {
			tag = strings.TrimSpace(tag)
			key := strings.ToLower(tag)
			if key == "" || seen[key] {
				continue
			}
			seen[key] = true
			e := entries[key]
			if e.Name == "" || !e.Saved && tag < e.Name {
				e.Name = tag
			}
			e.Count++
			entries[key] = e
		}
	}
	if rows.Err() != nil {
		fail(w, 500, "无法读取论文标签")
		return
	}
	result := make([]paperTagEntry, 0, len(entries))
	for _, e := range entries {
		result = append(result, e)
	}
	sort.Slice(result, func(i, j int) bool { return result[i].Name < result[j].Name })
	respond(w, 200, result)
}

func (s *Server) createPaperTag(w http.ResponseWriter, r *http.Request) {
	var body struct {
		Name string `json:"name"`
	}
	if !decode(w, r, &body) {
		return
	}
	name, err := normalizeTagName(body.Name)
	if err != nil {
		fail(w, 400, err.Error())
		return
	}
	if _, err = s.Store.DB.ExecContext(r.Context(), `INSERT INTO paper_tag_names(key,name) VALUES(?,?) ON CONFLICT(key) DO NOTHING`, strings.ToLower(name), name); err != nil {
		fail(w, 500, "创建论文标签失败")
		return
	}
	w.WriteHeader(http.StatusNoContent)
}
