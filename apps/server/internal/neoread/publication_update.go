package neoread

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"path/filepath"
	"reflect"
	"strings"
	"sync"
	"time"
)

const publicationTicketLife = 90 * time.Minute
const publicationTicketLimit = 8192

var (
	errPublicationConflict = errors.New("书目或原文件已变化，未应用更新。请重新检查正式发表来源")
	errPublicationBusy     = errors.New("原文件仍有未完成任务，未应用更新。请等待任务结束或暂停后重试")
)

type publicationChange struct {
	Field  string `json:"field"`
	Before string `json:"before"`
	After  string `json:"after"`
}

type publicationCandidate struct {
	Token    string              `json:"token"`
	Title    string              `json:"title"`
	Venue    string              `json:"venue"`
	Date     string              `json:"date"`
	DOI      string              `json:"doi,omitempty"`
	Evidence string              `json:"evidence"`
	PDF      bool                `json:"pdf"`
	Changes  []publicationChange `json:"changes"`
}

type publicationCheckResult struct {
	Status    string                `json:"status"`
	Candidate *publicationCandidate `json:"candidate,omitempty"`
	Message   string                `json:"message,omitempty"`
}

type publicationApplyResult struct {
	Updated     bool   `json:"updated"`
	PDFReplaced bool   `json:"pdfReplaced"`
	Message     string `json:"message,omitempty"`
}

type publicationTicket struct {
	ID, Title, Author, CreatedAt string
	Metadata                     [sha256.Size]byte
	Original                     string
	Citation                     publicationCitation
	Changes                      []publicationChange
	PDFPage, PDFURL, PDFHash     string
	Expires                      time.Time
}

type publicationTickets struct {
	mu      sync.Mutex
	entries map[string]publicationTicket
	swept   time.Time
}

func (t *publicationTickets) issue(ticket publicationTicket) string {
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.entries == nil {
		t.entries = make(map[string]publicationTicket)
	}
	now := time.Now()
	if now.Sub(t.swept) > time.Minute || len(t.entries) >= publicationTicketLimit {
		var oldest string
		var expires time.Time
		for key, candidate := range t.entries {
			if !candidate.Expires.After(now) {
				delete(t.entries, key)
			} else if expires.IsZero() || candidate.Expires.Before(expires) {
				oldest, expires = key, candidate.Expires
			}
		}
		if len(t.entries) >= publicationTicketLimit {
			delete(t.entries, oldest)
		}
		t.swept = now
	}
	ticket.Expires = now.Add(publicationTicketLife)
	token := id()
	t.entries[token] = ticket
	return token
}

func (t *publicationTickets) get(token, document string) (publicationTicket, bool) {
	t.mu.Lock()
	defer t.mu.Unlock()
	candidate, ok := t.entries[token]
	if ok && !candidate.Expires.After(time.Now()) {
		delete(t.entries, token)
		ok = false
	}
	return candidate, ok && candidate.ID == document
}

func publicationTokenHash(token string) string {
	hash := sha256.Sum256([]byte(token))
	return hex.EncodeToString(hash[:])
}

func (s *Store) publicationDocument(ctx context.Context, id string) (Document, string, error) {
	d := Document{ID: id, Library: "papers", Type: "pdf"}
	var raw string
	err := s.DB.QueryRowContext(ctx, `SELECT title,author,created_at,size,metadata FROM documents WHERE id=? AND type='pdf' AND library='papers' AND deleted_at=''`, id).
		Scan(&d.Title, &d.Author, &d.CreatedAt, &d.Size, &raw)
	if err == nil {
		err = json.Unmarshal([]byte(raw), &d.Metadata)
	}
	return d, raw, err
}

func publicationChanges(m PaperMetadata, c publicationCitation) ([]publicationChange, error) {
	changes := make([]publicationChange, 0, 10)
	fields := []struct{ key, value string }{
		{"itemType", c.ItemType}, {"venue", c.Venue}, {"date", c.Date}, {"doi", c.DOI}, {"url", c.Evidence},
		{"volume", c.Volume}, {"issue", c.Issue}, {"pages", c.Pages}, {"publisher", c.Publisher},
	}
	for _, field := range fields {
		if field.value == "" {
			continue
		}
		value, err := normalizeMetadataField(field.key, json.RawMessage(jsonText(field.value)))
		if err != nil {
			// Optional citation details need not block a well-formed identity.
			if field.key == "itemType" || field.key == "venue" || field.key == "doi" || field.key == "date" {
				return nil, err
			}
			continue
		}
		before, after := *m.textField(field.key), value.(string)
		if before == after || field.key == "doi" && publicationFormalDOI(before) == c.DOI {
			continue
		}
		if field.key == "venue" && !publicationTitleMatch(before, after) && m.VenueShort != "" {
			changes = append(changes, publicationChange{"venueShort", m.VenueShort, ""})
		}
		changes = append(changes, publicationChange{field.key, before, after})
	}
	// The publication DOI must not erase the preprint's only identifier.
	if m.ArXiv == "" && c.DOI != "" {
		if value, ok := strings.CutPrefix(publicationDOI(m.DOI), "10.48550/arxiv."); ok {
			if arxiv := publicationArXivID(value); arxiv != "" {
				changes = append(changes, publicationChange{"arxiv", "", arxiv})
			}
		}
	}
	return changes, nil
}

func (s *Server) checkPublication(w http.ResponseWriter, r *http.Request) {
	ctx, cancel := context.WithTimeout(r.Context(), 40*time.Second)
	defer cancel()
	doc := r.PathValue("id")
	start := time.Now()
	s.diagnosticEvent(slog.LevelInfo, "paper.publication.check.start", "documentId", doc)
	result, reason := s.inspectPublication(ctx, doc)
	level := slog.LevelInfo
	if result.Status == "unavailable" && ctx.Err() != context.Canceled {
		level = slog.LevelWarn
	}
	s.diagnosticEvent(level, "paper.publication.check.finish", "documentId", doc, "outcome", result.Status, "reasonCode", reason, "durationMs", time.Since(start).Milliseconds())
	w.Header().Set("Cache-Control", "no-store")
	respond(w, http.StatusOK, result)
}

func (s *Server) inspectPublication(ctx context.Context, doc string) (publicationCheckResult, string) {
	result := func(status, message, reason string) (publicationCheckResult, string) {
		return publicationCheckResult{Status: status, Message: message}, reason
	}
	d, raw, err := s.Store.publicationDocument(ctx, doc)
	if err != nil {
		return result("unavailable", "论文不在论文库中或无法读取书目", "document")
	}
	original, err := s.Store.checkOriginal(ctx, d)
	if err != nil {
		return result("unavailable", "无法核对当前原文件，未修改论文", "original")
	}
	if already, err := s.Store.hasPublicationPDF(ctx, doc, publicationFormalDOI(d.Metadata.DOI), original.Hash); err != nil {
		return result("unavailable", "无法读取本机的正式发表记录", "receipt")
	} else if already {
		return result("current", "已使用核实过的正式 PDF", "recorded_pdf")
	}
	if original.Changed {
		return result("unavailable", "当前原文件有未确认的版本变更，请先在阅读器中核对", "original_changed")
	}
	lookup := s.publicationLookup()
	c, err := lookup.find(ctx, d)
	switch {
	case errors.Is(err, errPublicationWithdrawn):
		return result("not-found", "来源已标明撤回、撤稿或不是原论文正式记录", "withdrawn")
	case errors.Is(err, errPublicationAmbiguous):
		return result("not-found", "发现多个可能的发表版本，无法安全区分年份或论文集", "ambiguous")
	case errors.Is(err, errPublicationNotFound):
		return result("not-found", "未找到与题名、作者和已有标识一致的正式发表记录", "no_match")
	case err != nil:
		return result("unavailable", "正式来源暂时不可访问，请检查网络后重试", "source_unavailable")
	}
	changes, err := publicationChanges(d.Metadata, c)
	if err != nil {
		return result("unavailable", "正式发表记录包含无法保存的书目数据", "invalid_citation")
	}
	candidate := publicationCandidate{Title: c.Title, Venue: c.Venue, Date: c.Date, DOI: c.DOI, Evidence: c.Evidence, Changes: changes}
	ticket := publicationTicket{ID: doc, Metadata: sha256.Sum256([]byte(raw)), Title: d.Title, Author: d.Author, CreatedAt: d.CreatedAt, Original: original.Hash, Citation: c, Changes: changes}
	message := "未核实到可替换的正式 PDF，仅更新书目"
	pdfContext, cancel := context.WithTimeout(ctx, 20*time.Second)
	defer cancel()
	if page := lookup.publicationPDFPage(pdfContext, c); page != "" {
		pdfURL, sourceErr := lookup.officialPDFURL(pdfContext, c, page)
		if errors.Is(sourceErr, errPublicationWithdrawn) {
			return result("not-found", "官方论文集已将这篇论文标记为撤回", "withdrawn")
		}
		if sourceErr == nil {
			if !s.publicationOriginalIsPreprint(pdfContext, d, c) {
				message = "未能确认当前原文件是预印本，保留原文件，仅更新书目"
			} else {
				pdf, pdfErr := s.downloadPublicationPDF(pdfContext, lookup, pdfURL, c, "")
				defer pdf.remove()
				if pdfErr == nil {
					if pdf.Hash == original.Hash {
						message = "当前原文件与核实过的正式 PDF 一致，仅更新书目"
					} else {
						ticket.PDFPage, ticket.PDFURL, ticket.PDFHash = page, pdfURL.String(), pdf.Hash
						candidate.PDF = true
						message = "已核实论文集公开 PDF；替换后暂缓重新解析，不会自动翻译"
					}
				}
			}
		}
	}
	if ctx.Err() != nil {
		return result("unavailable", "检查已中断，请重新检查正式发表来源", "interrupted")
	}
	if len(changes) == 0 && !candidate.PDF {
		return result("current", "现有书目已与正式发表记录一致，无需更新", "current")
	}
	candidate.Token = s.publicationTickets.issue(ticket)
	return publicationCheckResult{Status: "candidate", Candidate: &candidate, Message: message}, "verified"
}

func (s *Server) publicationOriginalIsPreprint(ctx context.Context, d Document, c publicationCitation) bool {
	probe, cancel := context.WithTimeout(ctx, 6*time.Second)
	defer cancel()
	metadata, err := s.quickPaperMetadata(probe, d)
	if err != nil || len(metadata.Pages) == 0 {
		return false
	}
	front := publicationFrontMatter(metadata.Pages[0])
	if !publicationPDFByline(front, c) {
		return false
	}
	if publicationArxivStamp.MatchString(metadata.Pages[0]) {
		return true
	}
	if strings.Contains(strings.ToLower(front), c.DOI) || strings.Contains(publicationKey(front), publicationKey(c.Venue)) {
		return false
	}
	return d.Metadata.ItemType == "preprint" && (publicationArXivID(d.Metadata.URL) != "" || strings.HasPrefix(publicationDOI(d.Metadata.DOI), "10.48550/arxiv."))
}

func (s *Server) applyPublication(w http.ResponseWriter, r *http.Request) {
	var request struct {
		Token string `json:"token"`
	}
	if !decode(w, r, &request) {
		return
	}
	doc := r.PathValue("id")
	if !validLayoutRun(request.Token) {
		fail(w, http.StatusConflict, "候选已失效，请重新检查正式发表来源")
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 45*time.Second)
	defer cancel()
	start := time.Now()
	s.diagnosticEvent(slog.LevelInfo, "paper.publication.apply.start", "documentId", doc)
	result, status, reason := s.applyPublicationTicket(ctx, doc, request.Token)
	level := slog.LevelInfo
	if status >= 500 {
		level = slog.LevelError
	}
	s.diagnosticEvent(level, "paper.publication.apply.finish", "documentId", doc, "reasonCode", reason, "status", status, "durationMs", time.Since(start).Milliseconds())
	if status != http.StatusOK {
		fail(w, status, result.Message)
		return
	}
	respond(w, status, result)
}

func (s *Server) applyPublicationTicket(ctx context.Context, doc, token string) (publicationApplyResult, int, string) {
	result := func(status int, message, reason string) (publicationApplyResult, int, string) {
		return publicationApplyResult{Message: message}, status, reason
	}
	tokenHash := publicationTokenHash(token)
	if applied, err := s.Store.hasPublicationReceipt(ctx, doc, tokenHash); err != nil {
		return result(http.StatusInternalServerError, "无法读取本机的发表记录", "receipt")
	} else if applied {
		return result(http.StatusOK, "此更新已应用，无需再次修改", "already_applied")
	}
	ticket, ok := s.publicationTickets.get(token, doc)
	if !ok {
		return result(http.StatusConflict, "候选已过期或应用已重启，请重新检查正式发表来源", "expired")
	}
	d, raw, err := s.Store.publicationDocument(ctx, doc)
	if err != nil || !ticket.matches(d, raw) {
		if applied, _ := s.Store.hasPublicationReceipt(ctx, doc, tokenHash); applied {
			return result(http.StatusOK, "此更新已应用，无需再次修改", "already_applied")
		}
		return result(http.StatusConflict, errPublicationConflict.Error(), "document_changed")
	}
	original, err := s.Store.checkOriginal(ctx, d)
	if err != nil || original.Changed || original.Hash != ticket.Original {
		if applied, _ := s.Store.hasPublicationReceipt(ctx, doc, tokenHash); applied {
			return result(http.StatusOK, "此更新已应用，无需再次修改", "already_applied")
		}
		return result(http.StatusConflict, errPublicationConflict.Error(), "original_changed")
	}
	lookup := s.publicationLookup()
	var c publicationCitation
	if ticket.Citation.DOI == "" {
		c, err = lookup.aclCitation(ctx, ticket.Citation.Evidence)
	} else {
		c, err = lookup.citation(ctx, ticket.Citation.DOI)
	}
	if err != nil && !errors.Is(err, errPublicationNotFound) && !errors.Is(err, errPublicationWithdrawn) {
		return result(http.StatusBadGateway, "无法重新核对正式来源，未应用更新，请稍后重试", "source_unavailable")
	}
	if err != nil || !reflect.DeepEqual(c, ticket.Citation) {
		return result(http.StatusConflict, "正式发表来源已变化，未应用更新，请重新检查", "source_changed")
	}
	if ticket.PDFHash == "" {
		if aclPage := aclPublicationPage(c.DOI); aclPage != "" {
			if _, err := lookup.aclCitation(ctx, aclPage); errors.Is(err, errPublicationWithdrawn) {
				return result(http.StatusConflict, "官方论文集已标明撤回，未应用更新，请重新检查", "source_changed")
			}
		}
	}
	var pdf publicationPDF
	if ticket.PDFHash != "" {
		u, err := lookup.officialPDFURL(ctx, c, ticket.PDFPage)
		if err != nil || u.String() != ticket.PDFURL {
			return result(http.StatusConflict, "正式 PDF 来源变化或已无法核实，请重新检查", "pdf_source_changed")
		}
		pdf, err = s.downloadPublicationPDF(ctx, lookup, u, c, filepath.Join(s.Store.Root, publicationWorkspace))
		defer pdf.remove()
		if err != nil || pdf.Hash != ticket.PDFHash {
			return result(http.StatusConflict, "正式 PDF 内容变化或已无法核实，请重新检查", "pdf_changed")
		}
	}
	applied, err := s.commitPublication(ctx, ticket, d, original, pdf, tokenHash)
	switch {
	case errors.Is(err, errPublicationConflict), errors.Is(err, errOriginalChanged), errors.Is(err, errOriginalUnstable):
		return result(http.StatusConflict, errPublicationConflict.Error(), "concurrent_change")
	case errors.Is(err, errPublicationBusy):
		return result(http.StatusConflict, errPublicationBusy.Error(), "busy")
	case err != nil:
		return result(http.StatusInternalServerError, "无法保存正式发表记录，未完成更新", "save")
	case !applied:
		return result(http.StatusOK, "此更新已应用，无需再次修改", "already_applied")
	}
	message := "已更新书目，原文件未更改"
	if pdf.Hash != "" {
		message = "已更新书目和正式 PDF，重新解析已暂缓，可在阅读器中按需开始"
	}
	return publicationApplyResult{true, pdf.Hash != "", message}, http.StatusOK, "applied"
}

func (p publicationTicket) matches(d Document, raw string) bool {
	return d.ID == p.ID && d.Title == p.Title && d.Author == p.Author && d.CreatedAt == p.CreatedAt && sha256.Sum256([]byte(raw)) == p.Metadata
}
