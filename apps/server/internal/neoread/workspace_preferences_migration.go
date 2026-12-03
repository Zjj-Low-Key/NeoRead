package neoread

import (
	"crypto/sha256"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"os"
	"path/filepath"
	"strings"
)

// AdoptWorkspacePreferences runs under the library lock, before the server is
// published. The path hash is the previous workspace's per-library filename.
func (s *Store) AdoptWorkspacePreferences(profile string) error {
	const marker = "migration:workspace-preferences-v1"
	var applied bool
	if err := s.DB.QueryRow("SELECT EXISTS(SELECT 1 FROM settings WHERE key=?)", marker).Scan(&applied); err != nil || applied {
		return err
	}
	root, err := filepath.EvalSymlinks(s.Root)
	if err != nil {
		return err
	}
	data, err := os.ReadFile(filepath.Join(profile, fmt.Sprintf("workspace-%x.json", sha256.Sum256([]byte(root)))))
	if errors.Is(err, os.ErrNotExist) {
		return nil // new workspace or a library never opened in the old client
	}
	if err != nil {
		return err
	}
	var old struct {
		Reader map[string]json.RawMessage `json:"reader"`
		Guide  map[string]json.RawMessage `json:"guide"`
		Tags   map[string]string          `json:"tags"`
	}
	if err := json.Unmarshal(data, &old); err != nil || old.Reader == nil || old.Guide == nil || old.Tags == nil {
		return errors.New("旧工作台偏好无法读取，未导入或覆盖设置")
	}
	tx, err := s.DB.Begin()
	if err != nil {
		return err
	}
	defer tx.Rollback()
	for key, local := range map[string]map[string]json.RawMessage{"neoread": old.Reader, "preferences:guide": old.Guide} {
		merged := map[string]json.RawMessage{}
		var current string
		err := tx.QueryRow("SELECT value FROM settings WHERE key=?", key).Scan(&current)
		if err == nil {
			if err := json.Unmarshal([]byte(current), &merged); err != nil || merged == nil {
				return fmt.Errorf("无法合并已有设置 %s；原数据未改动", key)
			}
		} else if !errors.Is(err, sql.ErrNoRows) {
			return err
		}
		maps.Copy(merged, local) // retain processing and Pro fields unknown to the workspace
		value, err := json.Marshal(merged)
		if err != nil {
			return err
		}
		if _, err = tx.Exec("INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", key, string(value)); err != nil {
			return err
		}
	}
	for _, label := range old.Tags {
		name, err := normalizeTagName(label)
		if err != nil {
			return err
		}
		if _, err = tx.Exec("INSERT INTO paper_tag_names(key,name) VALUES(?,?) ON CONFLICT(key) DO NOTHING", strings.ToLower(name), name); err != nil {
			return err
		}
	}
	if _, err = tx.Exec("INSERT INTO settings(key,value) VALUES(?, '1')", marker); err != nil {
		return err
	}
	return tx.Commit()
}
