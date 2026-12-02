package neoread

import (
	"context"
	"encoding/json"
	"errors"
	"maps"
	"net/http"
	"os"
	"reflect"
	"sort"
	"strings"
)

type workspaceState struct {
	Reader map[string]any    `json:"reader"`
	Guide  map[string]any    `json:"guide"`
	Tags   map[string]string `json:"tags"`
}

func (s *sharedWorkspace) load() error {
	s.state = workspaceState{Reader: map[string]any{"appearance": "sage", "mode": "sage", "documentTabs": true}, Guide: map[string]any{"onboarded": true}, Tags: map[string]string{}}
	data, err := os.ReadFile(s.file)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	if json.Unmarshal(data, &s.state) != nil || s.state.Reader == nil || s.state.Guide == nil || s.state.Tags == nil {
		return errors.New("工作台偏好文件无法读取，已保留原文件")
	}
	return nil
}

// All callers hold mu; publish only after the atomic rename succeeds.
func (s *sharedWorkspace) save(next workspaceState) error {
	if reflect.DeepEqual(s.state, next) {
		return nil
	}
	if err := atomicMigrationJSON(s.file, next); err != nil {
		return err
	}
	s.state = next
	return nil
}

// Only these fields of /api/settings actually configure the processing service.
// All presentation settings and tab sessions belong to the respective client.
var workspaceProcessingDefaults = map[string]any{
	"autoTranslatePDF": true, "autoGenerateOverview": false, "documentContextTokens": float64(0),
	"autoTranslateMaxPages": nil, "layoutPanelConfidence": nil, "formulaConcurrency": nil, "textTranslationConcurrency": nil,
}

func (s *sharedWorkspace) readerSettings(w http.ResponseWriter, r *http.Request) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if r.Method == "GET" {
		var remote map[string]any
		if err := s.ownerJSON(r.Context(), "GET", "/api/settings", nil, &remote); err != nil {
			workspaceFailure(w, err)
			return
		}
		result := maps.Clone(s.state.Reader)
		s.lastOwner = maps.Clone(workspaceProcessingDefaults)
		for k := range workspaceProcessingDefaults {
			if v, ok := remote[k]; ok {
				result[k], s.lastOwner[k] = v, v
			}
		}
		respond(w, 200, result)
		return
	}
	var local map[string]any
	if !decode(w, r, &local) {
		return
	}
	if local == nil || s.lastOwner == nil {
		fail(w, 409, "请先读取工作台设置")
		return
	}
	changed := map[string]any{}
	for k := range workspaceProcessingDefaults {
		if v, ok := local[k]; ok && !reflect.DeepEqual(s.lastOwner[k], v) {
			changed[k] = v
		}
		delete(local, k)
	}
	if len(changed) > 0 {
		// The official endpoint replaces the whole object. Start from its fresh
		// snapshot; never send the fork's theme, session or an old Pro-only field.
		var remote map[string]any
		if err := s.ownerJSON(r.Context(), "GET", "/api/settings", nil, &remote); err != nil {
			workspaceFailure(w, err)
			return
		}
		for k, v := range changed {
			current, ok := remote[k]
			if !ok {
				current = workspaceProcessingDefaults[k]
			}
			if !reflect.DeepEqual(current, s.lastOwner[k]) && !reflect.DeepEqual(current, v) {
				fail(w, 409, "官方处理设置已变化，请重新打开工作台再修改")
				return
			}
			remote[k] = v
		}
		var saved map[string]any
		if err := s.ownerJSON(r.Context(), "PUT", "/api/settings", remote, &saved); err != nil {
			workspaceFailure(w, err)
			return
		}
		maps.Copy(s.lastOwner, changed)
	}
	next := s.state
	next.Reader = local
	if err := s.save(next); err != nil {
		fail(w, 500, "工作台显示设置保存失败")
		return
	}
	result := maps.Clone(local)
	for k, v := range s.lastOwner {
		if v != nil {
			result[k] = v
		}
	}
	respond(w, 200, result)
}

func (s *sharedWorkspace) workspaceGuide(w http.ResponseWriter, r *http.Request) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if r.Method == "PUT" {
		var guide map[string]any
		if !decode(w, r, &guide) {
			return
		}
		if guide == nil {
			fail(w, 400, "引导偏好无效")
			return
		}
		next := s.state
		next.Guide = guide
		if err := s.save(next); err != nil {
			fail(w, 500, "工作台引导设置保存失败")
			return
		}
	}
	respond(w, 200, s.state.Guide)
}

func (s *sharedWorkspace) catalog(ctx context.Context) (map[string]paperTagEntry, error) {
	entries := map[string]paperTagEntry{}
	for k, name := range s.state.Tags {
		entries[k] = paperTagEntry{Name: name, Saved: true}
	}
	seen := map[string]bool{}
	for _, path := range []string{"/api/documents", "/api/trash?library=papers"} {
		var docs []struct {
			ID, Library string
			Tags        []string
		}
		if err := s.ownerJSON(ctx, "GET", path, nil, &docs); err != nil {
			return nil, err
		}
		for _, d := range docs {
			if d.Library != "papers" || seen[d.ID] {
				continue
			}
			seen[d.ID] = true
			keys := map[string]bool{}
			for _, tag := range d.Tags {
				name := strings.TrimSpace(tag)
				k := strings.ToLower(name)
				if name == "" || keys[k] {
					continue
				}
				keys[k] = true
				e := entries[k]
				if e.Name == "" || !e.Saved && name < e.Name {
					e.Name = name
				}
				e.Count++
				entries[k] = e
			}
		}
	}
	return entries, nil
}

func (s *sharedWorkspace) workspaceTags(w http.ResponseWriter, r *http.Request) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if r.Method == "POST" {
		var v struct {
			Name string `json:"name"`
		}
		if !decode(w, r, &v) {
			return
		}
		name, err := normalizeTagName(v.Name)
		if err != nil {
			fail(w, 400, err.Error())
			return
		}
		next := s.state
		next.Tags = maps.Clone(next.Tags)
		if k := strings.ToLower(name); next.Tags[k] == "" {
			next.Tags[k] = name
		}
		if err = s.save(next); err != nil {
			fail(w, 500, "工作台标签保存失败")
			return
		}
		w.WriteHeader(204)
		return
	}
	entries, err := s.catalog(r.Context())
	if err != nil {
		workspaceFailure(w, err)
		return
	}
	result := make([]paperTagEntry, 0, len(entries))
	for _, e := range entries {
		result = append(result, e)
	}
	sort.Slice(result, func(i, j int) bool { return result[i].Name < result[j].Name })
	respond(w, 200, result)
}

func (s *sharedWorkspace) changeWorkspaceTag(w http.ResponseWriter, r *http.Request) {
	var v struct {
		From     string  `json:"from"`
		To       *string `json:"to"`
		Expected *int    `json:"expectedCount"`
	}
	if !decode(w, r, &v) {
		return
	}
	from, err := normalizeTagName(v.From)
	if err != nil {
		fail(w, 400, err.Error())
		return
	}
	body := map[string]string{"from": from}
	if v.To != nil {
		to, err := normalizeTagName(*v.To)
		if err != nil {
			fail(w, 400, err.Error())
			return
		}
		body["to"] = to
	}
	if v.Expected != nil && (*v.Expected < 0 || v.To != nil) {
		fail(w, 400, "无效的论文标签删除条件")
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	entries, err := s.catalog(r.Context())
	if err != nil {
		workspaceFailure(w, err)
		return
	}
	key := strings.ToLower(from)
	entry := entries[key]
	if v.Expected != nil && *v.Expected != entry.Count {
		fail(w, 409, errLabelCountChanged.Error())
		return
	}
	var result struct {
		Changed int `json:"changed"`
	}
	if entry.Count != 0 {
		// Older official builds take only from/to. Membership changes, including
		// trashed papers, are still committed by the owner's own bulk endpoint.
		if err = s.ownerJSON(r.Context(), "POST", "/api/libraries/papers/tags", body, &result); err != nil {
			workspaceFailure(w, err)
			return
		}
	}
	if entry.Saved {
		next := s.state
		next.Tags = maps.Clone(next.Tags)
		delete(next.Tags, key)
		if to := body["to"]; to != "" && next.Tags[strings.ToLower(to)] == "" {
			next.Tags[strings.ToLower(to)] = to
		}
		if err = s.save(next); err != nil {
			fail(w, 500, "请刷新论文标签后重试：工作台标签名未保存")
			return
		}
	}
	respond(w, 200, result)
}
