package neoread

import (
	"database/sql"
	"encoding/json"
	"errors"
	"net/http"
	"net/url"
	"strings"
)

// Only bibliographic fields may be promoted. In particular the local title,
// arXiv id, creators, abstract, remark, file, reading state and notes are never rewritten.
var publicationFields = map[string]bool{"itemType": true, "venue": true, "venueShort": true, "date": true, "doi": true, "url": true, "volume": true, "issue": true, "pages": true, "publisher": true}

// A verified citation is conditional on the same paper and the same catalog
// fields the curator read. The evidence attachment and field edits commit together.
func (s *Server) savePublicationRecord(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Title    string            `json:"title"`
		Author   string            `json:"author"`
		ArXiv    string            `json:"arxiv"`
		Evidence string            `json:"evidence"`
		Expected map[string]string `json:"expected"`
		Fields   map[string]string `json:"fields"`
	}
	if !decode(w, r, &req) {
		return
	}
	u, e := url.Parse(req.Evidence)
	if e != nil || u.Scheme != "https" || u.Hostname() == "" || u.User != nil || len(req.Evidence) > 2048 || req.Title == "" {
		fail(w, 400, "缺少正式出版来源或待核对标题")
		return
	}
	if len(req.Expected) != len(req.Fields) {
		fail(w, 400, "缺少原有字段值")
		return
	}
	values := map[string]string{}
	for k, v := range req.Fields {
		_, ok := req.Expected[k]
		if !ok || !publicationFields[k] || strings.TrimSpace(v) == "" && k != "venueShort" {
			fail(w, 400, "不支持修改该出版字段")
			return
		}
		raw, _ := json.Marshal(v)
		normalized, err := normalizeMetadataField(k, raw)
		if err != nil {
			fail(w, 400, err.Error())
			return
		}
		values[k] = normalized.(string)
	}
	ctx := r.Context()
	tx, err := s.Store.DB.BeginTx(ctx, nil)
	if err != nil {
		fail(w, 500, "无法打开书库")
		return
	}
	defer tx.Rollback()
	var before, title, author string
	docID := r.PathValue("id")
	err = tx.QueryRowContext(ctx, `SELECT title,author,metadata FROM documents WHERE id=? AND library='papers' AND deleted_at=''`, docID).Scan(&title, &author, &before)
	if errors.Is(err, sql.ErrNoRows) {
		fail(w, 404, "论文已移出书库")
		return
	}
	var m PaperMetadata
	if err != nil || json.Unmarshal([]byte(before), &m) != nil {
		fail(w, 500, "无法读取书目")
		return
	}
	if title != req.Title || author != req.Author || m.ArXiv != req.ArXiv {
		fail(w, 409, "书目身份已变化，未修改")
		return
	}
	for k, v := range values {
		old := *m.textField(k)
		if old != req.Expected[k] || (old != v && m.Sources[k] == "manual") {
			fail(w, 409, "已有手工或并发修改，未覆盖")
			return
		}
	}
	if newVenue, changed := values["venue"]; changed && newVenue != m.Venue && m.VenueShort != "" {
		if _, ok := values["venueShort"]; !ok {
			fail(w, 409, "原有出处简称须同时核对")
			return
		}
	}
	for k, v := range values {
		if *m.textField(k) != v {
			m.set(k, v, "publication")
		}
	}
	if m.ItemType != "conference" && m.ItemType != "journal" || m.Venue == "" {
		fail(w, 400, "须提供已核实的会议或期刊")
		return
	}
	raw, err := json.Marshal(m)
	if err != nil {
		fail(w, 500, "无法保存书目")
		return
	}
	if len(values) > 0 {
		if _, err = tx.ExecContext(ctx, `UPDATE documents SET metadata=? WHERE id=?`, string(raw), docID); err != nil {
			fail(w, 500, "无法保存书目")
			return
		}
	}
	if _, err = tx.ExecContext(ctx, `INSERT INTO paper_attachments(id,document_id,kind,title,url,created_at) VALUES(?,?,'link','正式出版记录',?,?) ON CONFLICT(document_id,url) WHERE kind='link' DO NOTHING`, id(), docID, req.Evidence, now()); err != nil {
		fail(w, 500, "无法保存出版来源")
		return
	}
	var attachment string
	if err = tx.QueryRowContext(ctx, `SELECT id FROM paper_attachments WHERE document_id=? AND kind='link' AND url=?`, docID, req.Evidence).Scan(&attachment); err != nil || tx.Commit() != nil {
		fail(w, 500, "无法提交出版记录")
		return
	}
	respond(w, 200, map[string]string{"attachmentId": attachment})
}
